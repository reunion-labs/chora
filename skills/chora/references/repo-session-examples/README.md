# Multi-repo development: repo Skills and repo sessions

Best practice and examples shipped with the chora Skill. They are not installed or enabled automatically, and the CLI never calls them. Call `scripts/repo-session.sh` through the Skill path, or copy it out and adapt it. It depends only on bash, tmux and the `claude` / `codex` CLIs, and is independent of any orchestrator.

| File | Purpose |
| --- | --- |
| `scripts/repo-session.sh` | One tmux-hosted native interactive session per repository: `start` / `send` / `wait` / `attach` / `list` / `stop` |
| `agents-md-snippet.md` | A rule snippet you can put into your personal instructions (`chora prompt set --file`) |

## How to use

### Prerequisites

- chora and its Skill are installed: `npm install -g @reunion-labs/chora`; the global install's postinstall installs the Skill automatically, and if you installed only the CLI, run `chora skill install --json`. The Skill lives by default in `~/.agents/skills/chora` (shared by Codex and Cursor), and Claude Code's user-level directory (`~/.claude/skills/chora`) exposes the same content. `<skill-dir>` below is that directory; confirm with `ls <skill-dir>/references/repo-session-examples/scripts/repo-session.sh`.
- tmux is installed, and the `claude` or `codex` CLI is installed and logged in.

### One-time setup: personal instructions

1. Copy the rule text from [agents-md-snippet.md](agents-md-snippet.md) into a local file, replace `<skill-dir>`, replace `claude|codex` with the agent you use (you may add `--model`), and decide whether to keep `--trust` (see "Launch arguments and permissions" for what it means).
2. If you already have personal instructions, first look at the current content with `chora prompt show --json`, merge this block into it and write it back, because `set` overwrites the whole text.
3. Write it: `chora prompt set --file <file> --json`.
4. It is snapshotted into the `## User Instructions` section of the workspace-root `AGENTS.md` of tasks created from then on; existing tasks are not affected, so create a new task if you need it.

### Repository maintainer side (optional, recommended)

- Put Skills in `.agents/skills/` and symlink `.claude/skills` to it; let the repository `AGENTS.md` state a routing of "which Skill / rule to read in which situation"; when there are many rules, give the rules `paths` (see "Repository-side recommendations").
- With these in place, both the main session and the repo sessions can read the repository's own conventions.

### Per task

1. Create the multi-repo task with chora (`chora start <slug> --repo <repo-a> --repo <repo-b> --json`).
2. Start the main Agent (Claude, Codex, etc.) in the task root; following the personal instructions, it runs `start` for every repository that needs changes, writes a brief, runs `send` and `wait`, checks the diff, and for rework keeps sending to the same session.
3. You can observe at any time: `repo-session.sh list --task-root <task-root>` lists the sessions, `repo-session.sh attach --task-root <task-root> --repo repos/<group>/<repo-a>` enters one, and you can also attach from an IDE terminal.

### Closeout

`chora end` does not handle tmux sessions (the CLI has no tmux logic; there is only the optional session-recycle Hook example, see `references/hook-examples`). So before `end`, run `repo-session.sh stop --task-root <task-root> --repo repos/<group>/<repo>` for every repository, then preview with `chora end <task> --dry-run --json` and execute following the normal flow. Without stopping first, the sessions stay behind in a deleted directory and keep holding processes.

### Tasks with few repositories

The snippet is enabled by default when Active Repositories reaches 3 (including growing to 3 through a later add-repo); with fewer than 3 you develop normally. The threshold can be changed to fit the team. Single-repo tasks generally do not need it: the main session can reach the Skill through the routing in the repository `AGENTS.md` at a lower cost.

## The problem

The cwd of a chora workspace is the task root, and repositories live in `repos/<group>/<name>`. Clients discover project instructions by cwd, so:

- A repository's own Skills and `AGENTS.md` are not discovered from the task root. Claude Code lazily loads that directory's `.claude/skills` and `.claude/rules` only after it reads a file inside the repository; Codex and Cursor do not load them.
- An Agent in the task root by default only knows to read the repository `AGENTS.md`; "which Skill to read and which rules to follow before changing this repository" is not discovered automatically, so cross-repo changes easily miss repository conventions.

## Repository-side recommendations

1. **Put Skills in `.agents/skills/`**, and point `.claude/skills` at it with a relative symlink (`ln -s ../.agents/skills .claude/skills`, recorded by git as mode 120000). Claude, Codex and other clients read the same content, and you do not maintain two copies.
2. **In the repository `AGENTS.md` (or a routing document it links to), state "which Skill / rule to read in which situation"**, for example a routing line saying "when adding or changing user-visible copy, read `.claude/rules/<rule>.md` and `.agents/skills/<skill>/SKILL.md`". In practice the main way an Agent in the task root reaches a repository Skill is exactly this document chain: it reads the repository `AGENTS.md` first and then follows the routing to the Skill. Without this routing, a well-organized Skill is never used.
3. If Claude's `.claude/rules` are numerous, limit them with a `paths` prefix so they load on demand, instead of being preloaded in full when a repo session starts (see "Effect and cost" below).

