/**
 * Minimal subagent extension
 *
 * Delegates a task to a fresh pi process with an isolated context window.
 * Optionally loads startup skills via --skill flags and records each run to a
 * transcript that can be viewed with /show-subagent.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@mariozechner/pi-ai";
import { type AgentToolResult, type ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";

const MAX_TASK_ARG_LENGTH = 4000;
const TRANSCRIPT_VERSION = 1;
const MAX_HEADER_TASK_PREVIEW = 120;
const MAX_TOOL_RESULT_CHARS = 12000;
const MAX_TRANSCRIPTS = 100;

const MINIMAL_SYSTEM_PROMPT = `You are a subagent running in an isolated pi process with access to file system and shell tools.

Your job is to focus exclusively on the assigned task, use tools as needed, and provide a clear, concise report or summary at the end.

Guidelines:
- Stay focused on the task. Do not drift into unrelated work.
- Be concise, but include enough detail for the parent agent to act on your findings.
- End with a clear summary or conclusion.`;

function getTranscriptDir(): string {
	const uid = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
	return path.join(os.tmpdir(), `pi-subagent-lite${uid}`, "transcripts");
}

function preview(text: string): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (singleLine.length <= MAX_HEADER_TASK_PREVIEW) return singleLine;
	return `${singleLine.slice(0, MAX_HEADER_TASK_PREVIEW - 3)}...`;
}

function formatDate(value: string | number | undefined, format: 'local' | 'iso'): string {
	if (value === undefined || value === null) return "unknown";
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "unknown";
	if (format === 'local') return date.toLocaleString();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatTimestamp(value: string | number | undefined): string {
	return formatDate(value, 'local');
}

function formatWhen(value: string | number | undefined): string {
	return formatDate(value, 'iso');
}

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

async function runSubagent(
	cwd: string,
	task: string,
	skills: string[],
	tools: string[],
	parentSessionId?: string,
	signal?: AbortSignal,
	onUpdate?: (result: AgentToolResult) => void,
): Promise<string> {
	const args: string[] = ["--mode", "json", "-p", "--no-session"];

	for (const skill of skills) {
		args.push("--skill", skill);
	}

	if (tools.length > 0) {
		args.push("--tools", tools.join(","));
	}

	let tmpDir: string | null = null;
	let logStream: fs.WriteStream | null = null;
	let footerWritten = false;

	const startedAt = new Date().toISOString();
	const transcriptId = randomUUID();

	const writeRecord = (record: unknown) => {
		if (!logStream) return;
		try {
			logStream.write(`${JSON.stringify(record)}\n`);
		} catch {
			/* transcript logging must never break the subagent run */
		}
	};

	const writeEventLine = (line: string) => {
		if (!logStream || !line.trim()) return;
		try {
			logStream.write(`${line.replace(/\r$/, "")}\n`);
		} catch {
			/* ignore */
		}
	};

	const writeFooter = (status: string, details: Record<string, unknown> = {}) => {
		if (footerWritten) return;
		footerWritten = true;
		writeRecord({ type: "subagent_footer", endedAt: new Date().toISOString(), status, ...details });
	};

	const closeLog = async () => {
		const stream = logStream;
		logStream = null;
		if (!stream) return;
		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				resolve();
			};
			stream.once("finish", finish);
			stream.once("close", finish);
			stream.once("error", finish);
			try {
				stream.end(finish);
			} catch {
				finish();
			}
		});
	};

	try {
		onUpdate?.({ content: [{ type: "text", text: "Subagent running..." }] });

		try {
			const logDir = getTranscriptDir();
			await fs.promises.mkdir(logDir, { recursive: true, mode: 0o700 });
			const fileName = `${startedAt.replace(/[:.]/g, "-")}_${transcriptId.slice(0, 8)}.jsonl`;
			const logPath = path.join(logDir, fileName);
			logStream = fs.createWriteStream(logPath, { flags: "a", mode: 0o600 });
			logStream.on("error", () => {
				/* ignore transcript write failures */
			});
			writeRecord({
				type: "subagent_header",
				version: TRANSCRIPT_VERSION,
				id: transcriptId,
				startedAt,
				cwd,
				parentSession: parentSessionId,
				skills,
				tools,
				taskPreview: preview(task),
				logFile: logPath,
			});
			writeRecord({ type: "subagent_task", task, skills, tools });
		} catch {
			logStream = null;
		}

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

			// Streaming deltas are redundant once message_end arrives, so keep them out of the
			// transcript to avoid bloating the log.
			if (event.type !== "message_update") {
				writeEventLine(line);
			}

			if (event.type === "message_end" && event.message) {
				const msg = event.message as Message & { content: any[] };
				messages.push(msg);
				if (msg.role === "assistant" && onUpdate) {
					turnCount++;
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
					onUpdate({ content: [{ type: "text", text: updateText }] });
				}
			}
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
			writeFooter("aborted");
			throw new Error("Subagent aborted");
		}

		if (exitCode !== 0) {
			const message = stderr || `Subagent exited with code ${exitCode}`;
			if (stderr.trim()) {
				writeRecord({ type: "subagent_stderr", text: stderr });
			}
			writeFooter("error", { exitCode, error: message });
			throw new Error(message);
		}

		if (stderr.trim()) {
			writeRecord({ type: "subagent_stderr", text: stderr });
		}
		writeFooter("completed", { exitCode: 0 });

		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				for (const part of msg.content) {
					if (part.type === "text") return part.text ?? "";
				}
			}
		}

		return "";
	} catch (err: any) {
		writeFooter("error", { error: err?.message ?? String(err) });
		throw err;
	} finally {
		await closeLog();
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

interface TranscriptEntry {
	path: string;
	mtime: number;
	header: any;
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const block = part as any;
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		} else if (block.type === "image") {
			const bytes = typeof block.data === "string" ? Math.round(block.data.length * 0.75) : 0;
			parts.push(`[image: ${block.mimeType ?? "unknown"}${bytes ? `, ~${bytes} bytes` : ""}]`);
		}
	}
	return parts.join("\n");
}

