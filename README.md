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
- **Full transcript view**: The finished result shows the tail of the subagent's transcript (formatted tool calls plus assistant text); press Ctrl+O to expand and see the entire transcript — task, every tool call, every text block, errors, and usage
- **Usage summary**: Each result shows the subagent's turns, tokens, cache usage, cost, context size, and model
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

Each finished subagent shows a usage summary beneath its result, for example:

```
3 turns ↑12.4k ↓1.2k R8.0k $0.0042 ctx:18k claude-sonnet-4-5
```

### Result views

While the subagent runs, the result shows turn-by-turn progress. Once it finishes:

- **Collapsed**: a status line (`✓ subagent`) followed by the tail of the transcript — up to the last 10 items, with tool calls rendered as one-liners (`$ grep -rn ...`, `read path:1-40`) and assistant text previewed to the first 3 lines.
- **Expanded (`Ctrl+O`)**: the full transcript in order — the assigned task, every tool call, every assistant text block rendered as Markdown, plus any error/stderr details and the usage summary.

## Tool Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `task` | `string` | Yes | The task to delegate to the subagent |
| `skills` | `string[]` | No | Optional skill paths or names to load via `--skill` |
| `tools` | `string[]` | No | Optional tools to allow in the subagent via `--tools`. Plain names replace the default selection, so list every tool you want. Entries may also be `+name`/`-name` to add or remove tools from the default selection |

## License

MIT © jerryan