## Multi-repo tasks: one repo session per repository

When a task contains both `repos/<group>/<repo-a>` and `repos/<group>/<repo-b>`, the main session stays in the task root to coordinate, and each repository gets its own tmux-hosted native interactive session (its cwd is the repository, and the repository's `AGENTS.md`, Skills and rules load natively):

```
brief → send → wait → check diff → (rework: keep sending to the same session)
```

```sh
R=<skill-dir>/references/repo-session-examples/scripts/repo-session.sh
T=<task-root>

$R start  --task-root $T --repo repos/<group>/<repo-a> --agent claude --model sonnet
$R start  --task-root $T --repo repos/<group>/<repo-b> --agent codex
$R send   --task-root $T --repo repos/<group>/<repo-a> --file $T/context/briefs/<repo-a>-1.md   # prints turn=1; exit 5 means it did not start, attach first
$R wait   --task-root $T --repo repos/<group>/<repo-a> --turn 1 --timeout 1800              # run in the background
git -C $T/repos/<group>/<repo-a> diff                                                         # check yourself, do not trust the summary alone
$R send   --task-root $T --repo repos/<group>/<repo-a> --message "Rework: add unit tests"     # same session continues, turn=2
$R attach --task-root $T --repo repos/<group>/<repo-a>
$R list   --task-root $T
$R stop   --task-root $T --repo repos/<group>/<repo-a>
```

- A brief states the goal, constraints, acceptance criteria and the verification commands to run, and says explicitly "do not commit, do not push, do not open a pull request"; the main session commits everything together as the user requires.
- A brief only relays restrictions the user stated explicitly; do not add restrictions on the user's behalf. Do not forbid in the brief a development action that the repository's own conventions perform by default (for example copy that the repository uploads and publishes by default); leave it to the repo session to follow the repository's own conventions, unless the user explicitly says not to.
- Write cross-repo contracts (interface fields, error codes, release order) into each repository's own brief and cross-check them during review; this is the largest practical benefit of multi-repo sessions.
- For rework and requirement changes keep sending to the same session; the context is preserved, so do not open a new session. The session name is `chora-<taskId>-<repo directory name>`; while the session is still running, a repeated `start` with the same name reports it and exits 0 (if its CLI has exited, that session is replaced).
- State directory `<task-root>/context/repo-sessions/<repo directory name>/`: `session.json` (agent, model, tmux session name, repository path, startedAt, nextTurn) and a `turn-<n>.md` per turn. When a session with the same name is restarted after `stop`, turn numbering continues.

### Why not `-p --resume`, and why not the client's native subagents

- `-p --resume`: resuming one session concurrently forks the history; later turns follow only the newest branch and the other turn's context is lost; every turn is a cold start, and background tasks and background subagents disappear when the process exits; permissions can only be granted in advance, with no mid-run approval or interjection and no visible interface. In the native TUI, a new message sent while it is busy waits to be sent and is delivered inside the same session, with no fork.
- The client's native subagents: you cannot set their cwd, so the subagent is still in the task root, and the repository's `AGENTS.md` and Skills are equally undiscoverable.

### Observation

- `repo-session.sh attach` (that is, `tmux attach`): works from a local terminal, SSH and IDE terminals.
- Attach from a terminal opened by `chora open`.

## Completion convention and how wait works

`send` appends a fixed requirement after the message: when finished, write this turn's summary (changed files, verification commands and results, outstanding work) to `turn-<n>.md`, with `<!-- done -->` as the last line. `wait` is shell polling (every 5 seconds it checks the file and the tmux session), consumes no tokens, and can run in the background; once the file carries the done marker it prints the content and exits 0. Exit codes: 3 means the tmux session no longer exists or its CLI has exited (`send` also exits 3; for an exited CLI the last 40 non-blank lines are printed first), 4 means timeout (and prints the last 40 non-blank lines of the screen); an argument error prints Usage and exits 2. It uses no Stop Hook or notify, and does not parse the CLI's session transcript.

`send` never silently loses a turn:

- Before delivering it confirms the session is at its composer: the CLI's own status hint (for example `bypass permissions on`, `context left`) must be visible at the bottom of the screen, for up to 10 seconds. While a dialog is still open (for example a first-run prompt nobody answered) it sends nothing, does not use up a turn number, prints the screen and exits 5, because text typed into a dialog would be taken as its answer.
- After delivering it waits up to `--timeout` seconds (default 20) for the session to start the turn, which any one of these shows:
  - A busy hint appears (codex `Working (3s • esc to interrupt)`, claude `✽ Thinking… (3s`). It counts only when none was on screen before the turn was typed: claude usually keeps printing its last reply after it has written `turn-<n>.md`, and a busy hint then belongs to the previous turn.
  - This turn's `turn-<n>.md` shows on screen or in the 60 lines above it (transcript or queue), while the composer no longer holds it and holds no `[Pasted text`. The composer is the last line that starts with `❯` (claude) or `›` (codex) down to the bottom of the screen, and the CLI's status hint must be visible below it; the echoed message in the transcript sits above it and does not count. When no composer is visible the turn does not count as started, for example because a dialog covers it or a prompt box drawn over the composer hides the status hint.

  When the text is still in the composer it presses Enter once more and says so on stderr; only the composer region is examined, so a choice box that opens right after the submit is not answered by that Enter. If the turn still has not started it prints the last 40 non-blank lines and exits 5; `turn=` and `expect=` are already printed by then, so attach and look instead of sending the same brief again.

`start` turns on tmux `remain-on-exit` for the session: after the CLI exits the pane keeps its last screen, `list` marks the session `(exited)` and it can be attached to; `stop` cleans it up, and a `start` on an exited session replaces it.

## Launch arguments and permissions

- At launch it clears `TMUX`, `TMUX_PANE`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID` and `CODEX_*` (keeping `CODEX_HOME` and `CODEX_API_KEY`), and forwards PATH and the proxy variables explicitly (the tmux server may have been started elsewhere).
- claude is started with `--permission-mode bypassPermissions`; codex is started with `--dangerously-bypass-approvals-and-sandbox` and `--dangerously-bypass-hook-trust`, with the startup update check turned off (`check_for_update_on_startup=false`). The child session has all permissions; use it only on repositories you trust.
- `--trust`: the script answers the CLI's first-run "trust this directory" prompt (claude: Yes; codex additionally pre-writes `projects."<repo physical path>".trust_level`) and claude's "Allow external CLAUDE.md file imports" confirmation. A repo session's cwd is the repository and claude also loads the task root's `CLAUDE.md`, which imports the task root `AGENTS.md` (outside the repository, generated by chora) with `@AGENTS.md`, so the first launch shows that confirmation, and choosing No means the task root instructions are not loaded. The consent is recorded per project (the repository directory), not only for the task root `AGENTS.md`: any external file the project's `CLAUDE.md` and `.claude/rules` import now or later is loaded (when a long import list is truncated, the dialog says `Yes covers those too, plus any this project adds later.`). Both claude confirmation boxes focus No by default and drop keys pressed in their first 150 milliseconds; the script waits, moves to Yes, and presses Enter only once Yes is highlighted. **Add `--trust` only when the user personally decides to trust chora task checkout directories**; the script only answers these two prompts, and never confirms other prompts such as login or update on the user's behalf. Without `--trust`, when a prompt appears `start` prints the screen and exits 1, and the user attaches and chooses once.

## Effect and cost

- Repo sessions cost more than editing everything from the task root in one context, mainly because a repository with many `.claude/rules` makes a Claude repo session preload all of them at startup; giving the rules `paths` so they load on demand reduces the cost noticeably.
- Development quality of a single context, `-p` subagents and repo sessions is comparable; the benefits are mainly in the process: explicit cross-repo contracts, context isolation (each repository's session holds only that repository's rules and history), full observability, and rework continuity.
- Why a brief should not forbid the repository's default actions: when the main session writes a brief in the task root it cannot read the repository's own conventions and tends to conservatively write prohibitions such as "do not publish"; the repo session obeys and overrides the repository convention's default action, even when the task text contains no such constraint.

Recommendation: use it for multi-repo work, or when you need context isolation, observability, or repeated rework; in a single-repo task the main session can reach the Skill through the routing in the repository `AGENTS.md`, so no extra session is needed.

## Known limitations

- Depends on tmux; Windows needs WSL.
- `send-keys` sends only a single line of text, and newlines are flattened to spaces. Put long content in a brief file and pass its path with `--file`.
- First-run trust, external import, login, update and similar TUI prompts need a person (`--trust` answers only the trust and external-import ones); `start` exits 1 when it detects a prompt, and `send` does not deliver into a prompt and exits 5.
- Prompt handling and the `send` start check rely on text on the screen (option labels, status hints, busy hints, the `❯`/`›` at the start of the composer line). When a CLI release changes that text, `start` waits the full 30 seconds and reports not ready, and `send` can wrongly report exit 5; attach and look before deciding whether to send again.
- While a previous turn is still running, `send` confirms that this turn left the composer (it was submitted, or waits in the TUI to be delivered), not that it is already being executed. When it is delivered is up to the CLI: claude and codex usually merge a message submitted with Enter while busy into the running turn after its next tool call, and wait for the end of the turn only when it has no more tool calls. To run a turn on its own, wait until the previous turn's busy hint is gone before `send`. If the CLI draws a waiting message inside the composer region, `send` presses Enter once more and then wrongly reports exit 5; if the CLI shows a long message submitted at that moment only as a `[Pasted text …]` placeholder, `turn-<n>.md` is not visible on screen and `send` also wrongly reports exit 5. Attach and look before deciding whether to send again. With `--file` the message is short, and claude 2.1.305 echoes it in full in the transcript.
- Completion detection relies on the model writing the summary file as agreed; on timeout, attach and look at the actual state. If the model finished but did not write the file, send one more message asking it to write it.
- There is no structured return channel between a session and the main session; check changes with `git diff` and the verification commands, not just the summary.
