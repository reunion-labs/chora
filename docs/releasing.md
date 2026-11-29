# Releasing

Nothing in this repository publishes automatically. A release happens only when a maintainer starts it. There are two paths:

- **The first release, 0.1.0.** A maintainer publishes it from a maintainer machine, without provenance (see [First release](#first-release)). The `Release` workflow is disabled on GitHub until the setup below exists.
- **Later releases.** They go through the `Release` workflow, which publishes with provenance after a second maintainer approves it. Before the first workflow run, enable it once: create the `npm-publish` environment with required reviewers, add an npm token as its secret `NPM_TOKEN` (or set up npm trusted publishing for this repository and drop the token), and only then enable the workflow. Do not enable or dispatch it before the environment has required reviewers: a missing environment is created on the first run without any approval rule.

## Roles and secrets (workflow releases)

- The `release.yml` workflow runs in the protected GitHub environment `npm-publish`. The environment requires approval from a maintainer before any job in it starts.
- The npm token is stored as the environment secret `NPM_TOKEN`, scoped to publishing this package only; with trusted publishing configured on npm there is no token.
- The workflow publishes with provenance, so it needs `id-token: write` and `package.json` must carry `repository.url` (it must match the GitHub repository that runs the workflow). The URLs name the `reunion-labs/chora` repository; `node scripts/rename.mjs --to <name>` rewrites the package part of `repository.url`, `homepage` and `bugs`, a different organisation would have to be set by hand.
- The CI secret scan runs the gitleaks CLI, pinned to a release and verified against a SHA-256 checksum in `ci.yml`. It replaces `gitleaks/gitleaks-action`, which needs a paid `GITLEAKS_LICENSE` for organisation repositories; no secret or licence is required. To upgrade, change `GITLEAKS_VERSION` and `GITLEAKS_SHA256` together (the checksum comes from the release's `*_checksums.txt`).

## First release

Steps 1 to 3 below are the same. Then, instead of the workflow, a maintainer runs from a clean checkout of the tagged commit, on their own machine and logged in to npm with an account that may publish `@reunion-labs`:

```bash
pnpm install --frozen-lockfile
pnpm validate
npm publish --access public
```

This publish has no provenance attestation, so step 5 skips the `dist.attestations` check. Steps 5 and 6 (verify, GitHub release) apply as written.

## Steps

1. **Version bump pull request.** Move the `## Unreleased` entries in `CHANGELOG.md` under a new `## <version> — <date>` heading and leave an empty `## Unreleased`. Then run `npm version <version> --no-git-tag-version`: its `version` script syncs the bundled skill version, checks that the changelog has the section, and stages both. Merge after CI is green.
2. **Dry run on the merge commit.**

   ```bash
   pnpm install --frozen-lockfile
   pnpm validate
   npm pack --dry-run --json
   ```

   The packed file list must contain only `package.json`, `README.md`, `LICENSE`, `dist/`, `docs/json-schemas/`, `scripts/postinstall.mjs` and `skills/chora/`. CI enforces this.
3. **Tag.** Create and push an annotated tag `v<version>` on the merge commit.
4. **Publish** (workflow releases; the first release uses the section above). Run the `Release` workflow (`workflow_dispatch`) with input `version` (and `npm_tag` for a pre-release). The job runs in the `npm-publish` environment, so nothing starts until a maintainer approves it. After approval it checks that the tag `v<version>` exists and matches `package.json`, runs `pnpm validate` and then `npm publish --provenance --access public`.
5. **Verify.**

   ```bash
   npm view @reunion-labs/chora version dist.tarball
   npm view @reunion-labs/chora@<version> dist.attestations   # provenance present (workflow releases only)
   prefix=$(mktemp -d)
   CHORA_SKIP_AUTO_SKILL_INSTALL=1 npm install -g --prefix "$prefix" @reunion-labs/chora@<version>
   "$prefix/bin/chora" --version
   CHORA_ROOT=$(mktemp -d) "$prefix/bin/chora" init --json
   ```

   `CHORA_SKIP_AUTO_SKILL_INSTALL=1` keeps the smoke install from touching user-global skill directories.
6. **Create the GitHub release** from the tag, with the changelog section as notes.

## Rules

- Do not enable or dispatch `release.yml` until the `npm-publish` environment has required reviewers and a token or trusted publishing is set up.
- Apart from the first release (0.1.0), never publish from a developer machine.
- A bad release is deprecated with `npm deprecate` and fixed forward with a new patch version; do not unpublish except for leaked secrets.
- Pre-releases use a semver prerelease version and a non-default dist-tag (`npm_tag` input); the workflow refuses a pre-release version under `latest`.
