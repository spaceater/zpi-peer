import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import net from "node:net";
import { Type } from "typebox";
import { getAgentDir, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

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

type BackendKind = "console" | "tmux" | "herdr";

const herdrBin = process.env.HERDR_BIN_PATH || "herdr";
// Identity lives in the peer process itself: injected into its environment at launch, read back from
// /proc while it runs. Nothing is written to disk, so "the process exists" is the whole liveness rule.
const ENV_SPAWNED = "ZPI_PEER_SPAWNED";
const spawnedByPeer = process.env[ENV_SPAWNED] === "1";

async function herdrExec(pi: ExtensionAPI, args: string[], signal?: AbortSignal, timeout = 3000): Promise<string> {
	const r = await pi.exec(herdrBin, args, { timeout, signal });
	if (r.code !== 0) {
		throw new Error(`herdr ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
	}
	return r.stdout;
}

// A running server says nothing about THIS process, and a pane-scoped query already proves the server
// is reachable, so "am I inside the backend" is one query per backend — never a list-sessions probe,
// which would also accept a stale $TMUX inherited from a closed pane.
async function herdrPaneContext(pi: ExtensionAPI): Promise<string | null> {
	const pane = process.env.HERDR_PANE_ID;
	if (process.env.HERDR_ENV !== "1" || !pane || !process.env.HERDR_SOCKET_PATH) return null;
	try {
		const out = JSON.parse(await herdrExec(pi, ["pane", "get", pane], undefined, 1500));
		return out?.result?.pane?.pane_id === pane ? pane : null;
	} catch {
		return null;
	}
}

async function tmuxPaneContext(pi: ExtensionAPI): Promise<string | null> {
	const pane = process.env.TMUX_PANE;
	if (!process.env.TMUX || !pane || !/^%\d+$/.test(pane)) return null;
	try {
		const r = await pi.exec("tmux", ["display-message", "-p", "-t", pane, "#{pane_id}"], { timeout: 1500 });
		return r.code === 0 && r.stdout.trim() === pane ? pane : null;
	} catch {
		return null;
	}
}

// One rule, no overrides: the first backend whose pane actually answers wins. A server being up is not
// evidence — a stale $TMUX or $HERDR_ENV inherited from a closed pane must not be trusted — so each
// backend is admitted only by a pane-scoped query, and console is what remains.
let backendPromise: Promise<BackendKind> | null = null;

function resolveBackend(pi: ExtensionAPI): Promise<BackendKind> {
	backendPromise ??= (async () => {
		if (await herdrPaneContext(pi)) return "herdr";
		if (await tmuxPaneContext(pi)) return "tmux";
		return "console";
	})();
	return backendPromise;
}

// ---------------------------------------------------------------------------------------------------
const PEER_TAG = "zpi-peer";
const CONSOLE_TAG = `${PEER_TAG}-console-`;

let consoleCarrier: { stop: () => void } | null = null;

const consoleAddress = (sid: string) =>
	process.platform === "win32" ? `\\\\.\\pipe\\${CONSOLE_TAG}${sid}` : `\0${CONSOLE_TAG}${sid}`;

// ---- macOS: launchd-held name via CoreFoundation (bun:ffi, part of the pi runtime) ----------------
interface MacPorts {
	createLocal: (name: string) => unknown;
	createRemote: (name: string) => unknown;
	release: (ref: unknown) => void;
}

let macPorts: Promise<MacPorts | null> | null = null;

function loadMacPorts(): Promise<MacPorts | null> {
	macPorts ??= (async () => {
		if (process.platform !== "darwin") return null;
		try {
			const ffi: any = await import("bun:ffi");
			const cf = ffi.dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
				CFStringCreateWithCString: { args: [ffi.FFIType.ptr, ffi.FFIType.cstring, ffi.FFIType.u32], returns: ffi.FFIType.ptr },
				CFMessagePortCreateLocal: {
					args: [ffi.FFIType.ptr, ffi.FFIType.ptr, ffi.FFIType.ptr, ffi.FFIType.ptr, ffi.FFIType.ptr],
					returns: ffi.FFIType.ptr,
				},
				CFMessagePortCreateRemote: { args: [ffi.FFIType.ptr, ffi.FFIType.ptr], returns: ffi.FFIType.ptr },
				CFRelease: { args: [ffi.FFIType.ptr], returns: ffi.FFIType.void },
			}).symbols;
			const string = (text: string) => cf.CFStringCreateWithCString(null, text, 0x08000100);
			return {
				createLocal: (name: string) => cf.CFMessagePortCreateLocal(null, string(name), null, null, null),
				createRemote: (name: string) => cf.CFMessagePortCreateRemote(null, string(name)),
				release: (ref: unknown) => {
					if (ref) cf.CFRelease(ref);
				},
			};
		} catch {
			return null;
		}
	})();
	return macPorts;
}

// ---- writing the console name --------------------------------------------------------------------
async function publishConsole(sid: string): Promise<boolean> {
	unpublishConsole();
	const address = consoleAddress(sid);
	if (process.platform === "darwin") {
		const ports = await loadMacPorts();
		if (!ports) return false;
		const local = ports.createLocal(`${PEER_TAG}-${sid}`);
		if (!local) return false;
		consoleCarrier = { stop: () => ports.release(local) };
		return true;
	}
	return await new Promise<boolean>((resolve) => {
		let settled = false;
		const done = (ok: boolean) => {
			if (settled) return;
			settled = true;
			if (!ok) {
				try {
					server.close();
				} catch {}
			}
			resolve(ok);
		};
		// The name alone is the identity; nothing is ever expected to connect, so connections are dropped.
		const server = net.createServer((socket) => socket.destroy());
		server.on("error", () => done(false));
		server.listen(address, () => {
			server.unref?.();
			consoleCarrier = {
				stop: () => {
					try {
						server.close();
					} catch {}
				},
			};
			done(true);
		});
		setTimeout(() => done(false), 2000).unref?.();
	});
}

function unpublishConsole(): void {
	const carrier = consoleCarrier;
	consoleCarrier = null;
	try {
		carrier?.stop();
	} catch {}
}

// ---- reading the console name --------------------------------------------------------------------
async function consoleAlive(sid: string): Promise<boolean> {
	const name = `${CONSOLE_TAG}${sid}`;
	if (process.platform === "win32") {
		let names: string[];
		try {
			names = fs.readdirSync("\\\\.\\pipe\\");
		} catch (e: any) {
			throw new Error(`cannot list the Windows pipe namespace: ${String(e?.message ?? e)}`);
		}
		return names.includes(name);
	}
	if (process.platform === "darwin") {
		const ports = await loadMacPorts();
		if (!ports) throw new Error("macOS console identity needs bun:ffi (CoreFoundation), which this pi runtime does not provide");
		const remote = ports.createRemote(`${PEER_TAG}-${sid}`);
		if (!remote) return false;
		ports.release(remote);
		return true;
	}
	let raw: string;
	try {
		raw = fs.readFileSync("/proc/net/unix", "utf-8");
	} catch (e: any) {
		throw new Error(`cannot read /proc/net/unix: ${String(e?.message ?? e)}`);
	}
	return raw.includes(`@${CONSOLE_TAG}${sid}`);
}

// ---- liveness ------------------------------------------------------------------------------------
// One carrier for every environment: the kernel-level name this process itself holds (abstract socket on
// Linux, named pipe on Windows, CFMessagePort on macOS). A peer in tmux or Herdr is an ordinary separate
// process, so the same name works there — and it knows nothing about any multiplexer's protocol, which is
// where the Herdr reporting bug came from.
async function publishSession(sid: string): Promise<boolean> {
	return publishConsole(sid);
}

function shq(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

const WIN = process.platform === "win32";

function piLauncher(): string[] {
	const script = process.argv[1];
	if (process.env.PI_PEER_CMD) return [process.env.PI_PEER_CMD];
	if (script && !script.startsWith("/$bunfs/root/") && fs.existsSync(script)) return [process.execPath, script];
	if (/^(node|bun)(\.exe)?$/i.test(path.basename(process.execPath))) return ["pi"];
	return [process.execPath];
}

function buildCommand(opts: { args: string[]; firstMessage?: string }): string {
	const msg = opts.firstMessage;
	const positional = msg === undefined || msg === "" ? "" : ` -- ${shq(/^[-@]/.test(msg) ? ` ${msg}` : msg)}`;
	return `${[...piLauncher(), ...opts.args].map(shq).join(" ")}${positional}`;
}

// Windows has no shell in the way here: `start` takes the program and its arguments as separate tokens,
// and nothing but fixed ASCII ever travels this way (the brief goes through the mailbox instead).
function buildWinArgv(opts: { args: string[]; firstMessage?: string }): { exe: string; args: string[] } {
	const [exe, ...prefix] = piLauncher();
	const msg = opts.firstMessage;
	const positional = msg === undefined || msg === "" ? [] : ["--", /^[-@]/.test(msg) ? ` ${msg}` : msg];
	return { exe, args: [...prefix, ...opts.args, ...positional] };
}

function buildWinCommandLine(opts: { args: string[]; firstMessage?: string }): string {
	const { exe, args } = buildWinArgv(opts);
	// Anything with a space or a cmd metacharacter gets quotes; the brief is validated against embedded
	// quotes beforehand, so this cannot produce a token cmd mis-parses.
	const quote = (token: string) => (/[\s&|<>^()]/.test(token) ? `"${token}"` : token);
	return [exe, ...args].map(quote).join(" ");
}

// Marks the window as opened by this extension, so that pi may put its own name on it.
function withIdentity(cmdStr: string): string {
	return `${ENV_SPAWNED}=1 exec ${cmdStr}`;
}

const TERMINALS: Array<{ bin: string; args: (o: { title: string; cwd: string; cmd: string }) => string[] }> = [
	{ bin: "kitty", args: ({ title, cwd, cmd }) => ["--title", title, "--directory", cwd, "sh", "-c", cmd] },
	{ bin: "wezterm", args: ({ cwd, cmd }) => ["start", "--cwd", cwd, "--", "sh", "-c", cmd] },
	{ bin: "alacritty", args: ({ title, cwd, cmd }) => ["--title", title, "--working-directory", cwd, "-e", "sh", "-c", cmd] },
	{ bin: "foot", args: ({ title, cwd, cmd }) => ["--title", title, "--working-directory", cwd, "sh", "-c", cmd] },
	// Konsole renders its tab title (which is what its window caption shows) from a format string whose
	// default `%d : %n` never reads the program's OSC title; `%w` is that title. Overriding it per launch
	// leaves the user's profiles untouched.
	{ bin: "konsole", args: ({ title, cwd, cmd }) => ["-p", "LocalTabTitleFormat=%w", "--title", title, "--workdir", cwd, "-e", "sh", "-c", cmd] },
	{ bin: "gnome-terminal", args: ({ title, cwd, cmd }) => ["--title", title, "--working-directory", cwd, "--", "sh", "-c", cmd] },
	{ bin: "xfce4-terminal", args: ({ title, cwd, cmd }) => ["--title", title, "--working-directory", cwd, "-x", "sh", "-c", cmd] },
	// No working-directory flag: the shell changes directory itself.
	{ bin: "x-terminal-emulator", args: ({ title, cwd, cmd }) => ["-T", title, "-e", "sh", "-c", `cd ${shq(cwd)} && ${cmd}`] },
	{ bin: "xterm", args: ({ title, cwd, cmd }) => ["-T", title, "-e", "sh", "-c", `cd ${shq(cwd)} && ${cmd}`] },
];

function findTerminal(): { bin: string; path: string; args: (o: { title: string; cwd: string; cmd: string }) => string[] } | null {
	const dirs = (process.env.PATH || "").split(":").filter(Boolean);
	for (const term of TERMINALS) {
		for (const dir of dirs) {
			const full = path.join(dir, term.bin);
			try {
				fs.accessSync(full, fs.constants.X_OK);
				return { ...term, path: full };
			} catch {}
		}
	}
	return null;
}

interface LaunchSpec {
	sid: string;
	cwd: string;
	args: string[];
	firstMessage?: string;
}

interface Launch {
	where: string;
	// Owned by the launch: whatever started it also knows how to take it down again.
	stop: () => Promise<void>;
}

async function launchInBackend(
	pi: ExtensionAPI,
	kind: BackendKind,
	spec: LaunchSpec,
	signal?: AbortSignal,
): Promise<{ ok: true; launch: Launch } | { ok: false; message: string }> {
	const cmd = withIdentity(buildCommand({ args: spec.args, firstMessage: spec.firstMessage }));
	try {
		if (kind === "tmux") {
			const r = await pi.exec("tmux", ["new-window", "-d", "-P", "-F", "#{pane_id}", "-c", spec.cwd, cmd], { signal });
			if (r.code !== 0) return { ok: false, message: (r.stderr || r.stdout).trim() || `tmux exited ${r.code}` };
			const pane = r.stdout.trim().split("\n").pop() ?? "";
			return {
				ok: true,
				launch: {
					where: `tmux window (pane ${pane})`,
					stop: async () => {
						try {
							await pi.exec("tmux", ["kill-pane", "-t", pane], { timeout: 2000 });
						} catch {}
					},
				},
			};
		}
		if (kind === "herdr") {
			const current = JSON.parse(await herdrExec(pi, ["pane", "current", "--current"], signal, 2000));
			const workspace = current.result?.pane?.workspace_id;
			if (!workspace) throw new Error("Herdr did not resolve the caller's workspace");
			// POSIX: arbitrary multiline task text travels out of band through an env var, so only a fixed
			// command goes through the PTY. Windows: the brief already rides in the mailbox, so the command is
			// plain ASCII and Herdr's own env channel carries the spawn marker instead of a shell prefix.
			const created = JSON.parse(
				await herdrExec(pi, ["tab", "create", "--workspace", workspace, "--cwd", spec.cwd, "--no-focus",
					"--env", WIN ? `${ENV_SPAWNED}=1` : `ZPI_PEER_LAUNCH=unset ZPI_PEER_LAUNCH; ${cmd}`], signal),
			);
			const pane = created.result?.root_pane?.pane_id;
			if (!pane) throw new Error("Herdr did not return the new tab's root pane");
			const stop = async () => {
				try {
					await herdrExec(pi, ["pane", "close", pane], undefined, 2000);
				} catch {}
			};
			try {
				await herdrExec(
					pi,
					["pane", "run", pane, WIN ? buildWinCommandLine({ args: spec.args, firstMessage: spec.firstMessage }) : 'exec /bin/sh -c "$ZPI_PEER_LAUNCH"'],
					signal,
				);
			} catch (e) {
				await stop();
				throw e;
			}
			return { ok: true, launch: { where: `Herdr tab (pane ${pane})`, stop } };
		}
		if (WIN) {
			// Node cannot ask for CREATE_NEW_CONSOLE, so a console app would inherit this process's console
			// and wreck the TUI; `start` is the only way to give it a window of its own. /WAIT keeps the
			// intermediate cmd alive for the window's whole life, which is what makes the pid below killable.
			const { exe, args: argv } = buildWinArgv({ args: spec.args, firstMessage: spec.firstMessage });
			const child = spawn(
				process.env.ComSpec || "cmd.exe",
				["/d", "/c", "start", "", "/wait", "/D", spec.cwd, exe, ...argv],
				{
					detached: true,
					stdio: "ignore",
					cwd: spec.cwd,
					env: { ...process.env, [ENV_SPAWNED]: "1" },
				},
			);
			child.on("error", () => {});
			child.unref();
			const pid = child.pid;
			const stop = async () => {
				if (!pid) return;
				try {
					await pi.exec("taskkill", ["/T", "/F", "/PID", String(pid)], { timeout: 3000 });
				} catch {}
			};
			return { ok: true, launch: { where: "console window (cmd start)", stop } };
		}
		if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
			return {
				ok: false,
				message:
					"the console backend opens a terminal window, but this session has no DISPLAY/WAYLAND_DISPLAY to open one on. Run pi inside tmux or Herdr, or from a graphical session.",
			};
		}
		const terminal = findTerminal();
		if (!terminal) {
			return {
				ok: false,
				message: `no terminal emulator found in PATH (tried ${TERMINALS.map((t) => t.bin).join(", ")}); the console backend needs one to give the peer its own window.`,
			};
		}
		const child = spawn(terminal.path, terminal.args({ title: "pi", cwd: spec.cwd, cmd }), {
			detached: true,
			stdio: "ignore",
			cwd: spec.cwd,
			env: process.env,
		});
		child.on("error", () => {});
		child.unref();
		const pid = child.pid;
		// The terminal was detached as its own session leader, so signalling the group takes the window and
		// everything it started.
		const stop = async () => {
			if (!pid) return;
			try {
				process.kill(-pid, "SIGTERM");
			} catch {
				try {
					process.kill(pid, "SIGTERM");
				} catch {}
			}
			await new Promise((r) => setTimeout(r, 800));
			try {
				process.kill(-pid, "SIGKILL");
			} catch {}
		};
		return { ok: true, launch: { where: `console window (${terminal.bin})`, stop } };
	} catch (e: any) {
		return { ok: false, message: `${kind} launch failed: ${String(e?.message ?? e)}` };
	}
}

interface BringUpSpec {
	sid: string;
	cwd: string;
	kind: BackendKind;
	args: string[];
	firstMessage?: string;
	timeoutMs: number;
	signal?: AbortSignal;
}

type BringUpResult =
	| { ok: true; where: string }
	| {
			ok: false;
			code: "launch_failed" | "boot_timeout" | "cancelled" | "probe_failed";
			where?: string;
			message: string;
	  };

// The one place that starts a session and proves it started: launch, then poll the session's endpoint
// until it answers. Whoever starts it also cleans it up when it never comes up.
async function bringUp(pi: ExtensionAPI, spec: BringUpSpec): Promise<BringUpResult> {
	const launched = await launchInBackend(
		pi,
		spec.kind,
		{ sid: spec.sid, cwd: spec.cwd, args: spec.args, firstMessage: spec.firstMessage },
		spec.signal,
	);
	if (!launched.ok) return { ok: false, code: "launch_failed", message: launched.message };
	const { where, stop } = launched.launch;
	const deadline = Date.now() + spec.timeoutMs;
	let failure: BringUpResult | null = null;
	while (Date.now() < deadline) {
		if (spec.signal?.aborted) {
			failure = { ok: false, code: "cancelled", where, message: "cancelled while waiting for the session to come up" };
			break;
		}
		try {
			if (await consoleAlive(spec.sid)) return { ok: true, where };
		} catch (e: any) {
			failure = { ok: false, code: "probe_failed", where, message: String(e?.message ?? e) };
			break;
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	await stop();
	if (failure) return failure;
	return {
		ok: false,
		code: "boot_timeout",
		where,
		message: `the session did not answer on its endpoint within ${spec.timeoutMs}ms`,
	};
}

type EnsureResult =
	| { state: "alive" }
	| { state: "revived"; where: string }
	| { state: "revive_failed"; where?: string; message: string };

// Liveness across every carrier first, then (and only then) a revive — and the revive lands in the
// CALLER's carrier, because a dead session leaves no record of where it used to run.
async function ensureSessionUp(
	pi: ExtensionAPI,
	sid: string,
	cwd: string,
	kind: BackendKind,
	signal?: AbortSignal,
): Promise<EnsureResult> {
	if (await consoleAlive(sid)) return { state: "alive" };
	const brought = await bringUp(pi, { sid, cwd, kind, args: ["--session", sid], timeoutMs: REVIVE_TIMEOUT_MS, signal });
	if (brought.ok) return { state: "revived", where: brought.where };
	return { state: "revive_failed", where: brought.where, message: `${brought.code}: ${brought.message}` };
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

// A failed spawn leaves nothing behind to revive or to find in peer_list: the registry entry, the mailbox,
// and whatever session file the attempt had already persisted. Runs after the container is closed.
function deleteFailedSpawn(sid: string): void {
	deletePeerRecord(sid);
	try {
		fs.rmSync(boxDir(sid), { recursive: true, force: true });
	} catch {}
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
		details: { ok: false, code, message, ...extra },
		isError: true,
	};
}

const boxDir = (sid: string) => path.join(getAgentDir(), "peer", "letters", sid);
const archiveDir = (sid: string) => path.join(boxDir(sid), "archive");
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

// A letter is a frontmatter header (from + headline) plus, optionally, a body. Whether it has a body
// is read from the file itself rather than trusted from a sender-supplied flag, so the poll and the
// notice can never disagree about what the recipient was handed.
function splitLetter(text: string): { header: string; body: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	return { header: match?.[1] ?? "", body: (match ? text.slice(match[0].length) : text).trim() };
}

function formatNotice(file: string, text: string): string {
	const { header, body } = splitLetter(text);
	const pick = (key: string) => new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(header)?.[1]?.trim() || null;
	return [
		`New letter received.`,
		`From: ${pick("from") ?? "unknown sender"}`,
		`Headline: ${pick("headline") ?? "(no headline header)"}`,
		body
			? `Full letter file: "${file}" — read it yourself with the read tool, then move it into the archive: "${path.join(path.dirname(file), "archive")}/" so the mailbox stays clean.`
			: `This letter has no body and the headline is the entire message, so there is nothing else to read. The letter has been moved automatically to "${file}".`,
	].join("\n");
}

// The mailbox plus its archive subdirectory, created together. Archiving is a move inside the
// mailbox, so the inbox scan (which only matches pending-*.md) can never mistake it for a new letter.
function ensureBox(sid: string): void {
	try {
		fs.mkdirSync(archiveDir(sid), { recursive: true });
	} catch {}
}

// A null body writes the header alone: the letter is then complete in the moment its notice is
// injected, which is what lets the poll file it away without the recipient's help.
async function post(sid: string, body: string | null, header: { from: string; headline: string }): Promise<string> {
	ensureBox(sid);
	const dir = boxDir(sid);
	const file = path.join(dir, `${PENDING}${randomBytes(8).toString("hex")}.md`);
	const text = `---\nfrom: ${oneLine(header.from)}\nheadline: ${oneLine(header.headline)}\n---\n${body === null ? "" : `\n${body}\n`}`;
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
				// Only a bodyless letter is filed by the poll: its headline is the whole content, so the
				// notice announcing it has already consumed it. A letter with a body is merely indexed by
				// its notice, so it stays in the mailbox until the model that read it moves it into the
				// archive — that move is the only record of "this letter entered a context", and the poll
				// must not forge it.
				batch.push({
					pendingPath: path.join(dir, name),
					finalPath: path.join(splitLetter(text).body ? dir : archiveDir(sid), name.slice(PENDING.length)),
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

const TMUX_STATUS_SLOTS = String.raw`#{s/^(.+)/ \1/:#{P/i:#{?pane_dead,,#{?@pi_status,[#{s/^·$/ /:@pi_status}],}}}}`;

async function installWindowStatus(pi: ExtensionAPI): Promise<void> {
	const previousSlots = TMUX_STATUS_SLOTS.replace("#{P/i:", "#{P:");
	await Promise.all(["window-status-format", "window-status-current-format"].map(async (option) => {
		const current = await pi.exec("tmux", ["-N", "show-options", "-gwv", option], { timeout: 1500 });
		if (current.code !== 0) return;
		const original = current.stdout.replace(/\r?\n$/, "");
		let format = original.replace(previousSlots, () => TMUX_STATUS_SLOTS);
		if (!original.includes("@pi_status")) {
			const name = /#W|#\{window_name\}/;
			format = name.test(original) ? original.replace(name, (match) => match + TMUX_STATUS_SLOTS) : original + TMUX_STATUS_SLOTS;
		}
		if (format !== original) await pi.exec("tmux", ["-N", "set-option", "-gw", option, format], { timeout: 1500 });
	}));
}

async function migrateTmuxWindowName(pi: ExtensionAPI, pane: string): Promise<void> {
	const result = await pi.exec("tmux", ["-N", "display-message", "-p", "-t", pane,
		"#{window_id}\n#{@zpi-peer-slot}\n#{window_name}"], { timeout: 1500 });
	if (result.code !== 0) return;
	const match = /^(@\d+)\n(?:idle|blocked|working)\n([\s\S]+)\n$/.exec(result.stdout);
	if (!match) return;
	const [, window, name] = match;
	const base = name.replace(/ (?:\[[ ⏸⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\])+$/, "");
	if (!base || base === name) return;
	// rename-window expands formats, even when the name is passed as a single argument.
	const literal = base.replaceAll("#", "##").replace(/;$/, "\\;");
	await pi.exec("tmux", ["-N", "rename-window", "-t", window, "--", literal], { timeout: 1500 });
}

async function claimTmuxStatus(pi: ExtensionAPI, pane: string) {
	const instanceId = randomBytes(16).toString("hex");
	const clear = ["@pi_status", "@pi_instance_id"].map((option) => `set-option -pqu -t ${pane} ${option}`).join(" ; ");
	const cleanup = ["-N", "if-shell", "-F", "-t", pane, `#{==:#{@pi_instance_id},${instanceId}}`, clear];
	// A normal shutdown sends a line after cleanup. EOF alone requests a cleanup attempt after an abrupt exit.
	const watcher = spawn("/bin/sh", ["-c", 'IFS= read -r done || exec tmux "$@"', "zpi-status-cleanup", ...cleanup], {
		detached: true, stdio: ["pipe", "ignore", "ignore"],
	});
	watcher.stdin.on("error", () => {});
	watcher.unref();
	try {
		await new Promise<void>((resolve, reject) => {
			watcher.once("error", reject);
			watcher.once("spawn", resolve);
		});
		const result = await pi.exec("tmux", ["-N", "set-option", "-p", "-t", pane, "@pi_instance_id", instanceId, ";",
			"set-option", "-pqu", "-t", pane, "@zpi-peer-slot"], { timeout: 1500 });
		if (result.code !== 0) throw new Error("tmux status registration failed");
	} catch (error) {
		watcher.stdin.end();
		throw error;
	}
	return {
		pane,
		instanceId,
		release: async () => {
			const result = await pi.exec("tmux", cleanup, { timeout: 1000 }).catch(() => undefined);
			watcher.stdin.end(result?.code === 0 ? "done\n" : undefined);
		},
	};
}

export default function piPeer(pi: ExtensionAPI) {
	let stopLoop: (() => void) | null = null;

	const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
	const ANIM_MS = 200;
	let statusClaim: Awaited<ReturnType<typeof claimTmuxStatus>> | undefined;
	let lastStatus: string | undefined;
	let statusWrites = Promise.resolve();
	let runActive = false;
	let blockedActive = false;
	let animTimer: ReturnType<typeof setInterval> | null = null;

	const publishStatus = (): Promise<void> => {
		const claim = statusClaim;
		if (!claim) return Promise.resolve();
		statusWrites = statusWrites.then(async () => {
			if (statusClaim !== claim) return;
			const { pane, instanceId } = claim;
			const frame = Math.floor(Date.now() / ANIM_MS) % SPINNER.length;
			const icon = blockedActive ? "⏸" : runActive || compactionActive ? SPINNER[frame] : "·";
			if (lastStatus === icon) return;
			const result = await pi.exec("tmux", ["-N", "if-shell", "-F", "-t", pane, `#{==:#{@pi_instance_id},${instanceId}}`,
				`set-option -p -t ${pane} @pi_status '${icon}'`], { timeout: 1000 });
			if (result.code === 0) lastStatus = icon;
		}).catch(() => {});
		return statusWrites;
	};

	const stopAnimation = () => {
		if (animTimer) clearInterval(animTimer);
		animTimer = null;
	};

	const refreshStatus = async (): Promise<void> => {
		if (statusClaim && !blockedActive && (runActive || compactionActive)) {
			if (!animTimer) {
				animTimer = setInterval(() => void publishStatus(), ANIM_MS);
				animTimer.unref?.();
			}
		} else {
			stopAnimation();
		}
		await publishStatus();
	};

	// Pi owns the terminal title: it writes `π - <session name> - <cwd>` over OSC and refreshes it when the
	// session is renamed, which every emulator maps to its window title. Writing our own title here would
	// fight it for the same channel, so this only names the backends that have their own label to carry.
	const showName = async (name: string | null | undefined): Promise<void> => {
		const label = name?.trim() ? `pi - ${name.trim()}` : null;
		if (!label || !spawnedByPeer) return;
		const kind = await resolveBackend(pi);
		try {
			const herdrPane = process.env.HERDR_PANE_ID;
			// A pane label takes arbitrary text; Herdr's agent NAME does not (ASCII slug only), so the
			// left sidebar name stays Herdr's own business.
			if (kind === "herdr" && herdrPane) await herdrExec(pi, ["pane", "rename", herdrPane, label], undefined, 1500);
		} catch {}
	};

	pi.on("session_start", async (_event, ctx) => {
		const sid = ctx.sessionManager.getSessionId();
		const kind = await resolveBackend(pi);
		compactionActive = false;
		// The kernel-level name is this session's whole identity: it needs no cooperation from tmux or Herdr,
		// so a peer in one carrier sees a peer in another. Failure is reported, never hidden — a session with
		// no name looks dead to everyone else.
		if (!(await publishSession(sid)) && ctx.hasUI) {
			ctx.ui.notify(
				"zpi-peer: this session could not claim a process name, so other peers will see it as dead and may start a second copy of it.",
				"warning",
			);
		}
		runActive = false;
		blockedActive = false;
		lastStatus = undefined;
		const pane = process.env.TMUX_PANE;
		if (ctx.mode === "tui" && kind === "tmux" && pane && /^%\d+$/.test(pane)) {
			try {
				await migrateTmuxWindowName(pi, pane).catch(() => {});
				statusClaim = await claimTmuxStatus(pi, pane);
				await installWindowStatus(pi).catch(() => {});
				await refreshStatus();
			} catch {}
		}
		await showName(ctx.sessionManager.getSessionName());
		stopLoop?.();
		stopLoop = startInboxLoop(pi, sid, () => ctx.isIdle());
	});

	// pi rejects every prompt submission while compaction runs, and that rejection is not observable through
	// sendUserMessage — so the inbox tick must not send at all during this window. It is also a working state.
	pi.on("session_before_compact", async () => {
		compactionActive = true;
		await refreshStatus();
	});
	const compactionOver = async () => {
		compactionActive = false;
		await refreshStatus();
	};
	pi.on("session_compact", compactionOver);
	pi.on("session_compact_failed", compactionOver);

	pi.on("before_agent_start", async () => {
		runActive = true;
		await refreshStatus();
	});
	pi.on("agent_settled", async () => {
		runActive = false;
		await refreshStatus();
	});
	pi.on("ui_prompt_start", async () => {
		blockedActive = true;
		await refreshStatus();
	});
	pi.on("ui_prompt_end", async () => {
		blockedActive = false;
		await refreshStatus();
	});

	pi.registerTool({
		name: "peer_spawn",
		label: "Spawn peer",
		description:
			`Spawn an equal pi peer in its own terminal (console/tmux/Herdr, matching where this pi runs) and return its sessionId once it is up. ${SKILL_GATE} Follow up with peer_send_letter.`,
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
			const fail = (code: string, detail: string) => errResult(code, detail);

			const kind = await resolveBackend(pi);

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

			const brief = payload ? `${payload}\n\n---\n\n${params.task}` : params.task;
			const brought = await bringUp(pi, {
				sid,
				cwd: ctx.cwd,
				kind,
				args: piArgs,
				firstMessage: brief,
				timeoutMs: SPAWN_BOOT_TIMEOUT_MS,
				signal,
			});
			if (!brought.ok) {
				deleteFailedSpawn(sid);
				const where = brought.where ? ` — ${brought.where} (closed)` : "";
				return fail(brought.code === "launch_failed" ? "launch_failed" : "boot_failed", `${brought.message}${where}`);
			}
			addContact(ctx.sessionManager.getSessionId(), sid);
			const message = `peer launched: sessionId=${sid} | context=${mode} | backend=${kind} | target=${brought.where} — the peer is up and the task was delivered as its first message. It starts unnamed: it names itself with peer_name, so peer_list shows "—" for it until then. Use peer_send_letter for follow-up letters`;
			return {
				content: [{ type: "text" as const, text: message }],
				details: {
					ok: true,
					sessionId: sid,
					backend: kind,
					target: brought.where,
					contextMode: mode,
					message,
				},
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
				return `${r.name ?? "—"} | contacts: ${r.contactIds.length} | ${r.cwd} | ${time} | ${r.sessionId}`;
			});
			const shown = lines.length;
			const header = `total: ${total} matching session${total === 1 ? "" : "s"} | page ${page}/${totalPages}${shown > 0 ? ` | showing ${start + 1}-${start + shown}` : ""}`;
			const text = shown > 0 ? [header, ...lines].join("\n") : `${header}\n(no matching sessions on this page)`;
			return { content: [{ type: "text", text }], details: { ok: true, total, page, totalPages } };
		},
	});

	pi.on("session_shutdown", async () => {
		stopLoop?.();
		stopLoop = null;
		stopAnimation();
		const claim = statusClaim;
		statusClaim = undefined;
		await statusWrites;
		await claim?.release();
		unpublishConsole();
	});

	pi.registerTool({
		name: "peer_send_letter",
		label: "Send letter",
		description:
			`Deliver a letter to one or more pi sessions' mailboxes (peers and human-started alike). Dead recipients are revived automatically, so one call can block up to ~${REVIVE_TIMEOUT_MS / 1000}s. ${SKILL_GATE}`,
		promptGuidelines: [
			"peer_send_letter: address only the sessions that need the letter — each recipient costs one LLM turn.",
			"peer_send_letter: omit message only when the headline already says everything; a bodyless letter costs the recipient the same turn.",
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
					"The only text the recipient sees before opening the letter: who you are (name/sessionId), what it is about, whether a reply is wanted. With no message body it is the entire letter, so it must carry the whole content itself",
			}),
			message: Type.Optional(
				Type.String({
					description:
						"Letter body; may be long — say where to reply. Omit it (or pass an empty string) for a bodyless letter: the headline is then the whole message, the recipient has nothing to read, and the letter is filed into its archive automatically",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const kind = await resolveBackend(pi);

			const ids = [...new Set(params.to.map((s) => s.trim()).filter((s) => s !== ""))];
			if (ids.length === 0) {
				return errResult("bad_sessionId", "to is empty. Pass at least one exact sessionId (peer_list shows them); nothing was sent.");
			}
			const bad = ids.filter((id) => !UUID_RE.test(id));
			if (bad.length > 0) {
				return errResult(
					"bad_sessionId",
					`${bad.map((b) => `"${b}"`).join(", ")} ${bad.length === 1 ? "is not a sessionId" : "are not sessionIds"}. Pass the exact lowercase 36-character UUID as peer_list prints it; nothing was sent.`,
					{ sessionIds: bad },
				);
			}
			if (ids.length > MAX_RECIPIENTS) {
				return errResult(
					"too_many_recipients",
					`${ids.length} recipients in one call (max ${MAX_RECIPIENTS}); nothing was sent. Each recipient costs one LLM turn, so send to the sessions that actually need this letter, or split a genuinely broad announcement into batches.`,
					{ sessionIds: ids },
				);
			}

			// Whitespace-only counts as no body: what the recipient gets must match what the file holds.
			const body = params.message !== undefined && params.message.trim() !== "" ? params.message : null;

			const records = await scanAllSessions(pi);
			const unknown = ids.filter((id) => !findSessionById(records, id));
			if (unknown.length > 0) {
				return errResult(
					"unknown_session",
					`no session with id ${unknown.join(", ")} exists on disk; nothing was sent. Pass the exact sessionIds of existing sessions (peer_list shows them).`,
					{ sessionIds: unknown },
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
				letterFile?: string;
				state: DeliveryState | "queued";
				reviveMessage?: string;
			}> = [];

			// Decide liveness for every recipient before anything is written: an unreadable answer aborts the
			// whole call instead of guessing, so a letter is never sent under a wrong assumption.
			const liveness = new Map<string, boolean>();
			for (const id of ids) {
				try {
					liveness.set(id, await consoleAlive(id));
				} catch (e: any) {
					return errResult(
						"probe_failed",
						`could not decide whether ${id} is alive (${String(e?.message ?? e)}); nothing was sent and nothing was revived.`,
						{ sessionIds: ids },
					);
				}
			}

			// Letters exist before any revive: a revived session must find its notice already on disk.
			for (const id of ids) {
				const target = findSessionById(records, id)!;
				const letterFile = await post(id, body, { from, headline: params.headline });
				addContact(self, id);
				deliveries.push({
					sessionId: id,
					label: target.name ?? id,
					cwd: target.cwd || ctx.cwd,
					// A bodyless letter is filed by the recipient's poll and holds nothing to look at, so
					// the sender is not given a path that means nothing to it.
					...(body === null ? {} : { letterFile }),
					state: liveness.get(id) ? "alive" : "queued",
				});
			}

			await Promise.all(
				deliveries
					.filter((d) => d.state !== "alive")
					.map(async (d) => {
						let ensured: EnsureResult;
						try {
							ensured = await ensureSessionUp(pi, d.sessionId, d.cwd, kind, signal);
						} catch (e: any) {
							ensured = { state: "revive_failed", message: `probe_failed: ${String(e?.message ?? e)}` };
						}
						if (ensured.state === "revived") {
							d.state = "revived";
							d.reviveMessage = `session revived via pi --session in a ${ensured.where}: sessionId=${d.sessionId}`;
						} else if (ensured.state === "revive_failed") {
							d.state = "revive_failed";
							d.reviveMessage = ensured.message;
						} else {
							d.state = "alive";
						}
					}),
			);

			// The model gets one line per recipient and nothing else. Whether a recipient was already running,
			// or had to be started first, and which carrier it lives in, are implementation details: exposing
			// them invites the caller to reason about a lifecycle it does not control.
			const who = (d: (typeof deliveries)[number]) => (d.label === d.sessionId ? d.sessionId : `${d.label} (${d.sessionId})`);
			const line = (d: (typeof deliveries)[number]): string =>
				`sent → ${who(d)}${d.letterFile ? ` — letter file: ${d.letterFile}` : " — headline-only, no letter file"}`;
			const failed = (d: (typeof deliveries)[number]): string =>
				`${who(d)} — the letter was delivered, but the peer could not be started: ${d.reviveMessage}`;
			const summary = deliveries.map((d) => ({
				label: d.label,
				sessionId: d.sessionId,
				...(d.letterFile ? { letterFile: d.letterFile } : {}),
				...(d.reviveMessage ? { reviveMessage: d.reviveMessage } : {}),
			}));
			const text = deliveries.map((d) => (d.state === "revive_failed" ? failed(d) : line(d))).join("\n");
			const started = deliveries.some((d) => d.state === "revive_failed");
			return {
				content: [{ type: "text" as const, text }],
				details: { ok: !started, recipients: summary },
				...(started ? { isError: true } : {}),
			};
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
				return { content: [{ type: "text" as const, text }], details: { ok: true, name, sessionId: sid, file } };
			}
			const name = params.name.trim();
			if (!name) {
				return errResult(
					"bad_name",
					"a name cannot be empty or whitespace-only — pass a non-empty name, or omit it to read the current name.",
				);
			}
			pi.setSessionName(name);
			await showName(name);
			const message = `session renamed: ${name} — effective immediately for this process and on disk; peer_list and every file reader see it from now on`;
			return {
				content: [{ type: "text" as const, text: message }],
				details: { ok: true, name, sessionId: sid, message },
			};
		},
	});
}
