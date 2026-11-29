import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { expandBusinessSelection, readBusinessRegistry, writeBusinessRegistry } from './business.js';
import { initRoot } from './init.js';
import { rootPaths } from './paths.js';
import { writeRegistry } from './registry.js';

async function makeRootWithRepos(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-business-root-'));
  await initRoot(root);
  await writeRegistry(root, {
    repos: {
      gateway_app: {
        git_url: 'git@example.test/gateway_app.git',
        source_preference: 'git-url-first',
        base_ref: 'main',
        read_only: false
      },
      web_ssr_app: {
        git_url: 'git@example.test/web_ssr_app.git',
        source_preference: 'git-url-first',
        base_ref: 'main',
        read_only: false
      },
      service_api: {
        git_url: 'git@example.test/service_api.git',
        source_preference: 'git-url-first',
        base_ref: 'main',
        read_only: false
      },
      extra_repo: {
        git_url: 'git@example.test/extra_repo.git',
        source_preference: 'git-url-first',
        base_ref: 'main',
        read_only: false
      }
    }
  });
  return root;
}

describe('business registry', () => {
  it('rejects strict business registry schema drift', async () => {
    const root = await makeRootWithRepos();
    await fs.writeFile(
      rootPaths(root).businesses,
      `businesses:
  webapp:
    repos:
      gateway_app:
        checkout:
          type: full
        unexpected: true
`
    );

    await expect(readBusinessRegistry(root)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Business registry schema validation failed.'
    });

    await fs.writeFile(
      rootPaths(root).businesses,
      `businesses:
  ../bad:
    repos:
      gateway_app:
        checkout:
          type: full
`
    );
    await expect(readBusinessRegistry(root)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Business registry contains an invalid business name.'
    });

    await fs.writeFile(
      rootPaths(root).businesses,
      `businesses:
  webapp:
    repos:
      ../bad:
        checkout:
          type: full
`
    );
    await expect(readBusinessRegistry(root)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: 'Business registry contains an invalid repo name.'
    });

    await expect(
      writeBusinessRegistry(root, {
        businesses: {
          webapp: {
            repos: {
              gateway_app: { checkout: { type: 'full' } }
            }
          }
        }
      })
    ).resolves.toBeUndefined();
  });

  it('does not read business registry when no business is selected', async () => {
    const root = await makeRootWithRepos();
    await fs.writeFile(rootPaths(root).businesses, 'businesses:\n  webapp:\n    unexpected: true\n');

    await expect(expandBusinessSelection(root, [], [], ['extra_repo'])).resolves.toEqual({
      businesses: [],
      businessRepoSelections: [],
      selections: [{ repo: 'extra_repo', checkout: { type: 'full' }, businesses: [] }]
    });
  });
});
