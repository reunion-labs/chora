import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from './shell.js';

const script = path.join(process.cwd(), 'skills/chora/references/repo-session-examples/scripts/repo-session.sh');
const hasTmux = run('tmux', ['-V'], { allowFailure: true }).status === 0;
let base: string;
let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  // A short name, and a window widened after `start` (see `sh`): the script opens the stub's screen 200 columns wide, and
  // the instruction that send appends names the turn file by its full path, which wraps inside the name the script
  // looks for when the temporary directory is long (a resolved macOS TMPDIR is about 50 characters).
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-'));
  root = path.join(base, 'task');
  await fs.mkdir(path.join(root, 'repos/group/repo-a'), { recursive: true });
  await fs.mkdir(path.join(root, 'context'));
  await fs.writeFile(path.join(root, 'context/manifest.yaml'), 'task:\n  id: t0000001\n');
  // A private tmux server keeps the tests away from the caller's sessions.
  await fs.mkdir(path.join(base, 'tmux'));
  env = { TMUX_TMPDIR: path.join(base, 'tmux'), TMUX: '' };
});
afterEach(async () => {
  if (hasTmux) run('tmux', ['kill-server'], { env, allowFailure: true });
  await fs.rm(base, { recursive: true, force: true });
});

const WIDE_COLUMNS = '600';
const sh = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
  const result = run('bash', [script, ...args], { cwd: base, env: { ...env, ...extra }, allowFailure: true, timeoutMs: 60000 });
  // A started session gets a wide window, so no line of the stub's screen wraps whatever the length of TMPDIR.
  if (args[0] === 'start' && result.status === 0) run('tmux', ['resize-window', '-t', `=${SESSION}:`, '-x', WIDE_COLUMNS], { env, allowFailure: true });
  return result;
};

it('is a syntactically valid executable bash script', async () => {
  expect((await fs.stat(script)).mode & 0o111).not.toBe(0);
  expect((await fs.readFile(script, 'utf8')).startsWith('#!/usr/bin/env bash\n')).toBe(true);
  expect(run('bash', ['-n', script], { cwd: base }).status).toBe(0);
});

