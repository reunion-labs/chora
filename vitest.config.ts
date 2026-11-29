import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Every test file runs without the caller's proxy, injected Git config and leftover product variables, and with its
    // own empty user config directory (never the real ~/.config or global Hooks): the shared setup file.
    setupFiles: [fileURLToPath(new URL('./src/testing/isolate-user-config.ts', import.meta.url))],
    include: ['src/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    // Lifecycle integration files create many temporary Git repositories and
    // subprocesses. Capping file workers prevents I/O contention from turning
    // deterministic Git operations into publish-gate timeouts.
    minWorkers: 1,
    maxWorkers: 2,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/types.ts'],
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100
      }
    }
  }
});
