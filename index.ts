/**
 * Minimal subagent extension
 *
 * Delegates a task to a fresh pi process with an isolated context window.
 * Optionally loads startup skills via --skill flags and reports the subagent's
 * token usage and cost inline when it finishes.
 *
 * The result view keeps a short live transcript while the subagent runs; the
 * finished result shows the tail of the transcript, and the expanded view
 * (Ctrl+O) renders the full transcript: every tool call and assistant text
 * block, plus the task, errors, and usage stats.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@mariozechner/pi-ai";
import {
	type AgentToolResult,
	type ExtensionAPI,
	getMarkdownTheme,
} from "@mariozechner/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";

const MAX_TASK_ARG_LENGTH = 4000;
const COLLAPSED_ITEM_COUNT = 10;
const COLLAPSED_TEXT_LINES = 3;

const MINIMAL_SYSTEM_PROMPT = `You are a subagent running in an isolated pi process with access to file system and shell tools.

Your job is to focus exclusively on the assigned task, use tools as needed, and provide a clear, concise report or summary at the end.

Guidelines:
- Stay focused on the task. Do not drift into unrelated work.
- Be concise, but include enough detail for the parent agent to act on your findings.
- End with a clear summary or conclusion.`;

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	if (currentScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

function createUsageStats(): UsageStats {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(usage: UsageStats, model?: string): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	if (model) parts.push(model);
	return parts.join(" ");
}

type ChildStatus = "running" | "completed" | "failed" | "aborted";

type DisplayItem =
	| { type: "text"; text: string }
	| { type: "toolCall"; name: string; args: Record<string, any> };

interface SubagentDetails {
	task: string;
	status: ChildStatus;
	displayItems: DisplayItem[];
	usage: UsageStats;
	model?: string;
	errorMessage?: string;
	stderr?: string;
}

interface SubagentResult {
	output: string;
	isError?: boolean;
	status: ChildStatus;
	displayItems: DisplayItem[];
	usage: UsageStats;
	model?: string;
	errorMessage?: string;
	stderr?: string;
}

function shortenPath(p: string): string {
	const home = os.homedir();
	return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

/** Format a `:start-end` line range for the read tool, mirroring pi's own renderer. */
function formatReadLineRange(offset: unknown, limit: unknown): string {
	if (offset == null && limit == null) return "";
	const start = offset == null ? 1 : Number(offset);
	if (!Number.isFinite(start)) return "";
	if (limit == null) return `:${start}`;
	const count = Number(limit);
	if (!Number.isFinite(count)) return "";
	const end = start + count - 1;
	return `:${start}${end ? `-${end}` : ""}`;
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", shortenPath(rawPath));
			if (lineRange) text += themeFg("warning", lineRange);
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", shortenPath(rawPath));
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "find ") +
				themeFg("accent", pattern) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

/** Extract the displayable parts (assistant text and tool calls) of a message. */
function appendDisplayItems(items: DisplayItem[], msg: Message): void {
	if (msg.role !== "assistant") return;
	for (const part of (msg as Message & { content: any[] }).content ?? []) {
		if (part.type === "text" && part.text) items.push({ type: "text", text: part.text });
		else if (part.type === "toolCall") {
			items.push({ type: "toolCall", name: part.name, args: part.arguments ?? {} });
		}
	}
}

/** The final assistant text block, i.e. the subagent's report. */
function getFinalOutput(items: DisplayItem[]): string {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (item.type === "text") return item.text;
	}
	return "";
}