describe('repo-session.sh without a session', () => {
  it('rejects bad usage with exit 2', () => {
    for (const args of [
      [], ['list'], ['start', '--bogus', 'x'], ['start', '--task-root'], ['list', '--task-root', path.join(base, 'nope')],
      ['start', '--task-root', root], ['start', '--task-root', root, '--repo', 'repos/group/repo-a'],
      ['start', '--task-root', root, '--repo', 'repos/group/repo-a', '--agent', 'gemini'],
      ['frob', '--task-root', root, '--repo', 'repos/group/repo-a']
    ]) {
      const result = sh(args);
      expect(result.status, args.join(' ')).toBe(2);
      expect(result.stderr).toContain('Usage:');
    }
  });

  it('reports a missing tmux with exit 1 once the arguments are valid', async () => {
    // A PATH that holds bash and coreutils but no tmux, so this also runs where tmux is installed.
    const bin = path.join(base, 'notmux');
    await fs.mkdir(bin);
    for (const tool of ['bash', 'env', 'sed', 'head', 'tr', 'cut', 'basename', 'dirname', 'md5sum', 'grep', 'ls', 'cat', 'seq', 'sleep', 'date', 'mkdir', 'mv']) {
      const found = run('sh', ['-c', `command -v ${tool}`], { allowFailure: true }).stdout.trim();
      if (found) await fs.symlink(found, path.join(bin, tool));
    }
    const noTmux = { PATH: bin };
    const list = run(path.join(bin, 'bash'), [script, 'list', '--task-root', root], { cwd: base, env: { ...env, ...noTmux }, allowFailure: true });
    expect(list.status).toBe(1);
    expect(list.stderr).toContain('tmux not found');
    const usage = run(path.join(bin, 'bash'), [script, 'start', '--task-root', root], { cwd: base, env: { ...env, ...noTmux }, allowFailure: true });
    expect(usage.status).toBe(2);
  });

  it.skipIf(!hasTmux)('lists nothing before any session is started', () => {
    const result = sh(['list', '--task-root', root]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('(no tmux sessions for task t0000001)');
  });

  it.skipIf(!hasTmux)('reports a missing session with exit 3 for send and wait', () => {
    const repo = 'repos/group/repo-a';
    expect(sh(['send', '--task-root', root, '--repo', repo, '--message', 'hi']).status).toBe(3);
    const waited = sh(['wait', '--task-root', root, '--repo', repo, '--turn', '1', '--timeout', '5']);
    expect(waited.status).toBe(3);
    expect(waited.stderr).toContain('is gone');
  });

  it.skipIf(!hasTmux)('rejects a missing repository directory with exit 1', () => {
    expect(sh(['send', '--task-root', root, '--repo', 'repos/group/missing', '--message', 'x']).status).toBe(1);
  });
});


// A stand-in for Claude Code 2.1.305 (installed as claude) and Codex (installed as codex)
// that draws the screens repo-session.sh reads. It is configured by stub.conf beside it:
// the private tmux server keeps the environment of its first start, so variables passed
// to a later start would never reach the stub. Modelled Claude behaviour:
// - confirm prompts list "No" first with the focus on it and no numbers; the selected row
//   starts with "❯ " and the others with two spaces; keys pressed in the first DROP_MS
//   after a prompt opens are dropped (150ms in Claude); a new prompt clears the screen,
//   which tmux scrolls into the history, so answered prompts linger above the screen;
// - the empty composer is "❯" plus a no-break space between two rules, above the status
//   line "⏵⏵ bypass permissions on (shift+tab to cycle)";
// - a submitted message is shown as "❯ <text>" above the composer (ECHO=0 hides it); BUSY
//   adds a busy line, PASTE shows the text as "[Pasted text #1 +1 lines]", SWALLOW drops
//   the first Enter and IGNORE_ENTER every Enter; CRASH exits on the first submission and
//   EXIT_AT_START at once; DIALOGS lists the prompts shown before the composer;
// - BUSY_AT_START draws the busy line of a previous turn that is still replying from the
//   start; it stays after a submission (a message sent meanwhile is echoed like any other);
// - NOTICE opens a "Press Enter to continue" prompt without a prompt marker right after a
//   submission that logs every key it receives: NOTICE=1 clears the screen into the history,
//   NOTICE=inplace draws it over the composer and status line, below the echoed message;
// - Ctrl-T opens a permission dialog over the composer that logs every key it receives.
// As codex it draws a "›" composer above "100% context left" (and the codex-trust prompt).
const STUB = String.raw`#!/usr/bin/env bash
here=$(cd "$(dirname "$0")" && pwd); log=$here/stub.log; name=$(basename "$0")
DIALOGS=; DROP_MS=150; SWALLOW=0; IGNORE_ENTER=0; PASTE=0; ECHO=1; BUSY=; BUSY_AT_START=; NOTICE=0; CRASH=0; EXIT_AT_START=0
[ -f "$here/stub.conf" ] && . "$here/stub.conf"
echo "start $name $*" >> "$log"
export LC_ALL=C
stty raw -echo
if [ "$EXIT_AT_START" = 1 ]; then printf 'fatal: stub cannot start: unknown option\r\n'; exit 9; fi
SEL=$'\xe2\x9d\xaf'; NB=$'\xc2\xa0'; RULE=
for _ in $(seq 60); do RULE+=$'\xe2\x94\x80'; done
STATUS=$'  \xe2\x8f\xb5\xe2\x8f\xb5 bypass permissions on (shift+tab to cycle)'
if [ "$name" = codex ]; then SEL=$'\xe2\x80\xba'; NB=' '; STATUS='  100% context left'; fi
now() { local s us; IFS=. read -r s us <<<"$EPOCHREALTIME"; ms=$(( s * 1000 + 10#$us / 1000 )); }

draw_dialog() {
  local i prefix
  printf '\033[2J\033[H%s\r\n\r\n' "$d_title"
  for i in 0 1; do
    prefix='  '; [ "$i" = "$d_sel" ] && prefix="$SEL "
    [ "$d_num" = 1 ] && prefix="$prefix$((i + 1)). "
    if [ "$i" = 0 ]; then printf '%s%s\r\n' "$prefix" "$d_opt0"; else printf '%s%s\r\n' "$prefix" "$d_opt1"; fi
  done
  printf '\r\nEnter to confirm \xc2\xb7 Esc to cancel\r\n'
}
# dialog <name>: shows a prompt focused on its first option; returns 0 when Yes is chosen.
dialog() {
  local k opened
  d_sel=0; d_num=0; d_yes=1
  case $1 in
    trust) d_title="Accessing workspace: $PWD"; d_opt0='No, exit'; d_opt1='Yes, I trust this folder';;
    trust-numbered) d_title="Accessing workspace: $PWD"; d_opt0='Yes, I trust this folder'; d_opt1='No, exit'; d_num=1; d_yes=0;;
    import) d_title='Allow external CLAUDE.md file imports?'; d_opt0='No, disable external imports'; d_opt1='Yes, allow external imports';;
    codex-trust) d_title="You are running Codex in $PWD"; d_opt0='Trust and continue'; d_opt1='Quit'; d_num=1; d_yes=0;;
  esac
  draw_dialog; now; opened=$ms
  while IFS= read -r -N1 k; do
    now
    if [ $(( ms - opened )) -lt "$DROP_MS" ]; then echo "dropped $1" >> "$log"; continue; fi
    case $k in
      $'\e') IFS= read -r -N2 -t 1 k
        case $k in '[B') echo "down $1" >> "$log"; d_sel=1;; '[A') d_sel=0;; esac; draw_dialog;;
      $'\r'|$'\n') if [ "$d_sel" = "$d_yes" ]; then echo "$1=yes" >> "$log"; return 0; fi
        echo "$1=no" >> "$log"; return 1;;
    esac
  done
}
for d in $DIALOGS; do
  dialog "$d" && continue
  case $d in import) ;; *) printf '\r\nstub: declined, exiting\r\n'; exit 1;; esac
done

hist=; line=; busy=$BUSY_AT_START; swallowed=0
# Redraw in place: tmux scrolls a screen cleared from its top-left corner into the history.
draw() {
  local text=$line
  [ "$PASTE" = 1 ] && [ -n "$line" ] && text='[Pasted text #1 +1 lines]'
  printf '\033[H%s' "$hist"
  [ -z "$busy" ] || printf '%s\033[K\r\n' "$busy"
  printf '%s\033[K\r\n%s%s%s\033[K\r\n%s\033[K\r\n%s\033[K\r\n\033[J' "$RULE" "$SEL" "$NB" "$text" "$RULE" "$STATUS"
}
modal() {
  printf '\033[2J\033[HDo you want to make this edit to README.md?\r\n\r\n%s 1. Yes\r\n  2. No, and tell Claude what to do differently\r\n\r\nEsc to cancel\r\n' "$SEL"
  while IFS= read -r -N1 _; do echo "modal key" >> "$log"; done
}
notice() {
  if [ "$NOTICE" = inplace ]; then
    printf '\033[H%s' "$hist"
    [ -z "$busy" ] || printf '%s\033[K\r\n' "$busy"
    printf '%s\033[K\r\n' "$RULE"
  else
    printf '\033[2J\033[H'
    [ -z "$busy" ] || printf '%s\r\n\r\n' "$busy"
  fi
  printf 'The stub needs your attention before it continues.\033[K\r\n\033[K\r\nPress Enter to continue\xe2\x80\xa6\033[K\r\n\033[J'
  while IFS= read -r -N1 _; do echo "notice key" >> "$log"; done
}
submit() {
  local text=$line f
  echo "submit $line" >> "$log"
  if [ "$CRASH" = 1 ] && [ ! -f "$log.crashed" ]; then
    : > "$log.crashed"; printf '\r\nfatal: stub crashed while starting the turn\r\n'; exit 7
  fi
  [ "$PASTE" = 1 ] && text='[Pasted text #1 +1 lines]'
  [ "$ECHO" = 1 ] && hist+="$SEL $text"$'\e[K\r\n'
  [ -z "$BUSY" ] || busy=$BUSY
  f=$(printf '%s' "$line" | sed -n 's/.* to \(\S*turn-[0-9]*\.md\), and make.*/\1/p')
  [ -z "$f" ] || printf 'stub summary\n<!-- done -->\n' > "$f"
  line=; draw
  if [ "$NOTICE" != 0 ]; then notice; fi
}
draw
while IFS= read -r -N1 k; do
  case $k in
    $'\x14') modal;;
    $'\e') IFS= read -r -N2 -t 1 _;;
    $'\r'|$'\n')
      [ -n "$line" ] || continue
      if [ "$IGNORE_ENTER" = 1 ]; then echo "enter ignored" >> "$log"
      elif [ "$SWALLOW" = 1 ] && [ "$swallowed" = 0 ]; then swallowed=1; echo "enter swallowed" >> "$log"
      else submit; fi;;
    *) line+=$k; draw;;
  esac
done
`;

const SESSION = 'chora-t0000001-repo-a';
const REPO = 'repos/group/repo-a';
type StubConf = Partial<Record<'DIALOGS' | 'DROP_MS' | 'SWALLOW' | 'IGNORE_ENTER' | 'PASTE' | 'ECHO' | 'BUSY' | 'BUSY_AT_START' | 'NOTICE' | 'CRASH' | 'EXIT_AT_START', string | number>>;
// The spinner of a previous turn that is still replying after it wrote turn-<n>.md (seen in
// Claude Code 2.1.305): it is on screen before the next turn is typed, so it proves nothing.
const PREVIOUS_BUSY = '✢ Transmuting… (3s · ↓ 200 tokens)';

async function configure(conf: StubConf): Promise<void> {
  await fs.writeFile(path.join(base, 'bin', 'stub.conf'), Object.entries(conf).map(([key, value]) => `${key}='${value}'\n`).join(''));
}

async function stubBin(conf: StubConf = {}): Promise<NodeJS.ProcessEnv> {
  const bin = path.join(base, 'bin');
  await fs.mkdir(bin);
  for (const name of ['claude', 'codex']) {
    await fs.writeFile(path.join(bin, name), STUB, { mode: 0o755 });
  }
  await configure(conf);
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

async function stubLog(): Promise<string[]> {
  const text = await fs.readFile(path.join(base, 'bin', 'stub.log'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean);
}

const sessionJson = async () => JSON.parse(await fs.readFile(path.join(root, 'context/repo-sessions/repo-a/session.json'), 'utf8'));
const common = () => ['--task-root', root, '--repo', REPO];
const tmux = (args: string[]) => run('tmux', args, { env, allowFailure: true });
const visibleScreen = () => tmux(['capture-pane', '-p', '-t', `=${SESSION}:`]).stdout;

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe.skipIf(!hasTmux)('repo-session.sh with a stub client', () => {
  it('runs start, send and wait end to end and numbers turns across restarts', async () => {
    const e = await stubBin();
    const started = sh(['start', ...common(), '--agent', 'claude'], e);
    expect(started.status, started.stderr).toBe(0);
    expect(started.stdout).toContain(`${SESSION} ready`);
    expect(sh(['start', ...common(), '--agent', 'claude'], e).stdout).toContain('already running');
    const session = await sessionJson();
    expect(session).toMatchObject({ agent: 'claude', tmuxSession: SESSION, nextTurn: 1 });
    expect(session.repo).toBe(await fs.realpath(path.join(root, REPO)));
    expect(sh(['list', '--task-root', root]).stdout).toContain(SESSION);
    expect(await stubLog()).toEqual(['start claude --permission-mode bypassPermissions']);

    await fs.mkdir(path.join(root, 'context/briefs'));
    await fs.writeFile(path.join(root, 'context/briefs/repo-a-1.md'), 'do it');
    const sent = sh(['send', ...common(), '--file', path.join(root, 'context/briefs/repo-a-1.md')], e);
    expect(sent.status, sent.stderr).toBe(0);
    expect(sent.stdout).toContain('turn=1');
    expect(sent.stdout).toContain(`expect=${path.join(root, 'context/repo-sessions/repo-a/turn-1.md')}`);
    expect(sent.stderr).toBe('');
    const waited = sh(['wait', ...common(), '--turn', '1', '--timeout', '30'], e);
    expect(waited.status, waited.stderr).toBe(0);
    expect(waited.stdout).toContain('stub summary');
    const second = sh(['send', ...common(), '--message', 'rework\nplease'], e);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain('turn=2');
    expect(sh(['wait', ...common(), '--turn', '2', '--timeout', '30'], e).status).toBe(0);
    expect((await stubLog()).filter((entry) => entry.startsWith('submit '))).toEqual([
      expect.stringMatching(/^submit Please read and carry out .*context\/briefs\/repo-a-1\.md When finished.*turn-1\.md, and make the last line <!-- done -->\.$/),
      // tr turns the here-string's trailing newline into a second space.
      expect.stringMatching(/^submit rework please {2}When finished.*turn-2\.md/)
    ]);

    expect(sh(['stop', ...common()]).stdout).toContain(`stopped ${SESSION}`);
    expect(sh(['wait', ...common(), '--turn', '3', '--timeout', '5']).status).toBe(3);
    expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
    expect((await sessionJson()).nextTurn).toBe(3);
  }, 60000);

  it('refuses claude first-run prompts without --trust and answers the trust and import prompts with --trust', async () => {
    const e = await stubBin({ DIALOGS: 'trust import' });
    const refused = sh(['start', ...common(), '--agent', 'claude'], e);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain('Yes, I trust this folder');
    expect(refused.stderr).toContain('first-run prompt detected');
    sh(['stop', ...common()]);

    await configure({ DIALOGS: 'import' });
    const importRefused = sh(['start', ...common(), '--agent', 'claude'], e);
    expect(importRefused.status).toBe(1);
    expect(importRefused.stdout).toContain('Allow external CLAUDE.md file imports?');
    expect(importRefused.stderr).toContain('first-run prompt detected');
    sh(['stop', ...common()]);
    // Neither prompt was answered for the caller.
    expect((await stubLog()).filter((entry) => /=(yes|no)$/.test(entry) || entry.startsWith('down '))).toEqual([]);

    await configure({ DIALOGS: 'trust import' });
    const trusted = sh(['start', ...common(), '--agent', 'claude', '--trust'], e);
    expect(trusted.status, trusted.stderr).toBe(0);
    expect(trusted.stdout).toContain(`${SESSION} ready`);
    expect((await stubLog()).filter((entry) => /=(yes|no)$/.test(entry) || entry.startsWith('down '))).toEqual([
      'down trust', 'trust=yes', 'down import', 'import=yes'
    ]);
    // The answered trust prompt, focused on Yes, lingers in the history above the screen;
    // reading only the visible screen keeps it from answering the import prompt.
    const history = tmux(['capture-pane', '-p', '-t', `=${SESSION}:`, '-S', '-200']).stdout;
    expect(history).toContain('❯ Yes, I trust this folder');
    expect(visibleScreen()).not.toContain('Yes, I trust this folder');
  }, 60000);

  it('presses Enter only once Yes is highlighted, when the prompt drops the first keys or already focuses Yes', async () => {
    // A prompt that drops keys for 2.5s loses the first Down; Enter must wait for the highlight.
    const e = await stubBin({ DIALOGS: 'import', DROP_MS: 2500 });
    const started = sh(['start', ...common(), '--agent', 'claude', '--trust'], e);
    expect(started.status, started.stderr).toBe(0);
    const log = await stubLog();
    expect(log).toContain('dropped import');
    expect(log.filter((entry) => entry === 'down import' || /^import=/.test(entry))).toEqual(['down import', 'import=yes']);
    sh(['stop', ...common()]);

    await fs.rm(path.join(base, 'bin', 'stub.log'));
    await configure({ DIALOGS: 'trust-numbered' });
    const numbered = sh(['start', ...common(), '--agent', 'claude', '--trust'], e);
    expect(numbered.status, numbered.stderr).toBe(0);
    // "❯ 1. Yes, I trust this folder" is already selected: Enter without moving.
    expect((await stubLog()).filter((entry) => entry.startsWith('down ') || entry.includes('='))).toEqual(['trust-numbered=yes']);
  }, 60000);

  it('answers the codex trust prompt and confirms a turn from its Working hint', async () => {
    const e = await stubBin({ DIALOGS: 'codex-trust', ECHO: 0, BUSY: '• Working (5s • esc to interrupt)' });
    const started = sh(['start', ...common(), '--agent', 'codex', '--trust'], e);
    expect(started.status, started.stderr).toBe(0);
    const repoAbs = await fs.realpath(path.join(root, REPO));
    expect(await stubLog()).toEqual([
      `start codex --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust -c check_for_update_on_startup=false -c projects."${repoAbs}".trust_level="trusted"`,
      'codex-trust=yes'
    ]);
    const sent = sh(['send', ...common(), '--message', 'hi'], e);
    expect(sent.status, sent.stderr).toBe(0);
    expect(sent.stdout).toContain('turn=1');
    expect(sent.stderr).toBe('');
    expect(visibleScreen()).not.toContain('turn-1.md');
    expect(sh(['wait', ...common(), '--turn', '1', '--timeout', '30'], e).status).toBe(0);
  }, 60000);

  it('presses Enter once more for a turn still in the composer and confirms it from the empty composer below it', async () => {
    const e = await stubBin({ SWALLOW: 1 });
    expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
    const sent = sh(['send', ...common(), '--message', 'swallowed once'], e);
    expect(sent.status, sent.stderr).toBe(0);
    expect(sent.stdout).toContain('turn=1');
    expect(sent.stderr.match(/still in the composer/g)).toEqual(['still in the composer']);
    expect(sent.stderr).toContain('turn 1 is still in the composer; pressing Enter once more');
    expect((await stubLog()).slice(1).map((entry) => entry.split(' ')[0])).toEqual(['enter', 'submit']);
    expect(sh(['wait', ...common(), '--turn', '1', '--timeout', '30'], e).status).toBe(0);
  }, 60000);

  it('presses Enter once more for a pasted text and confirms the turn from claude\'s busy line', async () => {
    const e = await stubBin({ PASTE: 1, SWALLOW: 1, BUSY: '✽ Doing… (2m 28s · ↓ 1.2k tokens)' });
    expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
    const sent = sh(['send', ...common(), '--message', 'a long brief'], e);
    expect(sent.status, sent.stderr).toBe(0);
    expect(sent.stderr).toContain('turn 1 is still in the composer; pressing Enter once more');
    // The turn file name never reaches the screen: only the busy line confirms the start.
    const screen = visibleScreen();
    expect(screen).toContain('❯ [Pasted text #1 +1 lines]');
    expect(screen).toContain('✽ Doing… (2m 28s');
    expect(screen).not.toContain('turn-1.md');
    expect(sh(['wait', ...common(), '--turn', '1', '--timeout', '30'], e).status).toBe(0);
  }, 60000);

  describe('while the previous turn is still busy', () => {
    // claude's empty composer is "❯" plus a no-break space, which trim() removes as well.
    const emptyComposer = (screen: string) => screen.split('\n').some((line) => line.trim() === '❯');

    it('confirms a turn from the cleared composer and its file name in the transcript, not from the old busy line', async () => {
      const e = await stubBin({ BUSY_AT_START: PREVIOUS_BUSY });
      expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
      expect(visibleScreen()).toContain(PREVIOUS_BUSY);
      const sent = sh(['send', ...common(), '--message', 'next'], e);
      expect(sent.status, sent.stderr).toBe(0);
      expect(sent.stdout).toContain('turn=1');
      expect(sent.stderr).toBe('');
      expect((await stubLog()).slice(1)).toEqual([expect.stringMatching(/^submit next {2}When finished.*turn-1\.md/)]);
      // The evidence: the turn echoed above the old busy line and an empty composer below it.
      const screen = visibleScreen();
      expect(screen).toMatch(/^❯ next {2}When finished.*turn-1\.md/m);
      expect(screen).toContain(PREVIOUS_BUSY);
      expect(emptyComposer(screen)).toBe(true);
      expect(sh(['wait', ...common(), '--turn', '1', '--timeout', '30'], e).status).toBe(0);
    }, 60000);

    it('presses Enter once more for a swallowed Enter instead of taking the old busy line as the start', async () => {
      const e = await stubBin({ BUSY_AT_START: PREVIOUS_BUSY, SWALLOW: 1 });
      expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
      const sent = sh(['send', ...common(), '--message', 'swallowed while busy'], e);
      expect(sent.status, sent.stderr).toBe(0);
      expect(sent.stdout).toContain('turn=1');
      expect(sent.stderr.match(/still in the composer/g)).toEqual(['still in the composer']);
      expect(sent.stderr).toContain('turn 1 is still in the composer; pressing Enter once more');
      // send returned only after the second Enter reached the stub and submitted the turn.
      expect((await stubLog()).slice(1)).toEqual(['enter swallowed', expect.stringMatching(/^submit swallowed while busy {2}When finished.*turn-1\.md/)]);
      expect(emptyComposer(visibleScreen())).toBe(true);
      expect(sh(['wait', ...common(), '--turn', '1', '--timeout', '30'], e).status).toBe(0);
    }, 60000);

    it('exits 5 when every Enter is ignored, although a busy line is on screen', async () => {
      const e = await stubBin({ BUSY_AT_START: PREVIOUS_BUSY, IGNORE_ENTER: 1 });
      expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
      const sent = sh(['send', ...common(), '--message', 'never submitted', '--timeout', '3'], e);
      expect(sent.status).toBe(5);
      expect(sent.stdout).toContain('turn=1');
      expect(sent.stderr).toContain('turn 1 is still in the composer; pressing Enter once more');
      expect(sent.stderr).toContain('>> turn 1 has not started after 3s; attach to inspect before sending it again');
      expect(sent.stderr).toContain(PREVIOUS_BUSY);
      expect((await stubLog()).slice(1)).toEqual(['enter ignored', 'enter ignored']);
      expect((await sessionJson()).nextTurn).toBe(2);
    }, 60000);

    it('exits 5 for a submitted turn that the CLI does not echo: the screen shows no evidence', async () => {
      const e = await stubBin({ BUSY_AT_START: PREVIOUS_BUSY, ECHO: 0 });
      expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
      const sent = sh(['send', ...common(), '--message', 'not echoed', '--timeout', '3'], e);
      expect(sent.status).toBe(5);
      expect(sent.stdout).toContain('turn=1');
      expect(sent.stderr).not.toContain('still in the composer');
      expect(sent.stderr).toContain('>> turn 1 has not started after 3s; attach to inspect before sending it again');
      // The stub did take the turn, but neither the screen nor its history names the turn file.
      expect((await stubLog()).slice(1)).toEqual([expect.stringMatching(/^submit not echoed /)]);
      const history = tmux(['capture-pane', '-p', '-t', `=${SESSION}:`, '-S', '-60']).stdout;
      expect(history).not.toContain('turn-1.md');
      expect(history).toContain(PREVIOUS_BUSY);
      expect(emptyComposer(history)).toBe(true);
    }, 60000);

    it('presses nothing into a prompt without a marker that opened after the submission and exits 5', async () => {
      const e = await stubBin({ BUSY_AT_START: PREVIOUS_BUSY, NOTICE: 1 });
      expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
      const sent = sh(['send', ...common(), '--message', 'then a notice', '--timeout', '3'], e);
      expect(sent.status).toBe(5);
      expect(sent.stdout).toContain('turn=1');
      expect(sent.stderr).not.toContain('still in the composer');
      expect(sent.stderr).toContain('>> turn 1 has not started after 3s; attach to inspect before sending it again');
      expect(sent.stderr).toContain('Press Enter to continue');
      // The scene: the turn file name is in the history above the notice, the old busy line is
      // on screen and no line of the screen starts with a prompt marker.
      const history = tmux(['capture-pane', '-p', '-t', `=${SESSION}:`, '-S', '-60']).stdout;
      expect(history).toMatch(/^❯ then a notice {2}When finished.*turn-1\.md/m);
      const screen = visibleScreen();
      expect(screen).toContain('Press Enter to continue');
      expect(screen).toContain(PREVIOUS_BUSY);
      expect(screen).not.toMatch(/^\s*[❯›]/m);
      // The notice received no key: send never pressed Enter outside the composer.
      expect((await stubLog()).slice(1)).toEqual([expect.stringMatching(/^submit then a notice /)]);
    }, 60000);
  });

  it('presses nothing into a prompt drawn over the composer below the echoed turn and exits 5', async () => {
    const e = await stubBin({ NOTICE: 'inplace' });
    expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
    const sent = sh(['send', ...common(), '--message', 'in place', '--timeout', '3'], e);
    expect(sent.status).toBe(5);
    expect(sent.stdout).toContain('turn=1');
    expect(sent.stderr).not.toContain('still in the composer');
    expect(sent.stderr).toContain('>> turn 1 has not started after 3s; attach to inspect before sending it again');
    // The scene: the last line with a prompt marker is the echoed turn, which names the turn
    // file, and the prompt below it has replaced the composer and hidden the status line.
    const screen = visibleScreen();
    const markerLines = screen.split('\n').filter((line) => /^\s*[❯›]/.test(line));
    expect(markerLines).toEqual([expect.stringMatching(/^❯ in place {2}When finished.*turn-1\.md/)]);
    expect(screen).toContain('Press Enter to continue');
    expect(screen).not.toContain('bypass permissions on');
    // The prompt received no key: that echoed line was not taken for the composer.
    expect((await stubLog()).slice(1)).toEqual([expect.stringMatching(/^submit in place /)]);
  }, 60000);

  it('sends nothing while a dialog covers the composer: exit 5 and nextTurn unchanged', async () => {
    const e = await stubBin();
    expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
    tmux(['send-keys', '-t', `=${SESSION}:`, 'C-t']);
    await until(() => visibleScreen().includes('Do you want to make this edit'), 'the permission dialog');
    const refused = sh(['send', ...common(), '--message', 'hi'], e);
    expect(refused.status).toBe(5);
    expect(refused.stdout).toBe('');
    expect(refused.stderr).toContain('Do you want to make this edit to README.md?');
    expect(refused.stderr).toContain(`>> ${SESSION} is not at its composer (a dialog may be open); nothing was sent.`);
    expect((await sessionJson()).nextTurn).toBe(1);
    const log = await stubLog();
    expect(log.filter((entry) => entry === 'modal key' || entry.startsWith('submit '))).toEqual([]);
  }, 60000);

  it('exits 5 after printing the turn when the session never starts it', async () => {
    const e = await stubBin({ IGNORE_ENTER: 1 });
    expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
    const sent = sh(['send', ...common(), '--message', 'hi', '--timeout', '3'], e);
    expect(sent.status).toBe(5);
    expect(sent.stdout).toContain('turn=1');
    expect(sent.stdout).toContain('expect=');
    expect(sent.stderr).toContain('turn 1 is still in the composer; pressing Enter once more');
    expect(sent.stderr).toContain('>> turn 1 has not started after 3s; attach to inspect before sending it again');
    expect(sent.stderr).toContain('bypass permissions on');
    expect((await stubLog()).filter((entry) => entry === 'enter ignored')).toHaveLength(2);
    // The turn number is spent: the text was typed into the composer.
    expect((await sessionJson()).nextTurn).toBe(2);
  }, 60000);

  it('keeps the last screen of a CLI that exited: send and wait exit 3, list marks it, start replaces it', async () => {
    const e = await stubBin({ CRASH: 1 });
    expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
    const sent = sh(['send', ...common(), '--message', 'boom'], e);
    expect(sent.status).toBe(3);
    expect(sent.stdout).toContain('turn=1');
    const exited = `session ${SESSION} exited; last pane lines (attach to inspect, stop to clean up):`;
    expect(sent.stderr).toContain(exited);
    expect(sent.stderr).toContain('fatal: stub crashed while starting the turn');

    const waited = sh(['wait', ...common(), '--turn', '1', '--timeout', '30'], e);
    expect(waited.status).toBe(3);
    expect(waited.stderr).toContain(exited);
    expect(waited.stderr).toContain('fatal: stub crashed while starting the turn');
    const again = sh(['send', ...common(), '--message', 'again'], e);
    expect(again.status).toBe(3);
    expect(again.stdout).toBe('');
    expect(again.stderr).toContain(exited);
    expect((await sessionJson()).nextTurn).toBe(2);
    expect(sh(['list', '--task-root', root]).stdout).toContain(`${SESSION} (exited)`);

    const restarted = sh(['start', ...common(), '--agent', 'claude'], e);
    expect(restarted.status, restarted.stderr).toBe(0);
    expect(restarted.stdout).toContain(`replacing exited session ${SESSION}`);
    expect(restarted.stdout).toContain(`${SESSION} ready`);
    expect(sh(['list', '--task-root', root]).stdout).not.toContain('(exited)');
    const resent = sh(['send', ...common(), '--message', 'again'], e);
    expect(resent.status, resent.stderr).toBe(0);
    expect(resent.stdout).toContain('turn=2');
    expect(sh(['wait', ...common(), '--turn', '2', '--timeout', '30'], e).status).toBe(0);
  }, 60000);

  it('reports a CLI that exits during startup with its last screen and replaces that session on the next start', async () => {
    const e = await stubBin({ EXIT_AT_START: 1 });
    const failed = sh(['start', ...common(), '--agent', 'claude'], e);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('session exited during startup; last pane lines (attach to inspect):');
    expect(failed.stderr).toContain('fatal: stub cannot start: unknown option');
    expect(sh(['list', '--task-root', root]).stdout).toContain(`${SESSION} (exited)`);

    await configure({});
    const replaced = sh(['start', ...common(), '--agent', 'claude'], e);
    expect(replaced.status, replaced.stderr).toBe(0);
    expect(replaced.stdout).toContain(`replacing exited session ${SESSION}`);
    expect(replaced.stdout).toContain(`${SESSION} ready`);
  }, 60000);

  it('times out wait with exit 4 and the last screen, and keeps waiting without --timeout', async () => {
    const e = await stubBin();
    expect(sh(['start', ...common(), '--agent', 'claude'], e).status).toBe(0);
    const timedOut = sh(['wait', ...common(), '--turn', '7', '--timeout', '1'], e);
    expect(timedOut.status).toBe(4);
    expect(timedOut.stderr).toContain('timeout after 1s; last pane lines:');
    expect(timedOut.stdout).toContain('bypass permissions on');
    // The default timeout (1800s) is still running when the caller gives up after 2s.
    const waiting = run('bash', [script, 'wait', ...common(), '--turn', '7'], { cwd: base, env: { ...env, ...e }, allowFailure: true, timeoutMs: 2000 });
    expect(waiting.status).toBe(124);
    expect(waiting.stderr).not.toMatch(/timeout after \d+s; last pane lines/);
  }, 60000);
});
