## Summary

<!-- What changes and why. Link the related issue. -->

## Validation

- [ ] `pnpm validate` passes (typecheck, docs and name check, skill, changelog, tests, 100% coverage, build)
- [ ] Tests use temporary roots and never touch real user data

## Checklist

- [ ] `CHANGELOG.md` updated under `## Unreleased` (or the change is internal only)
- [ ] `docs/cli-contract.md`, `docs/json-schemas/` and `skills/chora/` updated for behaviour changes
- [ ] Existing flags, JSON shapes and stored data stay compatible, or the break is explained below
- [ ] Any new `c8 ignore` has an inline comment and a justification below

## Compatibility and notes

<!-- Breaking changes, migrations, c8 ignore justifications. -->