function truncateText(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n\n[...truncated ${text.length - max} characters; open the transcript file for the full output]`;
}

function formatMessage(message: any): string {
	const role = message?.role ?? "unknown";

	if (role === "user") {
		return `## User\n\n${textFromContent(message.content) || "(empty)"}`;
	}

	if (role === "assistant") {
		const blocks: string[] = [];
		for (const part of message.content ?? []) {
			if (!part || typeof part !== "object") continue;
			if (part.type === "text" && part.text) {
				blocks.push(part.text);
			} else if (part.type === "thinking" && part.thinking) {
				blocks.push(`[thinking]\n${part.thinking}`);
			} else if (part.type === "toolCall") {
				let argsText = "{}";
				try {
					argsText = JSON.stringify(part.arguments ?? {}, null, 2);
				} catch {
					argsText = String(part.arguments);
				}
				blocks.push(`### Tool call: ${part.name ?? "tool"}\n\n\`\`\`json\n${argsText}\n\`\`\``);
			}
		}
		const meta = [message.model, message.stopReason].filter(Boolean).join(" · ");
		return `## Assistant${meta ? ` (${meta})` : ""}\n\n${blocks.join("\n\n") || "(empty)"}`;
	}

	if (role === "toolResult") {
		const suffix = message.isError ? " (error)" : "";
		const output = truncateText(textFromContent(message.content), MAX_TOOL_RESULT_CHARS);
		return `### Tool result: ${message.toolName ?? "tool"}${suffix}\n\n${output || "(empty)"}`;
	}

	if (role === "bashExecution") {
		return `## Shell\n\n\`\`\`\n${message.command ?? ""}\n\`\`\`\n\n${truncateText(message.output ?? "", MAX_TOOL_RESULT_CHARS)}`;
	}

	const content = textFromContent(message?.content);
	return `## ${role}\n\n${content || "(empty)"}`;
}

