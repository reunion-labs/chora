# Chora Acceptance

Read this file only when creating, running or evaluating the built-in acceptance samples.

## Log-chain acceptance sample

Create the built-in log-chain acceptance sample:

```bash
chora acceptance create log-chain --json
```

The sample is created in an isolated acceptance root. It does not write the sample repositories into the default `~/chora/.chora/repos.yaml`.

Use the returned `taskRoot` for the following commands.

Run the acceptance through the Codex or Cursor CLI:

```bash
chora acceptance run <taskRoot> --surface codex --json
chora acceptance run <taskRoot> --surface cursor-cli --json
```

Evaluate the output:

```bash
chora acceptance evaluate <run-dir> --json
```

The sample repositories are `gateway_app`, `web_ssr_app`, `activity_api` and `client_app`. Expected conclusion: the request went from `gateway_app` to the server-side rendering runtime in `web_ssr_app`, which called `activity_api`; because the page configuration is missing, `activity_api` reported `SCHEMA_CONFIG_MISSING` and the rendering runtime fell back to client-side rendering. The root cause is not gateway routing or the client overlay in `client_app`.
