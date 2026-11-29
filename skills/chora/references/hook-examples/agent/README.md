# Explicit Agent prompt Hook example

These files are inert examples, not installed configuration. Copy/adapt the Hook
entry into an owning repo's `.chora/hooks.json` or user-global `hooks.json`;
place `closeout.md` at `prompts/closeout.md` relative to that owner. Review it
and enable it explicitly.

Adapt `agent-runners.example.json` in the user configuration directory alongside
`hooks.json` (Linux default `~/.config/chora`, honoring XDG_CONFIG_HOME and
CHORA_CONFIG_HOME). The executable must be your real noninteractive
adapter, not an interactive launch command. On Linux and macOS it must be a
native program or a script whose first line is an absolute `#!` naming one (for
example `#!/usr/bin/env node`); Chora never reruns it through a shell. It
reads CHORA_AGENT_REQUEST, waits for actual Agent completion and writes the
matching v1 receipt to CHORA_AGENT_RESULT. Provider/model/authentication remain adapter-owned.
The CLI checks the receipt and exit status; it does not prove business acceptance.

A current Agent can instead pass `--hook-executor caller` for this synchronous
Hook. `end --execute` then exits 6 with the prompt before destroying anything;
perform it and rerun with `--confirm <token>`. `end --dry-run --hook-executor caller`
shows this order as `hookOrder`; without the override the Hook runs through its
runner in the `run` stage. Async Hooks require their configured runner. For post-destroy reports,
use declared snapshot resources and an output destination outside the task;
this before-Hook example deliberately writes to the live context directory.
