#!/usr/bin/env bash
# repo-session.sh: one tmux-hosted native interactive CLI session (claude or codex) per repo.
# Completion contract: the child session writes <state>/turn-<n>.md ending with "<!-- done -->".
set -euo pipefail

usage() { cat >&2 <<'U'
Usage: repo-session.sh <cmd> --task-root <dir> [--repo <path>] [options]
  start  --repo <repos/group/name> --agent claude|codex [--model <m>] [--trust]   idempotent; replaces an exited session
         --trust: the caller (a human, or a rule the human wrote) has decided to trust this task
         checkout; the script then answers the CLI's first-run folder-trust prompt itself, and
         claude's prompt to allow external CLAUDE.md imports (the task root's AGENTS.md, which
         chora generated, lies outside the repo; claude records that approval for the whole
         project, covering any external import it has now or adds later).
  send   --repo <path> (--message <text> | --file <path>) [--timeout <sec>=20]
         prints turn number and expected file, then confirms the session started the turn (or,
         while a previous turn is running, that this one left the composer):
         exit 0 started, 3 session gone or CLI exited, 5 not at the composer or not started (attach to inspect)
  wait   --repo <path> --turn <n> [--timeout <sec>=1800]                exit 0 done, 3 session gone or CLI exited, 4 timeout
  attach --repo <path> | stop --repo <path> | list (marks exited sessions)
U
exit 2; }

[ $# -ge 1 ] || usage
cmd=$1; shift
root= repo= agent= model= msg= file= turn= timeout= trust=0
while [ $# -gt 0 ]; do
  if [ "$1" = --trust ]; then trust=1; shift; continue; fi
  [ $# -ge 2 ] || usage
  case $1 in
    --task-root) root=$2;; --repo) repo=$2;; --agent) agent=$2;; --model) model=$2;;
    --message) msg=$2;; --file) file=$2;; --turn) turn=$2;; --timeout) timeout=$2;;
    *) usage;;
  esac; shift 2
done
[ -d "$root" ] || usage
root=$(cd "$root" && pwd)
# Checked after argument validation so usage errors exit 2 even where tmux is absent.
need_tmux() { command -v tmux >/dev/null || { echo "tmux not found (Windows: use WSL)" >&2; exit 1; }; }

task_id=$(sed -n '/^task:/,/^[a-z]/{s/^ *id: *//p}' "$root/context/manifest.yaml" 2>/dev/null | head -1 | tr -d "\"' " || true)
[ -n "$task_id" ] || task_id=$(basename "$root" | { md5sum 2>/dev/null || shasum; } | cut -c1-8)

