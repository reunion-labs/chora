#!/usr/bin/env node
// Package postinstall: only a global installation installs the bundled Skill. The
// work is the core module's; a distribution has its own copy of this script that
// establishes the distribution first.
const truthy = new Set(['1', 'true']);

if (!truthy.has((process.env.npm_config_global || '').trim().toLowerCase())) {
  process.exit(0);
}

const { runPostinstall } = await import('../dist/postinstall.js');
process.exitCode = await runPostinstall();
