/**
 * oppi-daily.ts: Practical daily-driver adaptation of Hugging Face's Oppi plugin for Pi.
 *
 * Keeps Oppi's 4 proven tool-layer upgrades (from 150,000+ Harness Leaderboard trajectories):
 *   1. bash   Default 300s timeout; 1/3 head + 2/3 tail truncation with full-log path + grep/sed
 *             hints; carriage-return progress bar collapse; file-backed stdio (no SIGPIPE).
 *   2. edit   Returns line-numbered diff instead of bare "Successfully replaced", cutting re-reads.
 *   3. read   Prefixes image results with their file path so parallel image reads stay clear.
 *   4. all    Accepts common cross-harness parameter aliases (file_path, cmd, old_string, ...)
 *             and gives explicit parameter lists when required args are missing.
 *
 * Fixes 3 real-world issues found when testing upstream huggingface/oppi on macOS + Pi 1.10.0:
 *   - Fix 1 (Skills & MCP intact): Never overwrites systemPrompt; appends concise tool hints to
 *     `systemPromptOptions.promptGuidelines` so Skills, AGENTS.md, MCP tools, and interactive
 *     persona stay 100% intact.
 *   - Fix 2 (Live streaming output): Tails the output file every 250ms into `onUpdate` so long
 *     builds/tests stream live in Pi's interactive TUI instead of freezing the terminal.
 *   - Fix 3 (macOS timeout safety): Returns early in `stopForeground` once SIGINT cleanly stops
 *     the foreground shell, preventing macOS (which lacks Linux `/proc`) from SIGKILLing
 *     surviving background servers started with `nohup ... &` or `cmd &`.
 *
 * Windows adaptation (native Windows + Git Bash + Pi 1.10.0):
 *   - Resolves Git Bash like Pi does (settings.shellPath -> %ProgramFiles%\Git\bin\bash.exe -> PATH).
 *   - Temp/output dir defaults to os.tmpdir()/oppi-output instead of /tmp (avoids C:\tmp).
 *   - Full-log hints use forward-slash quoted paths so grep/sed work in Git Bash.
 *   - Timeout/abort uses `taskkill /PID <pid> /T /F` because Windows has no process-group signals;
 *     this stops the whole command tree, so start background servers in a separate command.
 *
 * Usage:
 *   pi -e ./oppi-daily.ts               # single session test
 *   cp oppi-daily.ts .pi/extensions/    # project-local auto-load
 *   cp oppi-daily.ts ~/.pi/agent/extensions/oppi-daily.ts   # global auto-load
 */
import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const IS_WINDOWS = process.platform === "win32";

const num = (name: string, fallback: number) => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};

const DEFAULT_TIMEOUT_S = num("OPPI_BASH_TIMEOUT", 300);
const MAX_TIMEOUT_S = 24 * 3600;
const MAX_OUTPUT_CHARS = num("OPPI_MAX_OUTPUT_CHARS", 12_000);
const OUTPUT_DIR = process.env.OPPI_OUTPUT_DIR || (IS_WINDOWS ? join(tmpdir(), "oppi-output") : "/tmp/oppi-output");
const KILL_GRACE_MS = 2_000;
const EDIT_SNIPPET_CHARS = 3_000;
const STREAM_POLL_MS = 250;
const STREAM_PREVIEW_CHARS = 4_000;

// ---------------------------------------------------------------------------------------------
// Shell resolution (Windows: match Pi's own Git Bash discovery order)
// ---------------------------------------------------------------------------------------------

function resolveBash(): string {
	if (process.env.OPPI_BASH_PATH && existsSync(process.env.OPPI_BASH_PATH)) return process.env.OPPI_BASH_PATH;
	if (!IS_WINDOWS) return "bash";
	try {
		const settings = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "settings.json"), "utf8"));
		if (typeof settings.shellPath === "string" && existsSync(settings.shellPath)) return settings.shellPath;
	} catch {}
	for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
		if (!base) continue;
		const candidate = join(base, "Git", "bin", "bash.exe");
		if (existsSync(candidate)) return candidate;
	}
	return "bash.exe";
}

const BASH_PATH = resolveBash();