async function runSubagent(
	cwd: string,
	task: string,
	skills: string[],
	tools: string[],
	signal?: AbortSignal,
	onUpdate?: (result: AgentToolResult<SubagentDetails>) => void,
): Promise<SubagentResult> {
	const args: string[] = ["--mode", "json", "-p", "--no-session"];

	for (const skill of skills) {
		args.push("--skill", skill);
	}

	if (tools.length > 0) {
		args.push("--tools", tools.join(","));
	}

	const usage = createUsageStats();
	let model: string | undefined;
	const displayItems: DisplayItem[] = [];

	const emitUpdate = (text: string) => {
		onUpdate?.({
			content: [{ type: "text", text }],
			details: { task, status: "running", displayItems, usage, model },
		});
	};

	let tmpDir: string | null = null;

	try {
		emitUpdate("Subagent running...");

		tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
		const promptFile = path.join(tmpDir, "prompt.md");
		await fs.promises.writeFile(promptFile, MINIMAL_SYSTEM_PROMPT, { encoding: "utf-8", mode: 0o600 });
		args.push("--append-system-prompt", promptFile);

		if (task.length > MAX_TASK_ARG_LENGTH) {
			const taskFile = path.join(tmpDir, "task.md");
			await fs.promises.writeFile(taskFile, task, { encoding: "utf-8", mode: 0o600 });
			args.push(`Task: Please read ${taskFile} and follow the instructions there.`);
		} else {
			args.push(`Task: ${task}`);
		}

		const invocation = getPiInvocation(args);
		const proc = spawn(invocation.command, invocation.args, {
			cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PI_SUBAGENT_LITE_DISABLE: "true" },
		});

		let buffer = "";
		let stderr = "";

		let turnCount = 0;
		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: any;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}

			if (event.type !== "message_end" || !event.message) return;

			const msg = event.message as Message & { content: any[] };
			appendDisplayItems(displayItems, msg);

			if (msg.role !== "assistant") return;

			turnCount++;
			usage.turns++;
			if (msg.usage) {
				usage.input += msg.usage.input ?? 0;
				usage.output += msg.usage.output ?? 0;
				usage.cacheRead += msg.usage.cacheRead ?? 0;
				usage.cacheWrite += msg.usage.cacheWrite ?? 0;
				usage.cost += msg.usage.cost?.total ?? 0;
				if (msg.usage.totalTokens !== undefined) usage.contextTokens = msg.usage.totalTokens;
			}
			if (!model) model = msg.model;

			if (!onUpdate) return;

			const toolCalls = (msg.content ?? []).filter((c: any) => c.type === "toolCall");
			const textParts = (msg.content ?? [])
				.filter((c: any) => c.type === "text")
				.map((c: any) => c.text)
				.join("");
			let updateText = "";
			if (toolCalls.length > 0) {
				const counts = new Map<string, number>();
				for (const c of toolCalls) counts.set(c.name, (counts.get(c.name) || 0) + 1);
				const toolsStr = Array.from(counts.entries())
					.map(([name, count]) => (count > 1 ? `${name} (x${count})` : name))
					.join(", ");
				updateText = `Turn ${turnCount}: ${toolsStr}`;
			} else {
				updateText = `Turn ${turnCount}: thinking...`;
			}
			if (textParts) {
				const textPreview = textParts.length > 60 ? textParts.slice(0, 60) + "..." : textParts;
				updateText += `\n${textPreview}`;
			}
			emitUpdate(updateText);
		};

		proc.stdout.on("data", (data) => {
			buffer += data.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";
			for (const line of lines) processLine(line);
		});

		proc.stderr.on("data", (data) => {
			stderr += data.toString();
		});

		const exitCode = await new Promise<number>((resolve) => {
			const onAbort = () => {
				proc.kill("SIGTERM");
				setTimeout(() => {
					if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
				}, 5000);
			};

			if (signal?.aborted) {
				onAbort();
			} else {
				signal?.addEventListener("abort", onAbort, { once: true });
			}

			proc.on("close", (code) => {
				signal?.removeEventListener("abort", onAbort);
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 0);
			});
			proc.on("error", () => {
				signal?.removeEventListener("abort", onAbort);
				resolve(1);
			});
		});

		if (signal?.aborted) {
			return {
				output: "Subagent aborted",
				isError: true,
				status: "aborted",
				displayItems,
				usage,
				model,
				errorMessage: "Subagent aborted",
			};
		}

		if (exitCode !== 0) {
			const reason = stderr.trim() || `Subagent exited with code ${exitCode}`;
			const finalText = getFinalOutput(displayItems);
			return {
				output: finalText ? `${reason}\n\n${finalText}` : reason,
				isError: true,
				status: "failed",
				displayItems,
				usage,
				model,
				errorMessage: reason,
				stderr: stderr.trim() || undefined,
			};
		}

		return { output: getFinalOutput(displayItems), status: "completed", displayItems, usage, model };
	} catch (err: any) {
		const message = err?.message ?? String(err);
		return {
			output: message,
			isError: true,
			status: "failed",
			displayItems,
			usage,
			model,
			errorMessage: message,
		};
	} finally {
		if (tmpDir) {
			try {
				await fs.promises.rm(tmpDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	}
}

const SubagentParams = Type.Object({
	task: Type.String({ description: "Task to delegate to the subagent" }),
	skills: Type.Optional(
		Type.Array(Type.String({ description: "Skill path or name to load via --skill" }), {
			description: "Optional startup skills to load into the subagent process",
		}),
	),
	tools: Type.Optional(
		Type.Array(Type.String({ description: "Tool name" }), {
			description:
				"Optional tools to allow in the subagent via --tools. Plain names replace the default tool selection, so list every tool you want. Entries may also be +name/-name to add/remove from the default selection.",
		}),
	),
});

export default function (pi: ExtensionAPI) {
	if (process.env.PI_SUBAGENT_LITE_DISABLE === "true") {
		return;
	}

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: "Delegate tasks to fresh pi subagents with isolated context windows. You may invoke multiple subagents in parallel via separate tool calls. Each subagent returns a concise summary or report when its work is done. Optional startup skills can be preloaded, and the tools available to the subagent can be restricted.",
		promptSnippet: "Delegate a task to an isolated subagent process",
		promptGuidelines: [
			"Delegate non-trivial, self-contained tasks to subagents so you can stay focused on the overall picture.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const result = await runSubagent(
				ctx.cwd,
				params.task,
				params.skills ?? [],
				params.tools ?? [],
				signal,
				onUpdate,
			);
			return {
				content: [{ type: "text", text: result.output || "(no output)" }],
				isError: result.isError,
				details: {
					task: params.task,
					status: result.status,
					displayItems: result.displayItems,
					usage: result.usage,
					model: result.model,
					errorMessage: result.errorMessage,
					stderr: result.stderr,
				},
			};
		},

		renderCall(args, theme) {
			const taskPreview = args.task.length > 60 ? args.task.slice(0, 60) + "..." : args.task;
			let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("dim", taskPreview);
			const skillsArr = args.skills ?? [];
			if (skillsArr.length > 0) {
				text += ` ${theme.fg("accent", `+${skillsArr.length} skills`)}`;
			}
			const toolsArr = args.tools ?? [];
			if (toolsArr.length > 0) {
				text += ` ${theme.fg("accent", `tools: ${toolsArr.join(",")}`)}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, options, theme) {
			const output = result.content.find((c) => c.type === "text")?.text ?? "";
			const details = result.details as SubagentDetails | undefined;
			const usageStr = details ? formatUsageStats(details.usage, details.model) : "";

			// Live progress while the subagent is still running: the collapsed view keeps
			// the turn-by-turn summary, the expanded view shows the transcript so far.
			const hasTranscript = Boolean(details && Array.isArray(details.displayItems));
			if (options.isPartial && !(options.expanded && hasTranscript)) {
				let text = theme.fg("muted", output || "Subagent running...");
				if (hasTranscript && details && details.displayItems.length > 0) {
					text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			// Fallback for results recorded before transcripts were captured.
			if (!details || !Array.isArray(details.displayItems)) {
				const marker = result.isError ? theme.fg("error", "✗ ") : theme.fg("success", "✓ ");
				const separator = theme.fg("muted", "--- Result ---");
				let text = `${marker}${separator}\n${output}`;
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const items = details.displayItems;
			const isError = Boolean(result.isError);
			let header = `${isError ? theme.fg("error", "✗") : theme.fg("success", "✓")} ${theme.fg("toolTitle", theme.bold("subagent"))}`;
			if (isError) header += ` ${theme.fg("error", `[${details.status}]`)}`;
			else if (details.status !== "completed") header += ` ${theme.fg("warning", `[${details.status}]`)}`;

			// Expanded (Ctrl+O): the full transcript, task, errors, and usage.
			if (options.expanded) {
				const mdTheme = getMarkdownTheme();
				const container = new Container();
				container.addChild(new Text(header, 0, 0));
				if (details.errorMessage) {
					container.addChild(new Text(theme.fg("error", `Error: ${details.errorMessage}`), 0, 0));
				}
				if (details.stderr?.trim()) {
					container.addChild(new Text(theme.fg("error", `stderr: ${details.stderr.trim()}`), 0, 0));
				}
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
				container.addChild(new Text(theme.fg("dim", details.task), 0, 0));
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("muted", "─── Transcript ───"), 0, 0));
				if (items.length === 0) {
					const emptyText =
						options.isPartial && !result.isError ? "(running...)" : "(no output)";
					container.addChild(new Text(theme.fg("muted", emptyText), 0, 0));
				} else {
					items.forEach((item, index) => {
						if (item.type === "toolCall") {
							const call =
								theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme));
							container.addChild(new Text(call, 0, 0));
						} else {
							if (index > 0) container.addChild(new Spacer(1));
							container.addChild(new Markdown(item.text.trim(), 0, 0, mdTheme));
						}
					});
				}
				if (usageStr) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
				}
				return container;
			}

			// Collapsed: the tail of the transcript.
			let text = header;
			if (details.errorMessage) text += `\n${theme.fg("error", `Error: ${details.errorMessage}`)}`;
			if (items.length === 0) {
				text += `\n${theme.fg("muted", "(no output)")}`;
			} else {
				const skipped = items.length - COLLAPSED_ITEM_COUNT;
				if (skipped > 0) text += `\n${theme.fg("muted", `... ${skipped} earlier items`)}`;
				for (const item of items.slice(-COLLAPSED_ITEM_COUNT)) {
					if (item.type === "toolCall") {
						const call = theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme));
						text += `\n${call}`;
					} else {
						const preview = item.text.split("\n").slice(0, COLLAPSED_TEXT_LINES).join("\n");
						text += `\n${theme.fg("toolOutput", preview)}`;
					}
				}
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
			}
			if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
			return new Text(text, 0, 0);
		},
	});
}
