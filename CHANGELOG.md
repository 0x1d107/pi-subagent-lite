# Changelog

## Unreleased

- Added persistent JSONL transcripts for subagent runs under the system temp directory (`pi-subagent-lite-<uid>/transcripts/`).
- Added the `/show-subagent` command to browse and view subagent transcripts (supports `latest`, an index, a filename fragment, or a path).
- Added optional `tools` parameter to restrict the tools available to a subagent via `--tools`.

## 0.1.3

- Added missing `pi` manifest to `package.json` so pi can auto-discover the extension when installed as a package.

## 0.1.2

- Fixed extension not loading in main pi session due to collision with `PI_CODING_AGENT` env var. Now uses `PI_SUBAGENT_LITE_DISABLE` to prevent recursive nesting only in subagent processes.
