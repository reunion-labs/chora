# Remote open examples (source checkout only)

`launch-v2.yaml` is strict config accepted by the new CLI after replacing the
host/root and driver script paths. It preserves all existing local v1 options.
It is not installed or activated automatically and is not npm package payload.

Cursor's entry invokes the actual `cursor` executable using an experimental
Remote SSH folder URI. It can only report `accepted-unverified` on a real launch.
The exact URI and native Terminal behavior require installed-version GUI testing.

The other two entries deliberately run a protocol demonstration, not real
CMUX/iTerm2 drivers. Their `driver_options` are literal examples for a future
trusted App driver, not extra core flags or a workflow DSL. To exercise only the
protocol without SSH, GUI, configuration changes or installation, from this repo:

```bash
node examples/remote-open/protocol-demo.mjs < examples/remote-open/request.json
```

The example request is a dry-run, producing `planned`. With `dryRun: false`,
the demo returns `needs-user-action` / `demo-only-install-a-trusted-app-driver`
with exit 0 at the driver boundary; the calling CLI maps it to exit 2 and keeps
the full result under `error.details.result`. No claim about installed App
state or missing registrations is made by the demo.

A production driver replaces this script. It must read exact host + canonical
task-root bindings, refuse ambiguity, perform only permitted operations, then
read back the chosen workspace. CMUX must distinguish native GUI SSH workspaces
from the existing local TUI launcher. iTerm2 must keep Current Profile/Duplicate
semantics and report default-profile Cmd-T unsupported. A driver that reuses a
registration the user made beforehand may reuse only one registered remote folder,
returning `needs-user-action` (`needs-user-registration`) only after confirming it
is missing, and must not substitute a child Git worktree.

See [the protocol, security boundary and GUI gates](../../docs/remote-open.md).
