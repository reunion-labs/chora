#!/bin/sh
# Explicit repo-owned choice; run with cwd=repo. No tool installation or fallback.
set -eu
# Task worktrees share Git hooks and config with their mirror; keep husky out of them.
export HUSKY=0 HUSKY_SKIP_INSTALL=1
node common/scripts/install-run-rush.js install
