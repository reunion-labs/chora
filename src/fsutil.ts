import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

export async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

export async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  if (!(await exists(filePath))) {
    return fallback;
  }
  return JSON.parse(await fs.readFile(filePath, 'utf8')) as T;
}

// Replace the target atomically: readers (including another CLI process
// creating a task concurrently) only ever observe the complete old or new
// file, never a truncated/partially written one.
export async function atomicWrite(filePath: string, content: string): Promise<void> {
  await ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(tmp, content);
    await fs.rename(tmp, filePath);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeJson(filePath: string, value: unknown): Promise<void> {
  await atomicWrite(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readYaml<T>(filePath: string, fallback: T): Promise<T> {
  if (!(await exists(filePath))) {
    return fallback;
  }
  const parsed = YAML.parse(await fs.readFile(filePath, 'utf8'));
  return (parsed ?? fallback) as T;
}

export async function writeYaml(filePath: string, value: unknown): Promise<void> {
  await atomicWrite(filePath, YAML.stringify(value, { lineWidth: 0 }));
}

// Calls sharing `seen` count a file with several hard links once.
export async function dirSize(dir: string, seen?: Set<string>): Promise<number> {
  if (!(await exists(dir))) {
    return 0;
  }
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory()) {
    if (seen) {
      const key = `${stat.dev}:${stat.ino}`;
      if (seen.has(key)) {
        return 0;
      }
      seen.add(key);
    }
    return stat.size;
  }
  let total = 0;
  for (const entry of await fs.readdir(dir)) {
    total += await dirSize(path.join(dir, entry), seen);
  }
  return total;
}

export async function copyInto(src: string, dest: string): Promise<void> {
  await ensureDir(path.dirname(dest));
  await fs.cp(src, dest, { recursive: true, force: true, errorOnExist: false });
}

export async function removePath(target: string): Promise<void> {
  await fs.rm(target, { recursive: true, force: true });
}

// fs.rm cannot unlink entries of a directory without write permission, and fs.cp
// keeps such modes in the copies chora stages. Only for trees that are being
// discarded anyway: make every directory writable, then remove again.
export async function removeTree(target: string): Promise<void> {
  try {
    await removePath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') {
      throw error;
    }
    await makeDirectoriesWritable(target);
    await removePath(target);
  }
}

async function makeDirectoriesWritable(target: string): Promise<void> {
  const stat = await fs.lstat(target);
  if (!stat.isDirectory()) {
    return;
  }
  await fs.chmod(target, (stat.mode & 0o7777) | 0o700);
  for (const entry of await fs.readdir(target)) {
    await makeDirectoriesWritable(path.join(target, entry));
  }
}
