# @jerryan/pi-subagent-lite

A minimal pi extension that delegates tasks to isolated subagent processes.

## What makes this different?

Most subagent extensions ship with heavy abstractions: agent definition files, configurable models, working-directory overrides, and a kitchen sink of rarely-used parameters. **This one doesn't.**

- **Zero setup**: Install via pi and use it in the next session. No agent directories to manage, no agent definitions to write.
- **Minimal interface**: Only `task`, optional `skills`, and optional `tools`. We removed `model`, `cwd`, `agent`, and other parameters that add more confusion than value.
- **No agent definitions**: Unlike almost every other subagent tool, we don't use `~/.pi/agent/agents/*.md` or any custom agent discovery. If you need specialization, **reuse your existing pi skills** via the `skills` parameter.
- **One focused system prompt**: Every subagent gets the same lean, task-oriented prompt designed for delegation and clear reporting.
- **Transparent long-task handling**: Tasks longer than 4000 chars are automatically spilled to a temp file so they never hit CLI length limits.

## Features

- **Isolated context**: Each subagent runs in a separate `pi` process
- **Live progress**: See turn-by-turn updates as the subagent works
- **Optional skills**: Preload capabilities via `--skill` flags
- **Auto-spill**: Long tasks (>4000 chars) are automatically written to a temp file to avoid CLI limits
- **Persistent transcripts**: Every subagent run is written to a JSONL transcript in the system temp directory for later inspection
- **Clean result rendering**: Final output is clearly marked with a `✓ --- Result ---` separator
- **No recursive nesting**: When running inside a subagent process, the tool automatically unregisters itself so subagents cannot spawn further subagents

## Installation

```bash
pi install npm:@jerryan/pi-subagent-lite
```

The extension will be available the next time you start a pi session.

To try it without installing permanently:

```bash
pi -e npm:@jerryan/pi-subagent-lite
```

For local development, run inside the repo:

```bash
pi -e .
```

## Usage

Once installed, the `subagent` tool is available:

```
Run a subagent to find all test files in the project
```

With skills:

```
Run a subagent with skills ["code-review"] to review src/auth.ts
```

With restricted tools:

```
Run a subagent with tools ["read", "grep", "find", "ls"] to review src/auth.ts
```

You can also invoke multiple subagents in parallel by making separate tool calls in the same turn.

## View Subagent Transcripts

Every subagent run is recorded to a JSONL transcript. Use the `/show-subagent` command to browse and view them:

```
/show-subagent
```

This opens a selector listing recent runs (newest first). You can also jump directly to a transcript:

```
/show-subagent latest
/show-subagent 2
/show-subagent 2026-01-15T10-30-00
/show-subagent /path/to/transcript.jsonl
```

Arguments may be:

| Argument | Meaning |
|----------|---------|
| no argument | Open an interactive selector |
| `latest` or `last` | Open the most recent transcript |
| number | Open the transcript at that position in the selector (1-based) |
| filename fragment | Match the start of the transcript filename or subagent ID |
| path | Open a specific transcript file |

Transcripts are stored in the system temp directory under `pi-subagent-lite-<uid>/transcripts/` (usually `/tmp/pi-subagent-lite-<uid>/transcripts/` on Linux and `/var/folders/.../pi-subagent-lite-<uid>/transcripts/` on macOS). Temporary files may be removed by the OS on reboot or by cleanup tools. Transcripts include the task, metadata, messages, tool calls, tool results, and the final status. The viewer opens in a multi-line editor you can scroll through; the full raw JSONL file is always available at the printed path.

> **Privacy:** transcripts can contain prompts, model responses, tool arguments, command output, and file contents. Review them before sharing.

## Tool Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `task` | `string` | Yes | The task to delegate to the subagent |
| `skills` | `string[]` | No | Optional skill paths or names to load via `--skill` |
| `tools` | `string[]` | No | Optional tools to allow in the subagent via `--tools`. Plain names replace the default selection, so list every tool you want. Entries may also be `+name`/`-name` to add or remove tools from the default selection |

## License

MIT © jerryan