function formatTranscript(records: any[], filePath: string): string {
	const header = records.find((record) => record?.type === "subagent_header") ?? {};
	const taskRecord = records.find((record) => record?.type === "subagent_task");
	const footer = [...records].reverse().find((record) => record?.type === "subagent_footer");
	const messages = records
		.filter((record) => record?.type === "message_end" && record.message)
		.map((record) => record.message);
	const assistantTurns = messages.filter((message) => message?.role === "assistant").length;

	const task = taskRecord?.task ?? header.taskPreview ?? "(unknown)";
	const status = footer?.status ?? "unfinished (still running or interrupted)";

	const metaLines: string[] = [];
	metaLines.push(`Task: ${task}`);
	metaLines.push(`Status: ${status}`);
	metaLines.push(`Started: ${formatTimestamp(header.startedAt)}`);
	if (footer?.endedAt) metaLines.push(`Ended: ${formatTimestamp(footer.endedAt)}`);
	metaLines.push(`Assistant turns: ${assistantTurns}`);
	if (header.cwd) metaLines.push(`Working directory: ${header.cwd}`);
	if (header.parentSession) metaLines.push(`Parent session: ${header.parentSession}`);
	if (header.skills?.length) metaLines.push(`Skills: ${header.skills.join(", ")}`);
	if (header.tools?.length) metaLines.push(`Tools: ${header.tools.join(", ")}`);
	if (footer?.error) metaLines.push(`Error: ${footer.error}`);
	metaLines.push(`Transcript file: ${filePath}`);

	const parts: string[] = [
		"SUBAGENT TRANSCRIPT",
		"===================",
		"",
		...metaLines,
		"",
		"----------------------------------------",
		"",
	];

	for (const message of messages) {
		parts.push(formatMessage(message), "");
	}

	for (const record of records) {
		if (record?.type === "compaction_end" && record.result?.summary) {
			parts.push(`## Context compaction\n\n${record.result.summary}`, "");
		}
	}

	const stderrRecord = records.find((record) => record?.type === "subagent_stderr");
	if (stderrRecord?.text?.trim()) {
		parts.push(`## Subagent stderr\n\n${truncateText(stderrRecord.text.trim(), MAX_TOOL_RESULT_CHARS)}`, "");
	}

	if (messages.length === 0) {
		parts.push("(No messages were recorded.)", "");
	}

	return parts.join("\n").trimEnd();
}

async function readTranscriptHeader(filePath: string): Promise<any | null> {
	let handle: fs.promises.FileHandle | undefined;
	try {
		handle = await fs.promises.open(filePath, "r");
		const buffer = Buffer.alloc(16 * 1024);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const text = buffer.subarray(0, bytesRead).toString("utf8");
		const newline = text.indexOf("\n");
		const line = newline === -1 ? text : text.slice(0, newline);
		const parsed = JSON.parse(line);
		return parsed?.type === "subagent_header" ? parsed : null;
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => {});
	}
}

async function pruneTranscripts(dir: string) {
	try {
		const names = (await fs.promises.readdir(dir))
			.filter((name) => name.endsWith(".jsonl"))
			.sort(); // Oldest first (ISO timestamp)

		if (names.length > MAX_TRANSCRIPTS) {
			const toDelete = names.slice(0, names.length - MAX_TRANSCRIPTS);
			for (const name of toDelete) {
				await fs.promises.unlink(path.join(dir, name)).catch(() => {});
			}
		}
	} catch {
		/* ignore */
	}
}

async function listTranscripts(): Promise<TranscriptEntry[]> {
	const dir = getTranscriptDir();
	try {
		await pruneTranscripts(dir);
	} catch {
		/* ignore */
	}

	let names: string[];
	try {
		names = await fs.promises.readdir(dir);
	} catch {
		return [];
	}

	// Filenames begin with an ISO timestamp, so this keeps only the most recent
	// transcripts without stat-ing every file in a long-lived config directory.
	names = names
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.reverse()
		.slice(0, MAX_TRANSCRIPTS);

	const entries = await Promise.all(
		names.map(async (name): Promise<TranscriptEntry | null> => {
			const filePath = path.join(dir, name);
			try {
				const stat = await fs.promises.stat(filePath);
				if (!stat.isFile()) return null;
				const header = await readTranscriptHeader(filePath);
				return { path: filePath, mtime: stat.mtimeMs, header: header ?? {} };
			} catch {
				return null;
			}
		}),
	);

	return entries.filter((entry): entry is TranscriptEntry => entry !== null).sort((a, b) => b.mtime - a.mtime);
}

