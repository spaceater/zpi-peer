import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { Type } from "typebox";
import { getAgentDir, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const NOT_IN_TMUX_SERVER_DOWN =
	"tmux is not running and this pi instance is not inside it ($TMUX is unset). Peers live in windows of the caller's own tmux session, so start tmux and run pi inside it first — without that, peer_spawn / peer_list / peer_send_letter cannot work properly.";
const NOT_IN_TMUX_SERVER_UP =
	"a tmux server is running, but this pi instance is not inside tmux ($TMUX is unset). Peers live in windows of the caller's own tmux session, so move this pi instance into a tmux pane (restart it inside tmux) first — outside tmux, peer_spawn / peer_list / peer_send_letter cannot work properly.";
const POLL_MS = 1500;
const SKILL_GATE =
	"Before calling this tool, read the peer-orchestrator skill.";
const REVIVE_TIMEOUT_MS = 25_000;
const SPAWN_BOOT_TIMEOUT_MS = 20_000;
const LIST_PAGE_SIZE = 15;
const MAX_RECIPIENTS = 8;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
interface SessionRecord {
	sessionId: string;
	name: string | null;
	cwd: string;
	startedAt: number;
	contactIds: string[];
}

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

async function launchPane(
	pi: ExtensionAPI,
	cmdStr: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ ok: true; pane: string } | { ok: false; message: string }> {
	try {
		const r = await pi.exec("tmux", ["new-window", "-d", "-P", "-F", "#{pane_id}", "-c", cwd, cmdStr], { signal });
		if (r.code !== 0) return { ok: false, message: (r.stderr || r.stdout).trim() || `tmux exited ${r.code}` };
		return { ok: true, pane: r.stdout.trim().split("\n").pop() ?? "" };
	} catch (e: any) {
		return { ok: false, message: `tmux could not be run: ${String(e?.message ?? e)}` };
	}
}

async function killPane(pi: ExtensionAPI, pane: string): Promise<void> {
	try {
		await pi.exec("tmux", ["kill-pane", "-t", pane], {});
	} catch {}
}

// pane_id -> @pi_sid of every live pane. THROWS when tmux is unreachable — never let that read as
// "nothing is alive", which would push a live peer down the revive path.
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

// A pane's @pi_sid is written by the TUI pi that owns it and dies with it (no TTL needed). Boot is
// confirmed only by the label matching the sid; a vanished pane means pi exited and fails at once.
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
			return false;
		}
		const label = labels.get(pane);
		if (label === sid) return true;
		if (label === undefined) return false;
		await new Promise((r) => setTimeout(r, 500));
	}
	return false;
}

const registryDir = () => path.join(getAgentDir(), "peer", "registry");

const sessionDir = (sid: string) => path.join(registryDir(), sid);

const contactsFile = (sid: string) => path.join(sessionDir(sid), "contacts.txt");

// Append-only, one id per line: a single short O_APPEND write is atomic under the kernel's inode lock,
// so there is no read-modify-write to race; a torn line is dropped by the UUID check on read.
function addContact(a: string, b: string): void {
	try {
		fs.mkdirSync(sessionDir(a), { recursive: true });
		fs.mkdirSync(sessionDir(b), { recursive: true });
		fs.appendFileSync(contactsFile(a), `${b}\n`);
		fs.appendFileSync(contactsFile(b), `${a}\n`);
	} catch {}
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

function deletePeerRecord(sid: string): void {
	try {
		fs.rmSync(sessionDir(sid), { recursive: true, force: true });
	} catch {}
}

// A failed spawn must leave nothing behind: the registry entry plus any session file pi already
// persisted. The sid is minted for this one attempt, so a matching file can only be its. Runs AFTER
// kill-pane — deleting a file a live pi still writes would only let it reappear.
function deleteFailedSpawn(sid: string): void {
	deletePeerRecord(sid);
	try {
		const file = findSessionFile(sid);
		if (file) fs.rmSync(file, { force: true });
	} catch {}
}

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

function findSessionById(records: SessionRecord[], sessionId: string): SessionRecord | undefined {
	return records.find((r) => r.sessionId === sessionId);
}

// The sid is the only key a caller has: the directory slug and the timestamp prefix are not derivable
// from it, so the file is found by suffix.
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
			} catch {}
		}
	} catch {
		return { name: null, file };
	}
	return { name, file };
}

