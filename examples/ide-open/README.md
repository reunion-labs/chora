# In-session IDE open examples

Source-repository examples for the third `open` branch:

```bash
chora open task-demo-20260924 --ide cursor --dry-run --json
chora open task-demo-20260924 --ide cursor --json
```

Run on the remote Linux host, from the integrated terminal of a Cursor window
connected over Remote-SSH. Like `examples/remote-open`, these files are
source-repository assets and are not installed by the npm package.

All values are synthetic. The examples demonstrate:

- [`planned-available.json`](planned-available.json) — `--dry-run` with a
  verified channel: one same-uid cursor-server pinned by
  `TERM_PROGRAM_VERSION`, a verified bundled remote-cli, and the planned
  `editor --new-window <canonical-workspace>` argv. Note `logicalTaskRoot`
  uses the `/home/...` alias while `taskRoot` and `workspaceFile` carry the
  canonical realpath; the workspace name contains a space, passed verbatim as
  one argv element.
- [`planned-unavailable.json`](planned-unavailable.json) — `--dry-run` with no
  usable channel (`reason: no-running-server`). A dry run reports `planned`
  with the diagnosis instead of failing; the same state on a real run is a
  `VALIDATION_ERROR` before anything is spawned.
- [`planned-identity-mismatch.json`](planned-identity-mismatch.json) —
  `--dry-run` where the executed remote-cli exits 0 but advertises
  `0.0.0` / `b×40`, different from the pinned install's `3.19.19` /
  `0123…`: `reason: cli-identity-mismatch` and `channel.versionProbe` keeps
  the actual exit code and output tail (a real run fails before `editor`;
  `version-probe-failed` is reserved for probes that themselves fail).
- [`accepted-unverified.json`](accepted-unverified.json) — a real run whose
  request the connected IDE accepted. `status` is only
  `accepted-unverified` and `opened` is always `false`: Cursor's remote-cli
  cannot be read back as a real desktop window open, which stays an explicit
  manual verification item on the user's client.

Every file validates against `docs/json-schemas/open-result.schema.json`
(the `ide` branch of `data.oneOf`). See
[`docs/cli-contract.md`](../../docs/cli-contract.md) for the channel
discovery rules, every diagnostic reason, and failure classification.
