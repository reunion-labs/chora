#!/bin/sh
# Explicit repo-owned choice; run with cwd=repo. No tool installation or fallback.
set -eu
go version
go mod download
