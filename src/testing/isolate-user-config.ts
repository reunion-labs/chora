// A vitest `setupFiles` entry shared by every package's tests (the core and every package built on it): every test
// file runs without the caller's session environment (`isolateSessionEnvironment`: proxy variables, SSH/Orca/cmux
// session variables, injected Git configuration, leftover product variables) and with the user config directory in its
// own empty temporary directory (`isolateUserConfig`), so none reads the real `hooks.json` or `launch.yaml` of the
// machine it runs on. `TMPDIR` is first resolved through `realpath` (`isolateTemporaryDirectory`), so a `TMPDIR` behind
// a symlink does not make a test's paths differ from the ones Git and child processes report. All three are undone in
// vitest's `afterAll` of the test file, and the config directory is removed there. `process.once('exit')` would not
// do: vitest runs a file in a worker that is not always ended through a normal process exit, so the directories
// would pile up. This file is vitest-specific by nature (it is only ever named in
// `setupFiles`); the published `testing` subpath (`./index.ts`) stays free of any test framework and exposes the
// three functions for other runners.
import { afterAll } from 'vitest';
import { isolateSessionEnvironment, isolateTemporaryDirectory, isolateUserConfig } from './index.js';

// The session variables go first: they include the config-home variable the last call sets. The temporary directory
// is resolved before the config directory is created in it.
// A package whose tests run with an identity of another name lists that identity's environment prefixes, comma
// separated, in `ISOLATE_EXTRA_ENV_PREFIXES` (the `test.env` of its vitest config); the core's own tests need none.
const extraPrefixes = (process.env.ISOLATE_EXTRA_ENV_PREFIXES ?? '').split(',').filter((prefix) => prefix !== '');
const restoreSession = isolateSessionEnvironment(extraPrefixes);
const restoreTemporary = isolateTemporaryDirectory();
const restoreConfig = isolateUserConfig(extraPrefixes);
afterAll(() => {
  restoreConfig();
  restoreTemporary();
  restoreSession();
});
