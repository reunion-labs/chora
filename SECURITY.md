# Security Policy

## Supported versions

Chora is pre-1.0. Security fixes are made on the latest released minor version only. Once 1.0 is released, this section will list the supported release lines.

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Older releases | No |

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub Security Advisories: open the repository's **Security** tab and choose **Report a vulnerability**.

Include:

- the affected version (`chora --version`) and platform;
- steps or a minimal repository that reproduces the problem;
- the impact you expect, for example arbitrary command execution, path escape from a task root, or leakage of credentials into logs.

You can expect an acknowledgement within a few working days. Maintainers will work with you on a fix and a coordinated disclosure, and will credit you in the advisory unless you prefer otherwise.

## Scope notes

Chora runs Git and user-configured hooks, terminals and agents with your own privileges. It is not a sandbox. Reports that require an attacker who can already edit your user configuration, hook files or plugin list are generally out of scope; plugins are trusted code and load only when explicitly configured.
