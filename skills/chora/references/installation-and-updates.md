# Skill installation and updates

Every CLI command and Hook mode requires Node 22+. Node 20 and older are not supported.

Read this file when installing, refreshing or troubleshooting the user's `chora` Skill.

## Install or update

Install the bundled Skill from the installed npm package:

```bash
chora skill install --json
```

When no source is given, the CLI locates `skills/chora` inside the installed package and calls the version-pinned community `skills` CLI shipped in the package, instead of fetching a tool from the network on the fly. The default Skill is `chora`, the target clients are `codex`, `cursor` and `claude-code`, the scope is user-global, and it runs non-interactively with `--yes`.

A custom source can be an explicit local path, a GitHub shorthand, a Git URL or a zip URL. Pass `--agent` repeatedly to choose clients, and use `--project` to limit the scope to the project:

```bash
chora skill install <source> --json
chora skill install --agent codex --agent cursor --json
chora skill install --project --json
chora skill update --project --json
```

Installing or upgrading the CLI globally also installs or refreshes the bundled Skill:

```bash
npm install -g @reunion-labs/chora@latest
```

The postinstall of a global install recursively verifies every bundled file in the directory shared by Codex/Cursor and in the Claude Code target directory. Supported links or copies are both accepted; even if the delegated installer reports success, the install still fails when a file is missing or its content is stale. A project-local dependency install does not modify the user's global Skill.

To install only the CLI, set `CHORA_SKIP_AUTO_SKILL_INSTALL=1`; afterwards you can add the Skill with `chora skill install --json`.

`chora skill update` explicitly refreshes the bundled Skill from the current installed package. Other named Skills use the exact source recorded in the lock file; when the record is missing or does not support updates, it returns `VALIDATION_ERROR`. Do not fall back to the community CLI's update-all-Skills command.

## Ownership and recovery

Before handling an interrupted update, read `update status --json`. The CLI and its managed Skill switch together; the current process and cached Agent sessions keep using the loaded version until restarted or reloaded. Confirm the currently selected version through `activeVersion` and `executionRoot`; do not look only at the npm bootstrap package version.

Replacing with a custom Skill keeps a backup, and revokes the automatic-update enrollment only after success. Later local edits and links pointing at an external source are preserved and never silently overwritten. Explicitly installing the bundled Skill can restore an enrolled and unchanged custom target; on a conflict, inspect first and then decide how to keep the edited content. After a bundled Skill install or update finishes enrolling, it removes the backups of replaced links that it created in that run and the backups of copies identical to the enrolled content; the other `chora.chora-backup-*` entries can still be loaded as a duplicate `chora` Skill, so compare them with the installed Skill before deleting them by hand.

Do not blindly delete locks or backups, modify the registry/PATH, or reinstall with elevated privileges to get around a problem. Follow the update commands and the lock and recovery rules in `../SKILL.md`.
