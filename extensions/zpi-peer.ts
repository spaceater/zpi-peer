import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { Type } from "typebox";
import { getAgentDir, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

// pi-peer — equal, durable peers in tmux windows + a letter channel between any pi
// sessions. A session is alive exactly while a live pane carries its @pi_sid label.
// The same pane also carries the window label the human reads: the session name prefixed
// by the OSC 7501 state (idle = none, working = spinner, blocked = blinking pause).

const NOT_IN_TMUX_SERVER_DOWN =
	"tmux is not running and this pi instance is not inside it ($TMUX is unset). Peers live in windows of the caller's own tmux session, so start tmux and run pi inside it first — without that, peer_spawn / peer_list / peer_send_mail cannot work properly.";
const NOT_IN_TMUX_SERVER_UP =
	"a tmux server is running, but this pi instance is not inside tmux ($TMUX is unset). Peers live in windows of the caller's own tmux session, so move this pi instance into a tmux pane (restart it inside tmux) first — outside tmux, peer_spawn / peer_list / peer_send_mail cannot work properly.";
const POLL_MS = 1500;
const SKILL_GATE =
	"Before calling this tool, read the peer-orchestrator skill.";
const REVIVE_TIMEOUT_MS = 25_000;
const SPAWN_BOOT_TIMEOUT_MS = 20_000;
const LIST_PAGE_SIZE = 15;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
interface SessionRecord {
	sessionId: string;
	name: string | null;
	cwd: string;
	startedAt: number;
	/** Sessions it spawned or exchanged letters with (both directions); ghost ids filtered out. */
	contactIds: string[];
}

/** v7 (time-ordered) to match pi's own session ids. */
function uuidv7(): string {
	const ts = BigInt(Date.now());
	const b = randomBytes(16);
	b[0] = Number(ts >> 40n);
	b[1] = Number(ts >> 32n);
	b[2] = Number(ts >> 24n);
	b[3] = Number(ts >> 16n);
	b[4] = Number(ts >> 8n);
	b[5] = Number(ts);
	b[6] = (b[6] & 0x0f) | 0x70;
	b[8] = (b[8] & 0x3f) | 0x80;
	const hex = b.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** First gate of the tools that touch tmux (spawn / send_mail): this pi must run inside tmux. A throw reads as "server down". */
async function tmuxGuard(pi: ExtensionAPI): Promise<string | null> {
	if (process.env.TMUX) return null;
	let serverUp = false;
	try {
		serverUp = (await pi.exec("tmux", ["list-sessions"], {})).code === 0;
	} catch {}
	return serverUp ? NOT_IN_TMUX_SERVER_UP : NOT_IN_TMUX_SERVER_DOWN;
}

function shq(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** pi + optional first user message. Works under node, bun and the compiled binary; PI_PEER_CMD,
 *  when set, overrides the launcher (a deployment pin) — it wins over every auto-detection, because
 *  it is the only thing that keeps a peer inside a sandbox (the launcher is a fresh cell that
 *  re-exports it); a dev-source or node/bun run must honour it exactly like the compiled binary.
 *  Nothing holds the pane open, so a peer's window closes with its pi. */
function buildCommand(opts: { args: string[]; firstMessage?: string }): string {
	const script = process.argv[1];
	const launcher = process.env.PI_PEER_CMD
		? [process.env.PI_PEER_CMD]
		: script && !script.startsWith("/$bunfs/root/") && fs.existsSync(script)
			? [process.execPath, script]
			: /^(node|bun)(\.exe)?$/i.test(path.basename(process.execPath))
				? ["pi"]
				: [process.execPath];
	const msg = opts.firstMessage;
	const positional = msg === undefined || msg === "" ? "" : ` -- ${shq(/^[-@]/.test(msg) ? ` ${msg}` : msg)}`;
	return `${[...launcher, ...opts.args].map(shq).join(" ")}${positional}`;
}

/** pi.exec can THROW instead of returning non-zero — every throw is folded into { ok: false } and never escapes. */
async function launchPane(
	pi: ExtensionAPI,
	cmdStr: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ ok: true; pane: string } | { ok: false; message: string }> {
	try {
		// -d: the peer's window must not steal focus from whatever the user is looking at.
		const r = await pi.exec("tmux", ["new-window", "-d", "-P", "-F", "#{pane_id}", "-c", cwd, cmdStr], { signal });
		if (r.code !== 0) return { ok: false, message: (r.stderr || r.stdout).trim() || `tmux exited ${r.code}` };
		return { ok: true, pane: r.stdout.trim().split("\n").pop() ?? "" };
	} catch (e: any) {
		return { ok: false, message: `tmux could not be run: ${String(e?.message ?? e)}` };
	}
}

/** Best-effort pane kill: never throws, ignores abort. */
async function killPane(pi: ExtensionAPI, pane: string): Promise<void> {
	try {
		await pi.exec("tmux", ["kill-pane", "-t", pane], {}); // no signal: cleanup must run even when aborted
	} catch {}
}

// A pane's @pi_sid is written by the TUI pi that owns it and dies with it — no TTL needed.

/** pane_id -> @pi_sid of every live pane. THROWS when tmux is unreachable — never silently "nothing is alive". */
async function paneLabels(pi: ExtensionAPI): Promise<Map<string, string>> {
	const r = await pi.exec("tmux", ["list-panes", "-a", "-F", "#{pane_id}|#{@pi_sid}|#{pane_dead}"], {});
	if (r.code !== 0) {
		const detail = (r.stderr || r.stdout).trim() || `exited ${r.code}`;
		throw new Error(`tmux list-panes failed: ${detail}`);
	}
	const out = new Map<string, string>();
	for (const line of (r.stdout ?? "").split("\n")) {
		const [pane, sid, dead] = line.split("|");
		if (pane && dead === "0") out.set(pane, UUID_RE.test(sid) ? sid : "");
	}
	return out;
}

/** True only once the peer labels its pane (its session_start writes it — proof of boot). A gone pane means pi exited: fail at once. */
async function waitForBoot(
	pi: ExtensionAPI,
	sid: string,
	pane: string,
	signal?: AbortSignal,
	budgetMs: number = SPAWN_BOOT_TIMEOUT_MS,
): Promise<boolean> {
	const deadline = Date.now() + budgetMs;
	while (Date.now() < deadline && !signal?.aborted) {
		let labels: Map<string, string>;
		try {
			labels = await paneLabels(pi);
		} catch {
			return false; // tmux unreachable mid-boot: the boot can no longer be confirmed
		}
		const label = labels.get(pane);
		if (label === sid) return true;
		if (label === undefined) return false;
		await new Promise((r) => setTimeout(r, 500));
	}
	return false;
}

// Identity is the session file itself; the registry only remembers who talked to whom.
const registryDir = () => path.join(getAgentDir(), "peer", "registry");

const sessionDir = (sid: string) => path.join(registryDir(), sid);

const contactsFile = (sid: string) => path.join(sessionDir(sid), "contacts.txt");

/** Append-only contact log: one sessionId per line, both directions written by whoever acts
 *  (spawn or letter). A single short O_APPEND write is atomic under the kernel's inode lock, so
 *  concurrent writers never overwrite each other — there is no read-modify-write to race. A
 *  crash mid-write leaves at most a partial line, which readContacts drops via the UUID check;
 *  duplicates are harmless because reads dedupe. */
function addContact(a: string, b: string): void {
	try {
		fs.mkdirSync(sessionDir(a), { recursive: true });
		fs.mkdirSync(sessionDir(b), { recursive: true });
		fs.appendFileSync(contactsFile(a), `${b}\n`);
		fs.appendFileSync(contactsFile(b), `${a}\n`);
	} catch {} // best effort: a lost line only narrows a future peer_list filter
}

function readContacts(sid: string): string[] {
	let raw: string;
	try {
		raw = fs.readFileSync(contactsFile(sid), "utf-8");
	} catch {
		return [];
	}
	return [...new Set(raw.split("\n").filter((l) => UUID_RE.test(l)))];
}

// Removes the whole session folder: spawn-failure paths call this before any contact exists,
// so the folder holds at most contacts.txt — a sid that never booted never lingers.
function deletePeerRecord(sid: string): void {
	try {
		fs.rmSync(sessionDir(sid), { recursive: true, force: true });
	} catch {}
}

/** Sessions on disk joined with the registry — a pure disk read, no tmux. pi's listAll() parser
 *  lets the LAST session_info win, naming a fork after itself, not its parent. Liveness is
 *  deliberately absent: a pane-level fact, queried per sid only where it matters (send_mail). */
async function scanAllSessions(pi: ExtensionAPI): Promise<SessionRecord[]> {
	const infos = await SessionManager.listAll();
	const records: SessionRecord[] = infos.map((info) => {
		const started = info.created.getTime();
		return {
			sessionId: info.id,
			name: info.name ?? null,
			cwd: info.cwd,
			startedAt: Number.isNaN(started) ? info.modified.getTime() : started,
			contactIds: [],
		};
	});
	const known = new Set(records.map((r) => r.sessionId));
	for (const r of records) r.contactIds = readContacts(r.sessionId).filter((id) => known.has(id));
	records.sort((a, b) => b.startedAt - a.startedAt);
	return records;
}

// Exact match only: ids are time-ordered UUIDs, so a prefix match is ambiguous.
function findSessionById(records: SessionRecord[], sessionId: string): SessionRecord | undefined {
	return records.find((r) => r.sessionId === sessionId);
}

/** This session's file, located the way the tools tell models to: the <timestamp>_<sid>.jsonl file somewhere under <agentDir>/sessions/. */
function findSessionFile(sid: string): string | null {
	const root = path.join(getAgentDir(), "sessions");
	try {
		for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
			if (!dir.isDirectory()) continue;
			for (const f of fs.readdirSync(path.join(root, dir.name))) {
				if (f.endsWith(`_${sid}.jsonl`)) return path.join(root, dir.name, f);
			}
		}
	} catch {}
	return null;
}

/** The name as every external reader sees it: the LAST session_info entry of the session file.
 *  The file is the single source of truth — pi's in-memory copy is deliberately never consulted. */
function readNameFromFile(sid: string): { name: string | null; file: string | null } {
	const file = findSessionFile(sid);
	if (!file) return { name: null, file: null };
	let name: string | null = null;
	try {
		for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
			if (!line) continue;
			try {
				const entry = JSON.parse(line);
				if (entry?.type === "session_info") name = typeof entry.name === "string" ? entry.name : null;
			} catch {} // a torn trailing line is not a rename; the only writer of the file is pi itself
		}
	} catch {
		return { name: null, file };
	}
	return { name, file };
}

/** Uniform failed-tool result: "<code>: <detail>" text plus structured { code, message, ...extra }. */
function errResult(code: string, detail: string, extra?: Record<string, unknown>) {
	const message = `${code}: ${detail}`;
	return {
		content: [{ type: "text" as const, text: message }],
		details: { code, message, ...extra },
		isError: true,
	};
}

// Letters: <agentDir>/peer/letters/<recipientSid>/pending-<hex>.md — one file per letter,
// no lock, no ordering. The recipient's poll injects only the headline + file path (merged into
// one message) and delivers by REMOVING the pending- prefix after issuing the notice — a
// one-way valve: the prefix is only ever removed, never re-added; a new letter carries a
// fresh name. pending- is the retry state: a letter still carrying it is re-considered on
// every poll. The notice announces the prefix-less final path, which exists before any
// consumer can look (the strip is the synchronous statement right after the send call — no
// consumer sees the notice before this tick yields). The recipient reads and deletes the file
// itself.

const boxDir = (sid: string) => path.join(getAgentDir(), "peer", "letters", sid);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function formatNotice(file: string, text: string): string {
	// frontmatter (from + headline) as written by post()
	const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
	const pick = (key: string) => new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(header)?.[1]?.trim() || null;
	return [
		`New letter received.`,
		`From: ${pick("from") ?? "unknown sender"}`,
		`Headline: ${pick("headline") ?? "(no headline header)"}`,
		`Full letter file: "${file}" — read it yourself with the read tool, delete the letter file (rm) after reading so letters won't pile up.`,
	].join("\n");
}

/** Unique names mean writers never coordinate; tmp+rename means readers never see a half-write. */
async function post(sid: string, message: string, header: { from: string; headline: string }): Promise<string> {
	const dir = boxDir(sid);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${PENDING}${randomBytes(8).toString("hex")}.md`);
	const text = `---\nfrom: ${oneLine(header.from)}\nheadline: ${oneLine(header.headline)}\n---\n\n${message}\n`;
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, text);
	fs.renameSync(tmp, file);
	return file;
}

const PENDING = "pending-"; // filename prefix: not yet announced; removed once, never re-added

/** Order means nothing — one tick delivers them all merged. */
function pendingLetters(dir: string): string[] {
	try {
		return fs.readdirSync(dir)
			.filter((n) => n.startsWith(PENDING) && n.endsWith(".md"))
			.sort();
	} catch {
		return [];
	}
}

// Compaction state, tracked from session events. pi rejects every prompt submission
// while compaction runs ("Cannot submit a prompt while compaction is in progress"), and
// pi.sendUserMessage's binding swallows that rejection (fire-and-forget; the failure is
// only reported as a runtime extension error), so the extension cannot learn a send
// failed — it must simply not send during the window.
let compactionActive = false;

/** Announce waiting letters merged — steer while running or starting (pi counts the
 * session busy from run start, so a letter landing there queues into the starting run
 * instead of racing it), followUp when idle. While compaction runs the tick does nothing:
 * pi rejects prompt submission then, the rejection is not observable through
 * pi.sendUserMessage, and letters stay pending — the prefix IS the retry state — for the
 * first tick after it ends.
 *
 * Delivery is one-way on the pending- prefix: it is stripped only AFTER the notice has been
 * issued, and never re-added. If the send call itself throws, the strip loop never runs and
 * the letters retry. Residual windows: a send that fails silently (the rejection is swallowed
 * by pi's binding) inside the check-to-send gap leaves an un-announced, un-pended letter —
 * an at-most-once loss, the only such window left; a crash after an effective send leaves the
 * prefix on, so the letter is re-announced — a benign duplicate instead of a loss. */
function startInboxLoop(pi: ExtensionAPI, sid: string, isIdle: () => boolean): () => void {
	const dir = boxDir(sid);
	let stopped = false;

	const tick = () => {
		if (stopped || compactionActive) return;
		try {
			const batch: Array<{ pendingPath: string; finalPath: string; text: string }> = [];
			for (const name of pendingLetters(dir)) {
				let text: string;
				try {
					text = fs.readFileSync(path.join(dir, name), "utf-8");
				} catch {
					continue; // unreadable right now: retry on a later tick
				}
				batch.push({
					pendingPath: path.join(dir, name),
					finalPath: path.join(dir, name.slice(PENDING.length)),
					text,
				});
			}
			if (batch.length === 0) return;
			pi.sendUserMessage(
					batch.map((b) => formatNotice(b.finalPath, b.text)).join("\n\n──────── next letter ────────\n\n"),
					{ deliverAs: isIdle() ? "followUp" : "steer" },
			);
			// Strip the pending- prefix — the one-way "notice issued" transition. Reached
			// only if the send call did not throw; no consumer can observe the notice before
			// this synchronous rename, so the announced (prefix-less) path already exists
			// when anyone looks.
			for (const b of batch) {
				try {
					fs.renameSync(b.pendingPath, b.finalPath);
				} catch {} // vanished underneath us: nothing to deliver
			}
		} catch {}
	};

	try {
		fs.mkdirSync(dir, { recursive: true });
	} catch {}
	const timer = setInterval(tick, POLL_MS);
	timer.unref?.();
	// Deferred: a synchronous tick would deliver letters from inside the session_start
	// dispatch — the first turn could start before the pane label is written.
	setTimeout(() => tick(), POLL_MS);

	return () => {
		stopped = true;
		clearInterval(timer);
		try {
			fs.rmdirSync(dir);
		} catch {}
	};
}

/**
 * Revive via `pi --session <sid>` — never `--session-id` to CONTINUE: it is project-scoped
 * and silently creates an empty same-id session from the wrong cwd. pi's own resume logic is
 * the only judge: no label within the budget (pi exited, or waits at an interactive prompt
 * in the detached pane) → fail and close the window. No diagnosis, no remediation.
 */
async function revivePeer(pi: ExtensionAPI, sid: string, cwd: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
	const fail = (stage: string, detail: string) => ({ ok: false, message: `revive failed at ${stage}: ${detail}` });

	const cmdStr = buildCommand({ args: ["--session", sid] });
	const launched = await launchPane(pi, cmdStr, cwd, signal);
	if (!launched.ok) return fail("tmux", launched.message);
	const pane = launched.pane;

	const up = await waitForBoot(pi, sid, pane, signal, REVIVE_TIMEOUT_MS);
	if (up) return { ok: true, message: `session revived via pi --session: sessionId=${sid} | pane=${pane}` };
	await killPane(pi, pane);
	return fail(
		"boot",
		signal?.aborted
			? "revive cancelled while waiting for the session to come up"
			: `the session did not come up within ${REVIVE_TIMEOUT_MS}ms — pi exited, or stopped at an interactive prompt in the detached pane (window closed)`,
	);
}

export default function piPeer(pi: ExtensionAPI) {
	// Only the pane label needs the current session id here (a session is named by itself, not by a spawner).
	let ownSid: string | null = null;

	let stopLoop: (() => void) | null = null;

	// Window label — the TUI pi that owns a pane also names its window
	// `<state glyph><session name>` (sessionId while unnamed), where the glyph is the
	// OSC 7501 state: none when idle, an animated braille spinner while a run or
	// compaction is in flight, a blinking pause while a dialog waits. Writes target the
	// PANE id, which tmux resolves to whichever window currently holds it, so a pane moved
	// elsewhere keeps its label. rename-window clears automatic-rename for that window, so
	// the label sticks instead of falling back to the command name ("pi").
	const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
	const BLINK = ["⏸", " "]; // the space holds the glyph's place, so the name never shifts
	const ANIM_MS = 200;
	const MAX_NAME_CHARS = 18;
	let labeling = false;
	let lastWrittenLabel: string | null = null;
	let runActive = false;
	let blockedActive = false;
	let animFrame = 0;
	let animTimer: ReturnType<typeof setInterval> | null = null;

	const truncateName = (name: string): string => {
		const chars = [...name]; // code points, so a surrogate pair counts as one character
		return chars.length > MAX_NAME_CHARS ? `${chars.slice(0, MAX_NAME_CHARS).join("")}...` : name;
	};

	const writeWindowLabel = async (prefix: string): Promise<void> => {
		if (!labeling) return;
		const pane = process.env.TMUX_PANE;
		if (!pane) return;
		const name = pi.getSessionName()?.trim() || ownSid || "";
		if (!name) return;
		const label = `${prefix}${truncateName(name)}`;
		if (label === lastWrittenLabel) return;
		lastWrittenLabel = label;
		try {
			const r = await pi.exec("tmux", ["rename-window", "-t", pane, label], {});
			if (r.code !== 0) labeling = false; // server unreachable: stay silent from here on
		} catch {
			labeling = false;
		}
	};

	const busy = () => labeling && (runActive || compactionActive || blockedActive);
	const animPrefix = () =>
		blockedActive ? BLINK[Math.floor(animFrame / 3) % BLINK.length] : SPINNER[animFrame % SPINNER.length];
	const refreshLabel = async (): Promise<void> => {
		const active = busy();
		if (active && !animTimer) {
			animFrame = 0;
			animTimer = setInterval(() => {
				animFrame++;
				void writeWindowLabel(animPrefix());
			}, ANIM_MS);
			animTimer.unref?.();
		} else if (!active && animTimer) {
			clearInterval(animTimer);
			animTimer = null;
		}
		await writeWindowLabel(active ? animPrefix() : "");
	};
	const stopAnim = () => {
		if (animTimer) {
			clearInterval(animTimer);
			animTimer = null;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		const sid = ctx.sessionManager.getSessionId();
		ownSid = sid;
		compactionActive = false;
		runActive = false;
		blockedActive = false;
		labeling = false;
		lastWrittenLabel = null;
		stopAnim();
		// Only a TUI owns a pane: a nested print/json pi inherits $TMUX_PANE and would steal it.
		// Best effort — without the label this session reads as dead.
		if (ctx.mode === "tui" && process.env.TMUX_PANE) {
			try {
				await pi.exec("tmux", ["set-option", "-p", "-t", process.env.TMUX_PANE, "@pi_sid", sid], {});
			} catch {}
			labeling = true;
			await writeWindowLabel("");
		}
		stopLoop?.();
		stopLoop = startInboxLoop(pi, sid, () => ctx.isIdle());
	});

	// Track the compaction window so the inbox tick can wait it out (see startInboxLoop):
	// session_compact_failed fires on failure AND abort — including an extension cancelling
	// in session_before_compact — so the flag always has a reset path.
	pi.on("session_before_compact", async () => {
		compactionActive = true;
		await refreshLabel();
	});
	const compactionOver = async () => {
		compactionActive = false;
		await refreshLabel();
	};
	pi.on("session_compact", compactionOver);
	pi.on("session_compact_failed", compactionOver);

	// The label states a dialog occupies and the rename hook. agent_settled is the final
	// boundary after retries/compaction/queued work; the run's outcome is deliberately not
	// shown — the label says whether the session is doing something, not how it ended.
	pi.on("ui_prompt_start", async () => {
		blockedActive = true;
		await refreshLabel();
	});
	pi.on("ui_prompt_end", async () => {
		blockedActive = false;
		await refreshLabel();
	});
	pi.on("agent_settled", async () => {
		runActive = false;
		await refreshLabel();
	});
	pi.on("session_info_changed", async () => {
		await refreshLabel();
	});

	// The run's start boundary: the spinner begins here and ends at agent_settled.
	pi.on("before_agent_start", async () => {
		runActive = true;
		await refreshLabel();
	});

	pi.registerTool({
		name: "peer_spawn",
		label: "Spawn peer",
		description:
			`Spawn an equal pi peer in a tmux pane with a pre-assigned sessionId. ${SKILL_GATE} It returns only once the peer is verifiably up — it blocks up to ~${SPAWN_BOOT_TIMEOUT_MS / 1000}s until the peer labels the pane it was given, and reports a failure instead of handing back a sid that never booted. The returned sid becomes disk-durable a few seconds after return, when the peer submits its first message (pi persists the session file then, not at boot); a peer killed before that leaves no session — its sid goes dark (mail to it is rejected as unknown_session, resume reports not found). The task is delivered at launch as the peer's first user message. The peer runs on pi's own default model: neither your model nor one you name is propagated, so a peer's model is fixed by its own configuration, never by the spawner. The peer starts UNNAMED and is named only by itself via peer_name, so peer_list shows "—" for it and its letters leave from a bare sessionId until it does — that is expected, never a failed spawn. Nothing about the peer is assigned from outside: it is unnamed, and no role or procedure is installed in it — everything it knows about the mission arrives in the task, the context and later letters, so the task has to carry the whole brief. Use peer_send_mail for follow-up letters. context: omit = empty | fork:<sessionId> = fork that session's full history | handoff:<text> = custom context text (prepended to the first message).`,
		promptGuidelines: [
			"Use peer_spawn only when the user asked for parallel/independent work or a task clearly warrants a separate context; every letter sent via peer_send_mail costs the recipient one LLM turn.",
		],
		parameters: Type.Object({
			task: Type.String({ description: "Self-contained first message; delivered at launch as the peer's first user message" }),
			context: Type.Optional(
				Type.String({
					description:
						"fork:<sessionId> | handoff:<text>; omit for empty context. fork: takes the exact lowercase 36-character sessionId (peer_list shows them) and inherits that session's full history — nothing else comes along with it",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const fail = (code: string, detail: string) => errResult(code, detail, { ok: false });

			const tmuxProblem = await tmuxGuard(pi);
			if (tmuxProblem) return fail("no_tmux", tmuxProblem);

			// Pre-assigned id: --session-id creates exactly this session; the wait after launch only confirms it.
			const sid = uuidv7();

			let mode = "empty";
			let forkSid: string | undefined;
			let payload: string | undefined;
			const ctxArg = (params.context ?? "").trim();
			if (ctxArg) {
				const sep = ctxArg.indexOf(":");
				const kind = sep === -1 ? ctxArg : ctxArg.slice(0, sep);
				const rest = sep === -1 ? "" : ctxArg.slice(sep + 1);
				if (kind === "fork") {
					const src = rest.trim();
					if (!UUID_RE.test(src)) return fail("bad_context", `fork: expects an exact lowercase sessionId, got "${rest}"`);
					if (!findSessionById(await scanAllSessions(pi), src)) return fail("unknown_session", `fork: no session with id ${src} (try peer_list)`);
					mode = "fork";
					forkSid = src;
				} else if (kind === "handoff") {
					mode = "handoff";
					payload = rest;
				} else {
					return fail("bad_context", `cannot parse context "${params.context}"; supported: fork:<sessionId> | handoff:<text> | omit for empty`);
				}
			}

			// No --name and no role of any kind: the peer is unnamed until it names itself, and the
			// spawner hands it only the task and the context — nothing about it is assigned from outside.
			const piArgs: string[] = ["--session-id", sid];
			if (forkSid) piArgs.push("--fork", forkSid);

			// Every failure path below removes the record, so a sid that never booted never lingers.
			const launched = await launchPane(
				pi,
				buildCommand({
					args: piArgs,
					firstMessage: payload ? `${payload}\n\n---\n\n${params.task}` : params.task,
				}),
				ctx.cwd,
				signal,
			);
			if (!launched.ok) {
				deletePeerRecord(sid);
				return fail("boot_failed", launched.message);
			}

			if (!(await waitForBoot(pi, sid, launched.pane, signal))) {
				const why = signal?.aborted
					? "spawn cancelled while waiting for the peer to start"
					: `the peer did not come up: its pane vanished, or never labelled the session within ${SPAWN_BOOT_TIMEOUT_MS}ms`;
				deletePeerRecord(sid);
				await killPane(pi, launched.pane);
				return fail("boot_failed", `${why} — pane=${launched.pane} (closed)`);
			}
			addContact(ctx.sessionManager.getSessionId(), sid); // a spawn counts as contact
			const message = `peer launched: sessionId=${sid} | context=${mode} | pane=${launched.pane} — the peer is up and the task was delivered as its first message. It starts unnamed: it names itself with peer_name, so peer_list shows "—" for it until then. Use peer_send_mail for follow-up letters`;
			return {
				content: [{ type: "text" as const, text: message }],
				details: { ok: true, sessionId: sid, pane: launched.pane, contextMode: mode, message },
			};
		},
	});

	pi.registerTool({
		name: "peer_list",
		label: "List sessions",
		description:
			"List pi sessions. " + SKILL_GATE + " The first line summarises the total count and the current page (15 sessions per page, newest first; pass page for older ones). Then one line per session: name | contacts (how many sessions it has spawned or exchanged letters with, either direction) | absolute cwd | YYYY-MM-DD HH:MM | sessionId. contact filters to the sessions that have communicated with one session — pass \"self\" or any exact lowercase 36-character sessionId; a spawn and an exchanged letter both count. To read a session's transcript, resolve its file by sessionId: `find <agentDir>/sessions -name '*_<sessionId>.jsonl'`.",
		parameters: Type.Object({
			contact: Type.Optional(
				Type.String({
					description:
						'Filter to sessions that have communicated with one session: "self" for this session, or the exact lowercase 36-character UUID of any session. A spawn or an exchanged letter counts, in either direction.',
				}),
			),
			page: Type.Optional(
				Type.Number({ description: `1-based page number, ${LIST_PAGE_SIZE} sessions per page (default: 1)` }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const self = ctx.sessionManager.getSessionId();
			let recs = await scanAllSessions(pi);
			if (params.contact) {
				const target = params.contact === "self" ? self : params.contact.trim();
				if (!UUID_RE.test(target)) {
					return errResult(
						"bad_contact",
						`"${params.contact}" is not a sessionId. Pass "self" or the exact lowercase 36-character UUID as peer_list prints it.`,
						{ total: 0 },
					);
				}
				const ids = new Set(readContacts(target));
				recs = recs.filter((r) => ids.has(r.sessionId));
			}

			const total = recs.length;
			const totalPages = Math.max(1, Math.ceil(total / LIST_PAGE_SIZE));
			const page = params.page ?? 1;
			if (!Number.isInteger(page) || page < 1) {
				return errResult(
					"bad_page",
					`"${params.page}" is not a page number. Pass an integer >= 1 (there ${totalPages === 1 ? "is 1 page" : `are ${totalPages} pages`}).`,
					{ total, page: 0, totalPages },
				);
			}
			const start = (page - 1) * LIST_PAGE_SIZE;
			const lines = recs.slice(start, start + LIST_PAGE_SIZE).map((r) => {
				const time = new Date(r.startedAt).toISOString().replace("T", " ").slice(0, 16);
				return `${r.name ?? "—"} | contacts: ${r.contactIds.length || "none"} | ${r.cwd} | ${time} | ${r.sessionId}`;
			});
			const shown = lines.length;
			const header = `total: ${total} matching session${total === 1 ? "" : "s"} | page ${page}/${totalPages}${shown > 0 ? ` | showing ${start + 1}-${start + shown}` : ""}`;
			const text = shown > 0 ? [header, ...lines].join("\n") : `${header}\n(no matching sessions on this page)`;
			return { content: [{ type: "text", text }], details: { total, page, totalPages } };
		},
	});

	pi.on("session_shutdown", async () => {
		stopLoop?.();
		stopLoop = null;
		stopAnim();
	});

	pi.registerTool({
		name: "peer_send_mail",
		label: "Send letter",
		description:
			`Deliver a letter to another session's mailbox (ANY pi session — peers and human-started). ${SKILL_GATE} The recipient must already exist on disk: an id with no session file is rejected with an error and nothing is written or sent (a just-spawned peer becomes addressable a few seconds after peer_spawn returns, once it persists its session file). The letter is stored as a .md file whose frontmatter header (from + headline) you write via the headline parameter. The headline is THE ONLY TEXT THE RECIPIENT SEES before opening the letter: the poll injects the headline plus the file path — never the mail body — so it is not a summary but the line that must make the recipient decide whether this letter matters. Notices reach a running session within ~${POLL_MS / 1000}s — via steer while it is running, via followUp when it is idle — and multiple pending notices are merged into one message. A dead recipient is revived automatically, whether it was spawned as a peer or started by a human (this tool blocks up to ~${REVIVE_TIMEOUT_MS / 1000}s and reports whether the revive succeeded), and reads the notice at boot; if the revive fails the letter stays queued and is read when it next starts. The headline must be self-contained: state who you are (name/sessionId) and what the letter is about, and whether a reply is wanted; the letter body carries everything else, so it can be long.`,
		promptGuidelines: [
			"Batch peer_send_mail letters and keep them substantive: never send acknowledgements or small talk. Multiple pending notices are merged into one message, so one letter per topic is enough. Write a good headline — it is all the recipient sees before deciding whether to open the letter file, so it has to stand on its own.",
		],
		parameters: Type.Object({
			to: Type.String({
				description:
					"Recipient sessionId: the exact lowercase 36-character UUID as peer_list prints it. The session must already exist on disk — an id with no session file is rejected and nothing is sent. Prefixes, a different case and any other variant are rejected — an id is never normalised into a match.",
			}),
			headline: Type.String({
				description:
					"The one or two lines the recipient sees FIRST — injected as-is, while the body is not: your identity (name/sessionId), the letter's main content/ask, and whether a reply is wanted. Written into the letter's frontmatter header; the recipient must be able to triage the letter from it alone.",
			}),
			message: Type.String({ description: "Full letter text; stored in the letter file for the recipient to read" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const tmuxProblem = await tmuxGuard(pi);
			if (tmuxProblem) return errResult("no_tmux", tmuxProblem, { state: "no_tmux" });
			// The letter is composed but not yet on disk: a recipient that exists nowhere on disk is a typo (or a
			// peer that never booted), so refuse it before writing anything — an unreadable letter in a dead
			// mailbox is invisible to both sides.
			const sid = params.to.trim();
			if (!UUID_RE.test(sid)) {
				return errResult(
					"bad_sessionId",
					`"${params.to}" is not a sessionId. Pass the exact lowercase 36-character UUID as peer_list prints it.`,
					{ state: "bad_sessionId" },
				);
			}
			const records = await scanAllSessions(pi);
			const target = findSessionById(records, sid);
			if (!target) {
				return errResult(
					"unknown_session",
					`no session with id ${sid} exists on disk; nothing was sent. Pass the exact sessionId of an existing session (peer_list shows them).`,
					{ state: "unknown_session", sessionId: sid },
				);
			}
			const self = ctx.sessionManager.getSessionId();
			const selfName = findSessionById(records, self)?.name;
			const from = selfName ? `${selfName} (sessionId: ${self})` : `sessionId: ${self}`;
			const letterFile = await post(sid, params.message, { from, headline: params.headline });
			addContact(self, sid); // an exchanged letter counts as contact
			const label = target.name ?? sid;
			const done = (state: string, text: string) => ({
				content: [{ type: "text" as const, text: `${text} | letter file: ${letterFile}` }],
				details: { recipient: label, sessionId: sid, state, letterFile },
			});

			// paneLabels throws if tmux died mid-call (we are behind tmuxGuard) — an honest error
			// beats a false "not alive" that would push a live peer down the revive path.
			if ([...(await paneLabels(pi)).values()].includes(sid)) {
				return done("alive", `sent → ${label} — alive; it picks the letter up within ~${POLL_MS / 1000}s`);
			}
			// Empty recorded cwd (old sessions) falls back to the sender's.
			const r = await revivePeer(pi, sid, target.cwd || ctx.cwd, signal);
			return r.ok
				? done("revived", `sent → ${label} — it was not alive and has now been revived (${r.message}); it reads the letter at boot`)
				: done(
						"revive_failed",
						`sent → ${label} — not alive and the revive FAILED (${r.message}); the letter is queued and will be read whenever it next starts`,
					);
		},
	});

	// Self-only by design: a rename of ANOTHER session is a request, not a write — it goes through a
	// letter (peer_send_mail), so the recipient also learns WHY its name changed. The read path is
	// the file tail on purpose: it is the same value every external reader (peer_list) sees.
	pi.registerTool({
		name: "peer_name",
		label: "Read or set own session name",
		description:
			"Read or set THIS session's name — a peer's identity carrier: it declares what this session does, what it is responsible for, and its current state; peer_list shows it first, and it is often the only thing a reader sees before deciding to mail, fork, or skip. A session starts unnamed and no one can name it from outside: peer_spawn has no name parameter, so a spawned peer names itself in its first turn. " + SKILL_GATE + " Omit name to read the current name exactly as it exists on disk — the last session_info entry of this session's file, the same value every external reader sees; a session with no name entry reads as unnamed. Pass name to set it — effective immediately for this process and on disk. This tool never touches another session: to change another session's name (dead or alive — peer_send_mail revives a dead recipient), send a letter stating the reason and the new name; the recipient renames itself.",
		promptGuidelines: [
			"A name change is almost always a state change: update your own name with peer_name in the same run that changes your state (retirement, redirection, reassignment) — never rename another session, ask it by letter.",
		],
		parameters: Type.Object({
			name: Type.Optional(
				Type.String({
					description: "New name for this session — function, responsibility, and state. Omit to read the current name.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sid = ctx.sessionManager.getSessionId();
			if (params.name === undefined) {
				const { name, file } = readNameFromFile(sid);
				const text = name
					? `this session's name: ${name}`
					: file
						? "this session has no name on disk yet — set one with peer_name (function, responsibility, state)."
						: "this session's file is not on disk yet (pi persists it with this session's first submitted message); a name set now takes effect in this process and lands on disk with the file.";
				return { content: [{ type: "text" as const, text }], details: { name, sessionId: sid, file } };
			}
			const name = params.name.trim();
			if (!name) {
				return errResult(
					"bad_name",
					"a name cannot be empty or whitespace-only — pass a non-empty name, or omit it to read the current name.",
				);
			}
			pi.setSessionName(name);
			const message = `session renamed: ${name} — effective immediately for this process and on disk; peer_list and every file reader see it from now on`;
			return {
				content: [{ type: "text" as const, text: message }],
				details: { name, sessionId: sid, message },
			};
		},
	});
}
