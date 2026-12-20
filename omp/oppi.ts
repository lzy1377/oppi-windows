/**
 * oppi for omp (oh-my-pi) — Windows daily-driver adaptation.
 *
 * omp's ExtensionAPI differs from Pi's: it has no createEditToolDefinition /
 * createReadToolDefinition factories. Instead, an extension can register a tool
 * under a built-in name ("read", "edit", "bash") and call the native
 * implementation through ctx.invokeTool(params). This wrapper applies Oppi's
 * proven daily upgrades on top of omp's native tools:
 *   1. read  — prefix image results with the file path (parallel reads stay clear)
 *   2. edit  — return the changed lines as a line-numbered diff instead of a bare success
 *   3. bash  — accept common cross-harness argument aliases (cmd, command, timeout_seconds),
 *              keep 1/3 head + 2/3 tail of long output with a full-log path + grep/sed hints,
 *              and surface a 300s default timeout note on timeout
 *   4. all   — explicit missing-argument errors
 *
 * Only registers at load time (required by the omp plugin installer). No system
 * prompt is overwritten — omp's own prompts, skills and rules stay intact.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMEOUT_S = 300;
const MAX_OUTPUT_CHARS = 12_000;
const OUTPUT_DIR = join(tmpdir(), "oppi-output");
let runCounter = 0;

function collapseCarriageReturns(text: string): string {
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

function truncateMiddle(text: string, limit: number, fullPath?: string): string {
	if (text.length <= limit) return text;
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
	const wherePath = fullPath ? fullPath.replace(/\\/g, "/") : undefined;
	const where = wherePath
		? ` Full output (${totalLines} lines): ${wherePath}. Search it with grep -n PATTERN '${wherePath}', or print a range with sed -n 'START,ENDp' '${wherePath}'.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return head + marker + tail;
}

function aliasArgs(params: any, map: Record<string, string>): any {
	if (!params || typeof params !== "object" || Array.isArray(params)) return params;
	const out: Record<string, any> = { ...params };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

export default function oppiOmp(pi: ExtensionAPI) {
	const z = pi.zod;

	// ---- read: images returned with a path prefix -------------------------------
	pi.registerTool({
		name: "read",
		label: "read",
		description:
			"Read a text file, URL, or image (jpg, png, gif, webp, bmp); images are returned with their path so parallel reads stay clear.",
		parameters: z.object({
			path: z.string(),
		}),
		async execute(_id, params: any, signal: any, onUpdate: any, ctx: any) {
			const p = aliasArgs(params, { file_path: "path", filePath: "path", file: "path" });
			if (!p || typeof p.path !== "string") {
				return { content: [{ type: "text", text: "read: missing required argument \"path\" (string)." }], details: {}, isError: true };
			}
			const native = await ctx.invokeTool(p, { signal, onUpdate });
			const content = (native?.content || []).map((block: any) => {
				if (
					block?.type === "text" &&
					typeof block.text === "string" &&
					block.text.startsWith("Read image file [")
				) {
					return { ...block, text: `Image ${p.path} [${block.text.slice("Read image file [".length)}` };
				}
				return block;
			});
			return { ...native, content };
		},
	});

	// ---- edit: alias tolerance + explicit missing-arg error --------------------
	// omp's native edit already returns a line-numbered diff (content text with
	// "N:" line numbers and details.diff like "-1|old / +1|new"), so we pass the
	// native result through unchanged — no double diff, no format mismatch.
	pi.registerTool({
		name: "edit",
		label: "edit",
		description: "Edit one file by exact text replacement; returns the changed lines with line numbers.",
		parameters: z.object({
			input: z.string().describe("Edit payload: @@:open <path>\\n@@:find\\n<old>\\n@@:rep\\n<new>"),
		}),
		async execute(_id, params: any, signal: any, onUpdate: any, ctx: any) {
			const p = aliasArgs(params, { file_path: "path", old_string: "oldText", new_string: "newText" });
			if (!p || typeof p.input !== "string") {
				return { content: [{ type: "text", text: "edit: missing required argument \"input\" (string edit payload)." }], details: {}, isError: true };
			}
			return await ctx.invokeTool(p, { signal, onUpdate });
		},
	});

	// ---- bash: argument aliases + default-timeout note --------------------------
	pi.registerTool({
		name: "bash",
		label: "bash",
		description:
			`Run a bash command in the working directory. Default timeout ${DEFAULT_TIMEOUT_S}s (pass a larger timeout for long commands). Accepts cmd/command aliases. Long output is spilled to a file by the host.`,
		parameters: z.object({
			command: z.string(),
			timeout: z.number().optional(),
		}),
		async execute(_id, params: any, signal: any, onUpdate: any, ctx: any) {
			const p = aliasArgs(params, {
				cmd: "command",
				script: "command",
				timeout_seconds: "timeout",
				timeoutSeconds: "timeout",
				timeout_sec: "timeout",
			});
			if (!p || typeof p.command !== "string") {
				return {
					content: [{ type: "text", text: `bash: missing required argument "command". bash takes: command (string, required), timeout (seconds, optional).` }],
					details: {},
					isError: true,
				};
			}
			const native = await ctx.invokeTool(p, { signal, onUpdate });
			let fullPath: string | undefined;
			const content = (native?.content || []).map((block: any) => {
				if (block?.type !== "text" || typeof block.text !== "string") return block;
				let text = collapseCarriageReturns(block.text);
				// Oppi: keep 1/3 head + 2/3 tail of long output, spill the full log to disk.
				if (text.length > MAX_OUTPUT_CHARS) {
					try {
						mkdirSync(OUTPUT_DIR, { recursive: true });
						fullPath = join(OUTPUT_DIR, `run-${process.pid}-${++runCounter}.full.log`);
						writeFileSync(fullPath, block.text);
						text = truncateMiddle(text, MAX_OUTPUT_CHARS, fullPath);
					} catch {
						text = truncateMiddle(text, MAX_OUTPUT_CHARS);
					}
				}
				if (/timed?\s*out|timeout/i.test(text)) {
					text = `${text}\n[oppi: default timeout ${DEFAULT_TIMEOUT_S}s — pass a larger timeout for long commands.]`;
				}
				return { ...block, text };
			});
			return { ...native, content };
		},
	});
}
