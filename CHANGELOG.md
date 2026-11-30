# Changelog

## Unreleased

- Subagent results now render the transcript, matching pi's reference subagent extension: the collapsed view shows the tail of the transcript (formatted tool calls plus assistant text previews) with a `Ctrl+O to expand` hint, and the expanded view shows the task, every tool call, every assistant text block as Markdown, error/stderr details, and the usage summary.
- The expanded transcript view is also available while the subagent is still running.
- Removed the `/show-subagent` command and persistent JSONL transcripts.
- Subagent results now display token usage and cost (turns, input/output tokens, cache reads/writes, cost, context size, and model), matching the usage display from pi's subagent example.
- Added optional `tools` parameter to restrict the tools available to a subagent via `--tools`.

## 0.1.3

- Added missing `pi` manifest to `package.json` so pi can auto-discover the extension when installed as a package.

## 0.1.2

- Fixed extension not loading in main pi session due to collision with `PI_CODING_AGENT` env var. Now uses `PI_SUBAGENT_LITE_DISABLE` to prevent recursive nesting only in subagent processes.
