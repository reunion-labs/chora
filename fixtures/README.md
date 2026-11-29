# Fixtures

The CLI generates deterministic local fixture repositories with:

```bash
chora acceptance create log-chain --json
```

Generated fixture sources are written under an isolated acceptance root:

```text
<agent-root>/.chora/acceptance/log-chain-smoke/.chora/fixtures/
```

The fixture task is also created under that isolated root, so fixture repositories do not pollute the default `<agent-root>/.chora/repos.yaml`. Use the `taskRoot` returned by `chora acceptance create log-chain --json` when running or evaluating the fixture.

This directory documents fixture behavior and can host static fixture templates in future versions.