async function loadTranscript(filePath: string): Promise<any[]> {
	const text = await fs.promises.readFile(filePath, "utf8");
	const records: any[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			records.push(JSON.parse(line));
		} catch {
			/* skip malformed lines */
		}
	}
	return records;
}

function resolveTranscriptArg(arg: string, entries: TranscriptEntry[]): string | undefined {
	const trimmed = arg.trim();
	if (!trimmed) return undefined;

	if (/^\d+$/.test(trimmed)) {
		return entries[Number.parseInt(trimmed, 10) - 1]?.path;
	}

	if (trimmed === "latest" || trimmed === "last") {
		return entries[0]?.path;
	}

	const expanded = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
	try {
		if (fs.existsSync(expanded) && fs.statSync(expanded).isFile()) return path.resolve(expanded);
	} catch {
		/* ignore */
	}

	return entries.find((entry) => {
		const name = path.basename(entry.path);
		return name.startsWith(trimmed) || name.includes(trimmed) || String(entry.header?.id ?? "").startsWith(trimmed);
	})?.path;
}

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
			try {
				const output = await runSubagent(
					ctx.cwd,
					params.task,
					params.skills ?? [],
					params.tools ?? [],
					ctx.sessionManager?.getSessionId?.(),
					signal,
					onUpdate,
				);
				return {
					content: [{ type: "text", text: output || "(no output)" }],
				};
			} catch (err: any) {
				return {
					content: [{ type: "text", text: err.message || String(err) }],
					isError: true,
				};
			}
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
			if (options.isPartial) {
				return new Text(theme.fg("muted", output || "Subagent running..."), 0, 0);
			}
			const marker = theme.fg("success", "✓ ");
			const separator = theme.fg("muted", "--- Result ---");
			const text = `${marker}${separator}\n${output}`;
			return new Text(text, 0, 0);
		},
	});

	pi.registerCommand("show-subagent", {
		description: "View the transcript of a previous subagent run (usage: /show-subagent [index|latest|path])",
		handler: async (args, ctx) => {
			const entries = await listTranscripts();

			if (entries.length === 0) {
				ctx.ui.notify("No subagent transcripts found. Run the subagent tool first.", "info");
				return;
			}

			let filePath = resolveTranscriptArg(args, entries);

			if (!filePath && args.trim()) {
				ctx.ui.notify(`No subagent transcript matches "${args.trim()}".`, "error");
				return;
			}

			if (!filePath) {
				if (!ctx.hasUI) {
					ctx.ui.notify(`Subagent transcripts: ${entries.map((entry) => entry.path).join(", ")}`, "info");
					return;
				}

				const labels = entries.slice(0, 50).map((entry, index) => {
					const when = formatWhen(entry.header?.startedAt ?? entry.mtime);
					const task = entry.header?.taskPreview || "(unknown task)";
					return `${index + 1}. ${when} · ${task}`;
				});

				const choice = await ctx.ui.select("Select a subagent transcript:", labels);
				if (!choice) return;

				filePath = entries[Number.parseInt(choice, 10) - 1]?.path;
				if (!filePath) return;
			}

			try {
				const records = await loadTranscript(filePath);
				const transcript = formatTranscript(records, filePath);

				if (!ctx.hasUI) {
					ctx.ui.notify(`Subagent transcript: ${filePath}`, "info");
					return;
				}

				await ctx.ui.editor(`Subagent transcript — ${path.basename(filePath)}`, transcript);
			} catch (err: any) {
				ctx.ui.notify(`Failed to read transcript: ${err?.message ?? String(err)}`, "error");
			}
		},
	});
}
