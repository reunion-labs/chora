// Node's spawn, like execvp, reruns a file the Linux kernel refuses with
// ENOEXEC through /bin/sh. Hooks never get that fallback, so on Linux they
// start only an ELF program that passes the checks binfmt_elf makes before it
// commits to the new image, or a script whose absolute #! interpreter is one.
// macOS starts programs with posix_spawn, which has no such fallback; there the
// check only names a file that is not a Mach-O program. The one ENOEXEC case
// left unchecked is a filesystem that cannot map files.
import fs from 'node:fs/promises';
import os from 'node:os';

export const HOOK_EXECUTABLE_HINT = 'Fix the file named in details.problem: add an absolute #! line naming a native interpreter (#!/bin/sh; interpreter and runner scripts may also use #!/usr/bin/env node) or use a complete build for this platform and CPU; or point the interpreter or runner at a native executable, or disable the Hook, the only fix on an unsupported platform or CPU. Nothing falls back to a shell.';

// ELF class and e_machine for each Linux CPU whose kernel checks are mirrored.
const ELF_TARGETS: Partial<Record<string, { bits: 32 | 64; machine: number }>> = {
  arm: { bits: 32, machine: 40 }, arm64: { bits: 64, machine: 183 }, ia32: { bits: 32, machine: 3 }, ppc64: { bits: 64, machine: 21 },
  riscv64: { bits: 64, machine: 243 }, s390x: { bits: 64, machine: 22 }, x64: { bits: 64, machine: 62 }
};
const PT_INTERP = 3;
const PT_GNU_PROPERTY = 0x6474e553;
const MALFORMED_TABLE = 'an ELF program with a malformed program header table';
const MALFORMED_NOTE = 'an ELF program with a malformed GNU property note';
const TRUNCATED = 'a truncated ELF file';

interface Host { platform: string; arch: string; le: boolean }
interface Program { size: number; read(offset: number, length: number): Promise<Buffer>; close(): Promise<void> }
interface Segment { offset: number; size: number }

function hostProblem(host: Host): string | null {
  if (host.platform === 'darwin' || (host.platform === 'linux' && Object.hasOwn(ELF_TARGETS, host.arch))) return null;
  return `Hooks start programs directly only on macOS and on Linux for ${Object.keys(ELF_TARGETS).join(', ')}, not ${host.platform} ${host.arch}`;
}

function inMemory(contents: Buffer): Program {
  return { size: contents.length, read: async (offset, length) => contents.subarray(offset, offset + length), close: async () => {} };
}