// ---------------------------------------------------------------------------------------------
// Argument aliases & explicit missing-argument errors
// ---------------------------------------------------------------------------------------------

function alias(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

function requireArgs(
	tool: string,
	args: unknown,
	params: Record<string, string>,
	required: string[],
): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = {
	file_path: "path",
	filePath: "path",
	filename: "path",
	file: "path",
	absolute_path: "path",
};

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text: string) =>
	text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

export function truncateMiddle(
	text: string,
	limit: number,
	fullPath?: string,
): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget;
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) {
		tailStart = text.length - tailBudget;
	} else {
		tailStart += 1;
	}
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = countLines(text);
	const lastOmitted =
		totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = tailStart - headEnd;
	// Windows: forward-slash + single-quoted path so Git Bash grep/sed can open it verbatim.
	const wherePath = fullPath ? fullPath.replace(/\\/g, "/") : undefined;
	const where = wherePath
		? ` Full output (${totalLines} lines): ${wherePath}. Search it with grep -n PATTERN '${wherePath}', or print a range with sed -n 'START,ENDp' '${wherePath}'.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

// ---------------------------------------------------------------------------------------------
// Process management (Linux + macOS safe background survival + live streaming tail)
// ---------------------------------------------------------------------------------------------

const SIGINT_BIT = 1n << 1n;

function groupMembers(pgid: number): number[] {
	if (existsSync("/proc/self/stat")) {
		const pids: number[] = [];
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				if (Number(fields[2]) === pgid) pids.push(Number(entry));
			} catch {}
		}
		return pids;
	}
	const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
	return (ps.stdout || "")
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, group]) => group === pgid && pid > 0)
		.map(([pid]) => pid);
}

function isBackgroundJobLinux(pid: number): boolean {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
		return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
	} catch {
		return false;
	}
}

const signal = (pid: number, sig: NodeJS.Signals) => {
	try {
		process.kill(pid, sig);
	} catch {}
};

// Windows has no process-group signals: terminate the shell's whole process tree.
function killTree(pid: number): void {
	if (IS_WINDOWS) {
		try {
			spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
		} catch {}
		return;
	}
	signal(-pid, "SIGKILL");
}

async function stopForeground(pgid: number, exited: () => boolean): Promise<void> {
	if (IS_WINDOWS) {
		killTree(pgid);
		const deadline = Date.now() + KILL_GRACE_MS;
		while (!exited() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
		if (!exited()) killTree(pgid);
		return;
	}
	// Non-interactive background jobs (`cmd &`, `nohup`) ignore SIGINT, while foreground commands stop.
	signal(-pgid, "SIGINT");
	const deadline = Date.now() + KILL_GRACE_MS;
	while (!exited() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	// Fix 3: Once SIGINT stopped the foreground command and the shell exited, return immediately
	// so surviving background servers on macOS (which lacks /proc) are never SIGKILLed.
	if (exited()) return;
	if (existsSync("/proc/self/stat")) {
		for (const pid of groupMembers(pgid)) if (!isBackgroundJobLinux(pid)) signal(pid, "SIGKILL");
	}
	signal(pgid, "SIGKILL");
}

function readSnapshot(filePath: string, maxTailBytes?: number): string {
	try {
		const size = statSync(filePath).size;
		if (size === 0) return "";
		const start = maxTailBytes && size > maxTailBytes ? size - maxTailBytes : 0;
		const len = size - start;
		const buffer = Buffer.alloc(len);
		const readFd = openSync(filePath, "r");
		try {
			let offset = 0;
			while (offset < len) {
				const n = readSync(readFd, buffer, offset, len - offset, start + offset);
				if (n <= 0) break;
				offset += n;
			}
		} finally {
			closeSync(readFd);
		}
		return buffer.toString("utf8");
	} catch {
		return "";
	}
}

let runCounter = 0;

interface ShellRun {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	seconds: number;
	output: string;
	outputFile: string;
}

async function runShell(
	command: string,
	cwd: string,
	timeoutS: number,
	abort?: AbortSignal,
	onStream?: (preview: string) => void,
): Promise<ShellRun> {
	mkdirSync(OUTPUT_DIR, { recursive: true });
	const outputFile = join(OUTPUT_DIR, `run-${process.pid}-${++runCounter}.log`);
	const fd = openSync(outputFile, "w");
	const started = Date.now();
	const child = spawn(BASH_PATH, ["-c", command], {
		cwd,
		detached: !IS_WINDOWS,
		windowsHide: true,
		stdio: ["ignore", fd, fd],
		env: process.env,
	});
	closeSync(fd);
	let exited = false;
	let timedOut = false;
	let aborted = false;
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			resolve({ code, sig });
		});
	});
	const pgid = child.pid as number;
	const timer = setTimeout(() => {
		timedOut = true;
		void stopForeground(pgid, () => exited);
	}, timeoutS * 1000);
	const onAbort = () => {
		aborted = true;
		killTree(pgid);
	};
	abort?.addEventListener("abort", onAbort, { once: true });

	// Fix 2: Poll file-backed output to feed live progress into Pi's TUI without risking SIGPIPE.
	let lastSize = -1;
	const streamer = onStream
		? setInterval(() => {
				if (exited) return;
				try {
					const size = statSync(outputFile).size;
					if (size === lastSize || size === 0) return;
					lastSize = size;
					const raw = readSnapshot(outputFile, STREAM_PREVIEW_CHARS * 2);
					const clean = collapseCarriageReturns(raw).slice(-STREAM_PREVIEW_CHARS);
					if (clean) onStream(clean);
				} catch {}
			}, STREAM_POLL_MS)
		: undefined;

	try {
		const { code, sig } = await done;
		const output = readSnapshot(outputFile);
		return {
			exitCode: code,
			signal: sig,
			timedOut,
			aborted,
			seconds: (Date.now() - started) / 1000,
			output,
			outputFile,
		};
	} finally {
		clearTimeout(timer);
		if (streamer) clearInterval(streamer);
		abort?.removeEventListener("abort", onAbort);
	}
}

function formatSeconds(s: number): string {
	return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to run" }),
	timeout: Type.Optional(
		Type.Number({ description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S})` }),
	),
});

