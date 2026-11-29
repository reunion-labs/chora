#!/usr/bin/env node
// The `bin` of the core's own default distribution. A distribution that wraps the
// core has its own bin that establishes its distribution and calls `launch`.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launch } from './launch.js';

/* c8 ignore next 3 -- Direct installed shebang is exercised by subprocess integration tests. */
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await launch();
}