// The kernel starts only regular files (anything else is EACCES). Opening a FIFO
// or device could block or act on it, so neither is opened for reading.
async function openProgram(file: string | Buffer): Promise<Program> {
  if (!(await fs.stat(file)).isFile()) throw new Error('not a regular file');
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('not a regular file');
    return {
      size: stat.size,
      read: async (offset, length) => {
        const buffer = Buffer.alloc(length);
        return buffer.subarray(0, (await handle.read(buffer, 0, length, offset)).bytesRead);
      },
      close: () => handle.close()
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function errorReason(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? (error as Error).message;
}

function fields(le: boolean, wide: boolean) {
  const u16 = (bytes: Buffer, at: number) => le ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at);
  const u32 = (bytes: Buffer, at: number) => le ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
  const word = (bytes: Buffer, at: number) => wide ? Number(le ? bytes.readBigUInt64LE(at) : bytes.readBigUInt64BE(at)) : u32(bytes, at);
  return { u16, u32, word };
}

// `loader` checks a PT_INTERP interpreter, whose own PT_INTERP the kernel ignores.
async function elfProblem(program: Program, head: Buffer, host: Host, loader: boolean): Promise<string | null> {
  const target = ELF_TARGETS[host.arch]!;
  const wide = target.bits === 64;
  if (head.toString('hex', 0, 4) !== '7f454c46') return 'not an ELF executable';
  if (head.length < (wide ? 64 : 52)) return TRUNCATED;
  if (head[5] !== (host.le ? 1 : 2)) return 'an ELF file of the other byte order';
  if (head[4] !== (wide ? 2 : 1)) return `an ELF file that is not ${target.bits}-bit like this Node`;
  const { u16, u32, word } = fields(host.le, wide);
  const type = u16(head, 16);
  const machine = u16(head, 18);
  if (type !== 2 && type !== 3) return 'an ELF file that is not a program';
  if (machine !== target.machine) return `an ELF executable for another CPU (machine ${machine}; this Node is ${host.arch})`;
  if (host.arch === 'arm') {
    if (head[7] === 65) return 'an ARM FDPIC ELF program';
    if ((u32(head, 24) & 3) === 2) return 'an ARM ELF program with a misaligned entry point';
    if (u32(head, 36) >>> 24 === 0) return 'an ARM ELF program for the pre-EABI ABI';
  }
  const entrySize = u16(head, wide ? 54 : 42);
  const tableSize = entrySize * u16(head, wide ? 56 : 44);
  const tableOffset = word(head, wide ? 32 : 28);
  // load_elf_phdrs() refuses an empty table or one larger than the smallest page.
  if (entrySize !== (wide ? 56 : 32) || tableSize === 0 || tableSize > 4096) return MALFORMED_TABLE;
  if (tableOffset + tableSize > program.size) return TRUNCATED;
  const table = await program.read(tableOffset, tableSize);
  let property: Segment | undefined;
  for (let at = 0; at < tableSize; at += entrySize) {
    const segment = { offset: word(table, at + (wide ? 8 : 4)), size: word(table, at + (wide ? 32 : 16)) };
    if (u32(table, at) === PT_GNU_PROPERTY) property = segment;
    else if (u32(table, at) === PT_INTERP && !loader) return interpreterProblem(program, segment, host);
  }
  return property ? propertyProblem(program, property, host, wide) : null;
}

async function interpreterProblem(program: Program, segment: Segment, host: Host): Promise<string | null> {
  if (segment.size < 2 || segment.size > 4096) return 'an ELF program with a malformed interpreter path';
  if (segment.offset + segment.size > program.size) return TRUNCATED;
  const bytes = await program.read(segment.offset, segment.size);
  if (bytes[bytes.length - 1] !== 0) return 'an ELF program with a malformed interpreter path';
  const loaderPath = bytes.subarray(0, bytes.indexOf(0));
  if (loaderPath[0] !== 0x2f) return 'an ELF program whose interpreter path is not absolute';
  let loader: Program | undefined;
  let result: string | null;
  try {
    loader = await openProgram(loaderPath);
    const problem = await elfProblem(loader, await loader.read(0, 64), host, true);
    result = problem && `an ELF program whose interpreter ${loaderPath.toString()} is ${problem}`;
  } catch (error) {
    result = `an ELF program whose interpreter ${loaderPath.toString()} cannot be read (${errorReason(error)})`;
  } finally {
    await loader?.close();
  }
  return result;
}

// parse_elf_properties(); the kernel reads the interpreter's note when there is one.
async function propertyProblem(program: Program, segment: Segment, host: Host, wide: boolean): Promise<string | null> {
  if (segment.size > 1024) return MALFORMED_NOTE;
  const note = await program.read(segment.offset, segment.size);
  if (note.length < 16) return TRUNCATED;
  const { u32 } = fields(host.le, wide);
  if (u32(note, 8) !== 5 || u32(note, 0) !== 4 || note.toString('latin1', 12, 16) !== 'GNU\0' || u32(note, 4) > note.length - 16) return MALFORMED_NOTE;
  const align = wide ? 8 : 4;
  const end = 16 + u32(note, 4);
  let previous = -1;
  for (let at = 16; at < end;) {
    if (end - at < 8) return MALFORMED_NOTE;
    const type = u32(note, at);
    const size = u32(note, at + 4);
    const step = Math.ceil(size / align) * align;
    at += 8;
    if (step > end - at || type <= previous) return MALFORMED_NOTE;
    if (host.arch === 'arm64' && type === 0xc0000000 && size !== 4) return MALFORMED_NOTE;
    previous = type;
    at += step;
  }
  return null;
}

// binfmt_script: the name ends at a space, tab or NUL, or at a newline found
// before any NUL in the first 256 bytes; with no newline it must end within them.
// `end` is the offset just past the name.
function shebangTarget(head: Buffer): { path: Buffer; end: number } | null {
  const buffer = Buffer.alloc(256);
  head.copy(buffer, 0, 0, 256);
  const spaceTab = (at: number) => buffer[at] === 0x20 || buffer[at] === 0x09;
  const nonSpaceTab = (from: number, to: number) => { for (; from <= to; from++) if (!spaceTab(from)) return from; return -1; };
  const terminator = (from: number, to: number) => { for (; from <= to; from++) if (spaceTab(from) || buffer[from] === 0) return from; return -1; };
  let end = -1;
  for (let at = 0; at < 256 && buffer[at] !== 0 && end === -1; at++) if (buffer[at] === 0x0a) end = at;
  if (end === -1) {
    const first = nonSpaceTab(2, 255);
    if (first === -1 || terminator(first, 255) === -1) return null;
    end = 255;
  }
  while (spaceTab(end - 1)) end--;
  const name = nonSpaceTab(2, end);
  if (name === -1 || name === end) return null;
  const separator = terminator(name, end);
  const nameEnd = separator === -1 ? end : separator;
  return { path: buffer.subarray(name, nameEnd), end: nameEnd };
}

async function programProblem(file: string | Buffer, contents: Buffer | undefined, host: Host, interpreter: boolean): Promise<string | null> {
  const name = file.toString();
  let program: Program | undefined;
  let result: string | null;
  try {
    program = contents ? inMemory(contents) : await openProgram(file);
    result = await openedProgramProblem(program, name, host, interpreter);
  } catch (error) {
    result = `${name} cannot be read (${errorReason(error)})`;
  } finally {
    await program?.close();
  }
  return result;
}

async function openedProgramProblem(program: Program, name: string, host: Host, interpreter: boolean): Promise<string | null> {
  const head = await program.read(0, 256);
  // One #! level only (macOS allows no more): the interpreter must be native.
  if (!interpreter && head.toString('latin1', 0, 2) === '#!') {
    const target = shebangTarget(head);
    if (target?.path[0] !== 0x2f) return `${name} has no absolute #! interpreter`;
    // Linux before 5.1 reads 128 bytes and ends the line at the last one, cutting a longer name or refusing it with ENOEXEC.
    if (target.end > 127) return `${name} has a #! interpreter path that does not end within the first 127 bytes`;
    const problem = await programProblem(target.path, undefined, host, true);
    return problem && `${name} uses #!${target.path.toString()}: ${problem}`;
  }
  const problem = host.platform === 'darwin' ? machOProblem(head) : await elfProblem(program, head, host, false);
  return problem && `${name} is ${problem}`;
}

function machOProblem(head: Buffer): string | null {
  return /^(cffaedfe|cefaedfe|feedfacf|feedface|cafebabe|cafebabf)$/.test(head.toString('hex', 0, 4)) ? null : 'not a Mach-O executable';
}

// Judges complete file contents as a native program, without #! handling.
export async function nativeExecutableProblem(contents: Buffer, platform: string = process.platform, arch: string = process.arch, endianness: string = os.endianness()): Promise<string | null> {
  const host = { platform, arch, le: endianness === 'LE' };
  return hostProblem(host) ?? (platform === 'darwin' ? machOProblem(contents) : elfProblem(inMemory(contents), contents, host, false));
}

// `contents` supplies a complete file already read and verified, such as a Hook snapshot.
export async function hookExecutableProblem(file: string, contents?: Buffer): Promise<string | null> {
  const host = { platform: process.platform, arch: process.arch, le: os.endianness() === 'LE' };
  return hostProblem(host) ?? programProblem(file, contents, host, false);
}