function bashTool() {
	const backgroundNote = IS_WINDOWS
		? "a timeout stops the whole process tree of that command (start background servers in a separate command)"
		: "background jobs (nohup cmd > log 2>&1 &) keep running";
	return {
		name: "bash",
		label: "bash",
		description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${DEFAULT_TIMEOUT_S}s unless timeout is set; ${backgroundNote}. Output over ${MAX_OUTPUT_CHARS} chars keeps 1/3 start and 2/3 end, and the full output is saved to a file.`,
		promptSnippet: "Run bash commands (default 300s timeout, head+tail log truncation)",
		parameters: bashSchema,
		prepareArguments: (args: unknown) => {
			const out = alias(args, {
				cmd: "command",
				script: "command",
				timeout_seconds: "timeout",
				timeoutSeconds: "timeout",
				timeout_sec: "timeout",
			}) as Record<string, unknown>;
			if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) {
				out.timeout = Number(out.timeout);
			}
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(
			_id: string,
			params: { command: string; timeout?: number },
			abort: AbortSignal | undefined,
			onUpdate: ((partial: { content: { type: "text"; text: string }[]; details: Record<string, unknown> }) => void) | undefined,
			ctx: { cwd?: string } | undefined,
		) {
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(
					`Invalid timeout ${requested}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`,
				);
			}
			const timeoutS = Math.min(requested ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
			const cwd = ctx?.cwd || process.cwd();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);

			const run = await runShell(
				params.command,
				cwd,
				timeoutS,
				abort,
				onUpdate
					? (preview) => onUpdate({ content: [{ type: "text", text: preview }], details: { streaming: true } })
					: undefined,
			);

			let fullPath: string | undefined;
			let output = collapseCarriageReturns(run.output);
			if (output.length > MAX_OUTPUT_CHARS) {
				fullPath = run.outputFile.replace(/\.log$/, ".full.log");
				copyFileSync(run.outputFile, fullPath);
			}
			try {
				unlinkSync(run.outputFile);
			} catch {}
			output = truncateMiddle(output, MAX_OUTPUT_CHARS, fullPath).text;

			const notes: string[] = [];
			if (run.aborted) notes.push("[command aborted]");
			else if (run.timedOut) {
				notes.push(
					IS_WINDOWS
						? `[timed out after ${formatSeconds(timeoutS)}: command tree stopped. Pass a larger timeout or start long-running servers in a separate command.]`
						: `[timed out after ${formatSeconds(timeoutS)}: foreground stopped; background jobs keep running. Pass a larger timeout or run in background (nohup CMD > /tmp/NAME.log 2>&1 &).]`,
				);
			} else if (run.exitCode !== 0) {
				notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
			}
			if (!run.timedOut && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);

			const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			return {
				content: [{ type: "text" as const, text }],
				details: {
					exitCode: run.exitCode,
					timedOut: run.timedOut,
					seconds: run.seconds,
					fullOutputPath: fullPath,
				},
				isError: run.aborted || run.timedOut || run.exitCode !== 0,
			};
		},
	};
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		prepareArguments: (args: unknown) =>
			requireArgs(
				"read",
				alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }),
				{ path: "string", offset: "first line, 1-based", limit: "number of lines" },
				["path"],
			),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result = await base.execute(id, params, abort, onUpdate, ctx);
			const content = result.content.map((block: any) =>
				block.type === "text" && block.text.startsWith("Read image file [")
					? { ...block, text: block.text.replace(/^Read image file \[/, `Image ${params.path} [`) }
					: block,
			);
			return { ...result, content };
		},
	};
}

const editSchema = Type.Object({
	path: Type.String(),
	edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
});

function editTool(cwd: string) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		parameters: editSchema,
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file; edits must not overlap. Put all changes to one file in a single call. Returns the changed lines with line numbers.",
		prepareArguments: (args: unknown) => {
			let out = alias(args, PATH_ALIASES) as Record<string, any>;
			out = alias(out, {
				old_string: "oldText",
				new_string: "newText",
				old_str: "oldText",
				new_str: "newText",
				old: "oldText",
				new: "newText",
			}) as Record<string, any>;
			if (Array.isArray(out?.edits)) {
				out.edits = out.edits.map((e: unknown) =>
					alias(e, {
						old_string: "oldText",
						new_string: "newText",
						old_str: "oldText",
						new_str: "newText",
						old: "oldText",
						new: "newText",
					}),
				);
			}
			const prepared = base.prepareArguments ? base.prepareArguments(out) : out;
			return requireArgs(
				"edit",
				prepared,
				{ path: "string", edits: "list of {oldText, newText}" },
				["path", "edits"],
			);
		},
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const diff: string = result.details?.diff ?? "";
			let snippet =
				diff.length > EDIT_SNIPPET_CHARS
					? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]`
					: diff;
			snippet = snippet ? `\n${snippet}` : "";
			const n = params.edits?.length ?? 1;
			return {
				...result,
				content: [
					{
						type: "text",
						text: `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet}`,
					},
				],
			};
		},
	};
}

function writeTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		prepareArguments: (args: unknown) =>
			requireArgs(
				"write",
				alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }),
				{ path: "string", content: "string" },
				["path", "content"],
			),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const content: string = params.content ?? "";
			const lines = countLines(content);
			return {
				...result,
				content: [
					{
						type: "text",
						text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).`,
					},
				],
			};
		},
	};
}

const DAILY_GUIDELINES = [
	`bash commands stop after ${DEFAULT_TIMEOUT_S}s unless a larger timeout (seconds) is passed; long output keeps 1/3 head + 2/3 tail and saves the full log to disk.`,
	"edit already returns the line-numbered diff after replacing text; combine multiple edits to the same file in one call and avoid unnecessary re-reads.",
	"Prefer the task's and files' own facts (dates, versions, paths, data) over assumptions.",
];

export default function oppiDaily(pi: ExtensionAPI) {
	const cwd = process.cwd();
	pi.registerTool(bashTool() as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);

	// Fix 1: Append concise guidelines into systemPromptOptions without wiping Skills, MCP, or AGENTS.md.
	pi.on("before_agent_start", (event: any) => {
		const opts = event.systemPromptOptions;
		if (opts && Array.isArray(opts.promptGuidelines)) {
			for (const tip of DAILY_GUIDELINES) {
				if (!opts.promptGuidelines.includes(tip)) opts.promptGuidelines.push(tip);
			}
		}
	});
}
