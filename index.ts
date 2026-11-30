/**
 * Minimal subagent extension
 *
 * Delegates a task to a fresh pi process with an isolated context window.
 * Optionally loads startup skills via --skill flags and reports the subagent's
 * token usage and cost inline when it finishes.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@mariozechner/pi-ai";
import { type AgentToolResult, type ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";

const MAX_TASK_ARG_LENGTH = 4000;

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

interface SubagentDetails {
	usage: UsageStats;
	model?: string;
}

interface SubagentResult {
	output: string;
	isError?: boolean;
	usage: UsageStats;
	model?: string;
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

	const emitUpdate = (text: string) => {
		onUpdate?.({
			content: [{ type: "text", text }],
			details: { usage, model },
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
		const messages: Message[] = [];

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
			messages.push(msg);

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
			return { output: "Subagent aborted", isError: true, usage, model };
		}

		if (exitCode !== 0) {
			const message = stderr || `Subagent exited with code ${exitCode}`;
			return { output: message, isError: true, usage, model };
		}

		let output = "";
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				for (const part of msg.content) {
					if (part.type === "text") {
						output = part.text ?? "";
						break;
					}
				}
				if (output) break;
			}
		}

		return { output, usage, model };
	} catch (err: any) {
		return { output: err?.message ?? String(err), isError: true, usage, model };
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
				details: { usage: result.usage, model: result.model },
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

			if (options.isPartial) {
				let text = theme.fg("muted", output || "Subagent running...");
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const marker = result.isError ? theme.fg("error", "✗ ") : theme.fg("success", "✓ ");
			const separator = theme.fg("muted", "--- Result ---");
			let text = `${marker}${separator}\n${output}`;
			if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
			return new Text(text, 0, 0);
		},
	});
}