function errResult(code: string, detail: string, extra?: Record<string, unknown>) {
	const message = `${code}: ${detail}`;
	return {
		content: [{ type: "text" as const, text: message }],
		details: { code, message, ...extra },
		isError: true,
	};
}

const boxDir = (sid: string) => path.join(getAgentDir(), "peer", "letters", sid);
const archiveDir = (sid: string) => path.join(boxDir(sid), "archive");
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function formatNotice(file: string, text: string): string {
	const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
	const pick = (key: string) => new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(header)?.[1]?.trim() || null;
	return [
		`New letter received.`,
		`From: ${pick("from") ?? "unknown sender"}`,
		`Headline: ${pick("headline") ?? "(no headline header)"}`,
		`Full letter file: "${file}" — read it yourself with the read tool, then move it into the archive with mv "${file}" "${path.join(path.dirname(file), "archive")}/" so the mailbox stays clean.`,
	].join("\n");
}

// The mailbox plus its archive subdirectory, created together. Archiving is a move inside the
// mailbox, so the inbox scan (which only matches pending-*.md) can never mistake it for a new letter.
function ensureBox(sid: string): void {
	try {
		fs.mkdirSync(archiveDir(sid), { recursive: true });
	} catch {}
}

async function post(sid: string, message: string, header: { from: string; headline: string }): Promise<string> {
	ensureBox(sid);
	const dir = boxDir(sid);
	const file = path.join(dir, `${PENDING}${randomBytes(8).toString("hex")}.md`);
	const text = `---\nfrom: ${oneLine(header.from)}\nheadline: ${oneLine(header.headline)}\n---\n\n${message}\n`;
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, text);
	fs.renameSync(tmp, file);
	return file;
}

// Letters live at <agentDir>/peer/letters/<sid>/pending-<hex>.md. The pending- prefix is the retry
// state: the poll strips it only after the notice was issued and never re-adds it. A send that fails
// silently leaves one unannounced letter; a crash after an effective send re-announces (a benign
// duplicate) rather than losing the letter.
const PENDING = "pending-";

function pendingLetters(dir: string): string[] {
	try {
		return fs.readdirSync(dir)
			.filter((n) => n.startsWith(PENDING) && n.endsWith(".md"))
			.sort();
	} catch {
		return [];
	}
}

// pi rejects every prompt submission while compaction runs, and that rejection is not observable
// through sendUserMessage — so the inbox tick must not send at all during this window.
let compactionActive = false;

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
					continue;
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
			for (const b of batch) {
				try {
					fs.renameSync(b.pendingPath, b.finalPath);
				} catch {}
			}
		} catch {}
	};

	ensureBox(sid);
	const timer = setInterval(tick, POLL_MS);
	timer.unref?.();
	// Deferred: a synchronous tick would deliver letters from inside the session_start dispatch.
	setTimeout(() => tick(), POLL_MS);

	return () => {
		stopped = true;
		clearInterval(timer);
		try {
			fs.rmdirSync(dir);
		} catch {}
	};
}