if [ "$cmd" = list ]; then
  need_tmux
  tmux list-sessions -F '#S#{?pane_dead, (exited),}' 2>/dev/null | grep "^chora-$task_id-" || echo "(no tmux sessions for task $task_id)"
  ls -d "$root"/context/repo-sessions/*/ 2>/dev/null || true
  exit 0
fi

[ -n "$repo" ] || usage
name=$(basename "$repo")
sess="chora-$task_id-$name"
state="$root/context/repo-sessions/$name"
[ -d "$root/$repo" ] || { echo "repo dir not found: $root/$repo" >&2; exit 1; }
repo_abs=$(cd "$root/$repo" && pwd -P)  # physical path: CLI trust settings are keyed by it

has() { tmux has-session -t "=$sess" 2>/dev/null; }
# remain-on-exit keeps the last screen of a CLI that exited; such a session exists but is dead.
alive() { has && [ "$(tmux display-message -p -t "=$sess:" '#{pane_dead}' 2>/dev/null)" != 1 ]; }
cap() { tmux capture-pane -p -t "=$sess:" -S -"${1:-60}" 2>/dev/null || true; }
# Diagnostics: the last 40 non-blank lines (the pane is 50 rows tall and often mostly empty).
last_lines() { cap 60 | grep -v '^[[:space:]]*$' | tail -n 40 || true; }
# Visible screen only: a prompt that was answered can linger in the history above it.
screen() { tmux capture-pane -p -t "=$sess:" 2>/dev/null || true; }
# Bottom lines of the visible screen: the transcript above may quote the same hints.
footer() { tmux capture-pane -p -t "=$sess:" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n "${1:-8}" || true; }
# Ready only when the CLI's own status/composer hint is visible; a bare "›" can be a menu cursor.
READY='for shortcuts|context left|bypass permissions on|accept edits on'
need_alive() {
  alive && return 0
  if has; then echo "session $sess exited; last pane lines (attach to inspect, stop to clean up):" >&2; last_lines >&2
  else echo "session $sess $1" >&2; fi
  exit 3
}
# claude's confirm prompts list "No" first with the focus on it and drop keys pressed in their
# first 150ms: wait, move to the Yes option, and press Enter only once it is highlighted.
confirm_yes() {
  local selected="(❯|>) *([0-9]+\. *)?$1"
  sleep 0.5
  grep -qE "$selected" <<<"$(screen)" || { tmux send-keys -t "=$sess:" Down; sleep 0.5; }
  if grep -qE "$selected" <<<"$(screen)"; then tmux send-keys -t "=$sess:" Enter; fi
}

case $cmd in
  start)
    [ "$agent" = claude ] || [ "$agent" = codex ] || usage
    need_tmux
    if alive; then echo "session $sess already running (state: $state)"; exit 0; fi
    if has; then tmux kill-session -t "=$sess"; echo "replacing exited session $sess"; fi
    mkdir -p "$state"
    next=1; [ -f "$state/session.json" ] && next=$(sed -n 's/.*"nextTurn":\([0-9]*\).*/\1/p' "$state/session.json")  # keep numbering after stop/restart
    # Drop tmux and outer-agent session variables so the child is a pure native session.
    unsets=$(env | cut -d= -f1 | grep -E '^(TMUX$|TMUX_PANE$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$|CLAUDE_CODE_SESSION_ID$|CODEX_)' \
      | grep -Ev '^CODEX_(HOME|API_KEY)$' | sed 's/^/-u /' | tr '\n' ' ' || true)
    if [ "$agent" = claude ]; then
      run="claude ${model:+--model $model }--permission-mode bypassPermissions"
    else
      run="codex ${model:+-m $model }--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust -c check_for_update_on_startup=false"
      [ "$trust" = 1 ] && run="$run -c 'projects.\"$repo_abs\".trust_level=\"trusted\"'"
    fi
    printf '{"agent":"%s","model":"%s","tmuxSession":"%s","repo":"%s","startedAt":"%s","nextTurn":%s}\n' \
      "$agent" "$model" "$sess" "$repo_abs" "$(date -u +%FT%TZ)" "$next" > "$state/session.json"
    # A tmux server may have been started elsewhere: forward the caller's PATH/proxy settings explicitly.
    fwd=(); for v in PATH HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; do
      [ -z "${!v:-}" ] || fwd+=(-e "$v=${!v}"); done
    # remain-on-exit is set in the same tmux command, before the CLI can exit, so its last screen survives.
    tmux new-session -d -s "$sess" -c "$repo_abs" -x 200 -y 50 "${fwd[@]}" "env $unsets $run" \; \
      set-window-option -t "=$sess:" remain-on-exit on >/dev/null
    for _ in $(seq 30); do
      sleep 1
      alive || { echo "session exited during startup; last pane lines (attach to inspect):" >&2; last_lines >&2; exit 1; }
      out=$(screen)
      if [ "$trust" = 1 ] && grep -q 'Yes, I trust this folder' <<<"$out"; then  # claude: default is "No, exit"
        confirm_yes 'Yes, I trust this folder'; continue
      fi
      # claude, cwd in the repo: the task root's CLAUDE.md imports its AGENTS.md from outside the repo.
      if [ "$trust" = 1 ] && grep -q 'Yes, allow external imports' <<<"$out"; then  # default is "No, disable"
        confirm_yes 'Yes, allow external imports'; continue
      fi
      if [ "$trust" = 1 ] && grep -q 'Trust and continue' <<<"$out"; then  # codex: option 1 is selected
        tmux send-keys -t "=$sess:" Enter; continue
      fi
      if grep -qiE 'trust (this|the) (folder|directory)|trust this folder|accessing workspace|do you trust|yes, proceed|external (claude\.md|imports)|press enter to continue|choose the text style|hooks need review|update now|log ?in|sign in' <<<"$out"; then
        echo "$out"; echo ">> first-run prompt detected; run: $0 attach --task-root $root --repo $repo" >&2; exit 1
      fi
      if grep -qE "$READY" <<<"$out"; then
        echo "session $sess ready (state: $state)"; exit 0
      fi
    done
    echo "$(cap 40)"; echo ">> not ready after 30s; attach to inspect: $0 attach --task-root $root --repo $repo" >&2; exit 1;;
  send)
    [ -n "$msg$file" ] || usage
    need_tmux
    need_alive "not running"
    # Text typed into an open dialog would answer it and the turn would be lost: send only at the composer.
    for _ in $(seq 10); do footer | grep -qE "$READY" && break; sleep 1; done
    footer | grep -qE "$READY" || { last_lines >&2
      echo ">> $sess is not at its composer (a dialog may be open); nothing was sent. Attach to inspect: $0 attach --task-root $root --repo $repo" >&2; exit 5; }
    # Busy hints: codex "Working (3s • esc to interrupt)", claude "✽ Doing… (3s". One that is already
    # on screen belongs to the previous turn (claude keeps replying after it wrote turn-<n>.md).
    busy() { footer 25 | grep -qE 'esc to interrupt|Working \([0-9]|… \([0-9]+[hms]'; }
    was_busy=0; if busy; then was_busy=1; fi
    n=$(sed -n 's/.*"nextTurn":\([0-9]*\).*/\1/p' "$state/session.json")
    sed "s/\"nextTurn\":$n/\"nextTurn\":$((n+1))/" "$state/session.json" > "$state/session.json.tmp" && mv "$state/session.json.tmp" "$state/session.json"
    if [ -n "$file" ]; then body="Please read and carry out $(cd "$(dirname "$file")" && pwd)/$(basename "$file")"; else body=$(tr '\n' ' ' <<<"$msg"); fi
    out="$state/turn-$n.md"
    text="$body When finished, write this turn's summary (changed files, verification commands and results, outstanding work) to $out, and make the last line <!-- done -->."
    tmux send-keys -t "=$sess:" -l "$text"; sleep 0.5; tmux send-keys -t "=$sess:" Enter
    echo "turn=$n"; echo "expect=$out"
    tok="turn-$n.md"
    # The composer: from the last line that starts with a prompt marker to the bottom of the screen
    # (claude "❯", padded with a no-break space; codex "›"). The transcript above echoes a submitted
    # turn with the same marker and is left out. Fails when no marker is visible, or when the CLI's
    # status hint is not below it: a prompt drawn over the composer hides that hint, and the last
    # marker is then the echoed turn.
    composer() {
      local box
      box=$(screen | awk -v nbsp=$'\xc2\xa0' '{ line = $0; gsub(nbsp, " ", line) }
        line ~ /^[[:space:]]*(❯|›)/ { box = ""; found = 1 } found { box = box line "\n" } END { printf "%s", box; exit !found }') || return 1
      grep -qE "$READY" <<<"$box" || return 1
      printf '%s\n' "$box"
    }
    # Still typed in (claude may show a long text as "[Pasted text #1]"). A here-string, not a pipe:
    # under pipefail, grep -q quitting early would SIGPIPE composer and turn a match into a miss.
    in_composer() { local box; box=$(composer) || return 1; grep -qF -e "$tok" -e '[Pasted text' <<<"$box"; }
    # Started: a busy hint that was not there before this turn was typed, or the turn left the
    # composer: its file name shows on screen or in the 60 lines of scrollback above it (transcript
    # or queue) but no longer in the composer.
    started() {
      if [ "$was_busy" = 0 ] && busy; then return 0; fi
      composer >/dev/null && ! in_composer && grep -qF "$tok" <<<"$(cap 60)"
    }
    resent=0
    for i in $(seq "${timeout:-20}"); do
      sleep 1
      need_alive "not running"
      started && exit 0
      # Only the composer counts: Enter on a prompt that opened after the turn was submitted would answer it.
      if [ $resent = 0 ] && [ "$i" -ge 2 ] && in_composer; then
        echo ">> turn $n is still in the composer; pressing Enter once more" >&2
        tmux send-keys -t "=$sess:" Enter; resent=1
      fi
    done
    last_lines >&2
    echo ">> turn $n has not started after ${timeout:-20}s; attach to inspect before sending it again: $0 attach --task-root $root --repo $repo" >&2
    exit 5;;
  wait)
    [ -n "$turn" ] || usage
    need_tmux
    f="$state/turn-$turn.md"; end=$((SECONDS + ${timeout:-1800}))
    while :; do
      if [ -f "$f" ] && tail -n 1 "$f" | grep -q '<!-- done -->'; then cat "$f"; exit 0; fi
      need_alive "is gone"
      [ $SECONDS -lt $end ] || { echo "timeout after ${timeout:-1800}s; last pane lines:" >&2; last_lines; exit 4; }
      sleep 5
    done;;
  attach) need_tmux; exec tmux attach -t "=$sess";;
  stop) need_tmux; tmux kill-session -t "=$sess" && echo "stopped $sess";;
  *) usage;;
esac