// Resume is `pi --session`, never `pi --session-id`, which is project-scoped and silently creates an
// empty same-id session from the wrong cwd.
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
	let ownSid: string | null = null;

	let stopLoop: (() => void) | null = null;

	const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
	const BLINK = ["⏸", " "];
	const ANIM_MS = 200;
	const MAX_NAME_CHARS = 18;
	let labeling = false;
	let lastWrittenLabel: string | null = null;
	let runActive = false;
	let blockedActive = false;
	let animFrame = 0;
	let animTimer: ReturnType<typeof setInterval> | null = null;

	const truncateName = (name: string): string => {
		const chars = [...name];
		return chars.length > MAX_NAME_CHARS ? `${chars.slice(0, MAX_NAME_CHARS).join("")}...` : name;
	};

	// The label targets the PANE id, which tmux resolves to whichever window currently holds it, so a
	// pane moved elsewhere keeps its label. rename-window clears automatic-rename, so the label sticks
	// instead of falling back to the command name ("pi").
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
			if (r.code !== 0) labeling = false;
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
		// Only a TUI owns a pane: a nested print/json pi inherits $TMUX_PANE and would steal the label.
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

	pi.on("before_agent_start", async () => {
		runActive = true;
		await refreshLabel();
	});

	pi.registerTool({
		name: "peer_spawn",
		label: "Spawn peer",
		description:
			`Spawn an equal pi peer in its own tmux pane and return its sessionId once it is verifiably up. ${SKILL_GATE} After the spawn, follow up with peer_send_letter.`,
		parameters: Type.Object({
			task: Type.String({ description: "The peer's entire brief; delivered at launch as its first user message" }),
			context: Type.Optional(
				Type.String({
					description:
						"fork:<sessionId> inherits that session's full history | handoff:<text> passes custom text | omit for empty",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const fail = (code: string, detail: string) => errResult(code, detail, { ok: false });

			const tmuxProblem = await tmuxGuard(pi);
			if (tmuxProblem) return fail("no_tmux", tmuxProblem);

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

			const piArgs: string[] = ["--session-id", sid];
			if (forkSid) piArgs.push("--fork", forkSid);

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
				deleteFailedSpawn(sid);
				return fail("boot_failed", launched.message);
			}

			if (!(await waitForBoot(pi, sid, launched.pane, signal))) {
				const why = signal?.aborted
					? "spawn cancelled while waiting for the peer to start"
					: `the peer did not come up: its pane vanished, or never labelled the session within ${SPAWN_BOOT_TIMEOUT_MS}ms`;
				await killPane(pi, launched.pane);
				deleteFailedSpawn(sid);
				return fail("boot_failed", `${why} — pane=${launched.pane} (closed)`);
			}
			addContact(ctx.sessionManager.getSessionId(), sid);
			const message = `peer launched: sessionId=${sid} | context=${mode} | pane=${launched.pane} — the peer is up and the task was delivered as its first message. It starts unnamed: it names itself with peer_name, so peer_list shows "—" for it until then. Use peer_send_letter for follow-up letters`;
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
			`List pi sessions with name, contact count, cwd and sessionId, newest first. ${SKILL_GATE}`,
		parameters: Type.Object({
			contact: Type.Optional(
				Type.String({
					description:
						'Filter: "self" or an exact sessionId — the sessions that have spawned or exchanged letters with it, either direction',
				}),
			),
			page: Type.Optional(Type.Number({ description: `1-based page number (${LIST_PAGE_SIZE} sessions per page, default 1)` })),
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
		name: "peer_send_letter",
		label: "Send letter",
		description:
			`Deliver a letter to one or more pi sessions' mailboxes (peers and human-started alike). Dead recipients are revived automatically, so one call can block up to ~${REVIVE_TIMEOUT_MS / 1000}s. ${SKILL_GATE}`,
		promptGuidelines: [
			"peer_send_letter: address only the sessions that need the letter — each recipient costs one LLM turn.",
		],
		parameters: Type.Object({
			to: Type.Array(
				Type.String({ description: "One recipient: the exact lowercase 36-character UUID as peer_list prints it" }),
				{
					minItems: 1,
					description: `Recipient sessionIds — every one must exist on disk, or the whole call is rejected and nothing is sent (max ${MAX_RECIPIENTS}); duplicates are collapsed`,
				},
			),
			headline: Type.String({
				description:
					"The only text the recipient sees before opening the letter: who you are (name/sessionId), what it is about, whether a reply is wanted",
			}),
			message: Type.String({ description: "Letter body; may be long — say where to reply" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const tmuxProblem = await tmuxGuard(pi);
			if (tmuxProblem) return errResult("no_tmux", tmuxProblem, { state: "no_tmux" });

			const ids = [...new Set(params.to.map((s) => s.trim()).filter((s) => s !== ""))];
			if (ids.length === 0) {
				return errResult("bad_sessionId", "to is empty. Pass at least one exact sessionId (peer_list shows them); nothing was sent.", {
					state: "bad_sessionId",
				});
			}
			const bad = ids.filter((id) => !UUID_RE.test(id));
			if (bad.length > 0) {
				return errResult(
					"bad_sessionId",
					`${bad.map((b) => `"${b}"`).join(", ")} ${bad.length === 1 ? "is not a sessionId" : "are not sessionIds"}. Pass the exact lowercase 36-character UUID as peer_list prints it; nothing was sent.`,
					{ state: "bad_sessionId", sessionIds: bad },
				);
			}
			if (ids.length > MAX_RECIPIENTS) {
				return errResult(
					"too_many_recipients",
					`${ids.length} recipients in one call (max ${MAX_RECIPIENTS}); nothing was sent. Each recipient costs one LLM turn, so send to the sessions that actually need this letter, or split a genuinely broad announcement into batches.`,
					{ state: "too_many_recipients", sessionIds: ids },
				);
			}

			const records = await scanAllSessions(pi);
			const unknown = ids.filter((id) => !findSessionById(records, id));
			if (unknown.length > 0) {
				return errResult(
					"unknown_session",
					`no session with id ${unknown.join(", ")} exists on disk; nothing was sent. Pass the exact sessionIds of existing sessions (peer_list shows them).`,
					{ state: "unknown_session", sessionIds: unknown },
				);
			}

			const self = ctx.sessionManager.getSessionId();
			const selfName = findSessionById(records, self)?.name;
			const from = selfName ? `${selfName} (sessionId: ${self})` : `sessionId: ${self}`;
			type DeliveryState = "alive" | "revived" | "revive_failed";
			const deliveries: Array<{
				sessionId: string;
				label: string;
				cwd: string;
				letterFile: string;
				state: DeliveryState | "queued";
				reviveMessage?: string;
			}> = [];

			// Letters exist before any revive: a revived session must find its notice already on disk.
			for (const id of ids) {
				const target = findSessionById(records, id)!;
				const letterFile = await post(id, params.message, { from, headline: params.headline });
				addContact(self, id);
				deliveries.push({
					sessionId: id,
					label: target.name ?? id,
					cwd: target.cwd || ctx.cwd,
					letterFile,
					state: "queued",
				});
			}

			const alive = new Set((await paneLabels(pi)).values());
			for (const d of deliveries) if (alive.has(d.sessionId)) d.state = "alive";

			await Promise.all(
				deliveries
					.filter((d) => d.state !== "alive")
					.map(async (d) => {
						const r = await revivePeer(pi, d.sessionId, d.cwd, signal);
						d.state = r.ok ? "revived" : "revive_failed";
						d.reviveMessage = r.message;
					}),
			);

			const outcome = (d: (typeof deliveries)[number]): string =>
				d.state === "alive"
					? `alive; it picks the letter up within ~${POLL_MS / 1000}s`
					: d.state === "revived"
						? `it was not alive and has now been revived (${d.reviveMessage}); it reads the letter at boot`
						: `not alive and the revive FAILED (${d.reviveMessage}); the letter is queued and will be read whenever it next starts`;
			const counts = { alive: 0, revived: 0, revive_failed: 0 };
			for (const d of deliveries) counts[d.state as DeliveryState]++;
			const summary = deliveries.map((d) => ({
				label: d.label,
				sessionId: d.sessionId,
				state: d.state,
				letterFile: d.letterFile,
				...(d.reviveMessage ? { reviveMessage: d.reviveMessage } : {}),
			}));

			if (deliveries.length === 1) {
				const d = deliveries[0];
				return {
					content: [
						{ type: "text" as const, text: `sent → ${d.label} — ${outcome(d)} | letter file: ${d.letterFile}` },
					],
					details: { recipient: d.label, sessionId: d.sessionId, state: d.state, letterFile: d.letterFile, recipients: summary },
				};
			}
			const tally = [
				`alive: ${counts.alive}`,
				`revived: ${counts.revived}`,
				...(counts.revive_failed > 0 ? [`revive failed: ${counts.revive_failed}`] : []),
			].join(" | ");
			const text = [
				`sent → ${deliveries.length} recipients | ${tally}`,
				...deliveries.map((d) => `- ${d.label} (${d.sessionId}) — ${outcome(d)} | letter file: ${d.letterFile}`),
			].join("\n");
			return { content: [{ type: "text" as const, text }], details: { recipients: summary, ...counts } };
		},
	});

	// Self-only by design: renaming ANOTHER session is a request, not a write — it goes through a
	// letter, so the recipient also learns why its name changed.
	pi.registerTool({
		name: "peer_name",
		label: "Read or set own session name",
		description:
			`Read or set THIS session's own name. ${SKILL_GATE}`,
		promptGuidelines: [
			"peer_name: rename yourself in the same run as any state change (retirement, redirection).",
		],
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Name to set; omit to read the current name" })),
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
