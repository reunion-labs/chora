import { execFileSync } from 'node:child_process';
import { constants, type PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hookExecutableProblem, nativeExecutableProblem } from './hooks-executable.js';

type Order = 'LE' | 'BE';
interface Cpu { arch: string; order: Order; bits: 32 | 64; machine: number; flags: number }
// Word size and e_machine from the ELF specification, kept independent of the
// table under test. ARM programs carry EABI version 5 in e_flags.
const CPUS: Cpu[] = [
  { arch: 'x64', order: 'LE', bits: 64, machine: 62, flags: 0 },
  { arch: 'arm64', order: 'LE', bits: 64, machine: 183, flags: 0 },
  { arch: 'arm', order: 'LE', bits: 32, machine: 40, flags: 0x05000400 },
  { arch: 'ia32', order: 'LE', bits: 32, machine: 3, flags: 0 },
  { arch: 'ppc64', order: 'BE', bits: 64, machine: 21, flags: 1 },
  { arch: 'ppc64', order: 'LE', bits: 64, machine: 21, flags: 2 },
  { arch: 'riscv64', order: 'LE', bits: 64, machine: 243, flags: 5 },
  { arch: 's390x', order: 'BE', bits: 64, machine: 22, flags: 0 }
];
const [x64, arm64, arm, ia32, , , , s390x] = CPUS;
const host = CPUS.find((cpu) => cpu.arch === process.arch && cpu.order === os.endianness())!;
const PT_NULL = 0, PT_LOAD = 1, PT_INTERP = 3, PT_GNU_PROPERTY = 0x6474e553;
const TRUNCATED = 'a truncated ELF file', TABLE = 'an ELF program with a malformed program header table';
const NOTE = 'an ELF program with a malformed GNU property note', INTERP = 'an ELF program with a malformed interpreter path';
const SUPPORTED = 'Hooks start programs directly only on macOS and on Linux for arm, arm64, ia32, ppc64, riscv64, s390x, x64, not';
const notNative = process.platform === 'darwin' ? 'not a Mach-O executable' : 'not an ELF executable';
const IRREGULAR = 'cannot be read (not a regular file)', LONG_SHEBANG = 'has a #! interpreter path that does not end within the first 127 bytes';
// Opening a FIFO without O_NONBLOCK waits for a writer.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK;

function put(bytes: Buffer, order: Order, size: 2 | 4 | 8, at: number, value: number | bigint): void {
  if (size === 8) {
    if (order === 'LE') bytes.writeBigUInt64LE(BigInt(value), at); else bytes.writeBigUInt64BE(BigInt(value), at);
  } else if (size === 4) {
    if (order === 'LE') bytes.writeUInt32LE(Number(value), at); else bytes.writeUInt32BE(Number(value), at);
  } else if (order === 'LE') bytes.writeUInt16LE(Number(value), at); else bytes.writeUInt16BE(Number(value), at);
}

interface Segment { type: number; data?: Buffer; offset?: number | bigint; size?: number | bigint }
interface Program {
  segments?: Segment[]; ident?: { class?: number; data?: number; osabi?: number }; type?: number; machine?: number;
  entry?: number; flags?: number; entrySize?: number; count?: number; tableOffset?: number | bigint; length?: number;
}

// A complete ELF program: its header, its program header table, then each
// segment's data. A segment without data is PT_LOAD-like and covers the file;
// every segment is mapped at 0x400000 with 4 KiB more in memory than in the file.
function elf(cpu: Cpu, program: Program = {}): Buffer {
  const wide = cpu.bits === 64, word = wide ? 8 : 4, headerSize = wide ? 64 : 52, entrySize = wide ? 56 : 32;
  const segments = program.segments ?? [{ type: PT_LOAD }];
  const dataAt: number[] = [];
  let size = headerSize + segments.length * entrySize;
  for (const segment of segments) { dataAt.push(size); size += segment.data?.length ?? 0; }
  const bytes = Buffer.alloc(size);
  const set = (length: 2 | 4 | 8, at: number, value: number | bigint) => put(bytes, cpu.order, length, at, value);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, program.ident?.class ?? (wide ? 2 : 1), program.ident?.data ?? (cpu.order === 'LE' ? 1 : 2), 1, program.ident?.osabi ?? 0]);
  set(2, 16, program.type ?? 2); set(2, 18, program.machine ?? cpu.machine); set(4, 20, 1);
  set(word, 24, program.entry ?? 0x10000); set(word, wide ? 32 : 28, program.tableOffset ?? headerSize);
  set(4, wide ? 48 : 36, program.flags ?? cpu.flags); set(2, wide ? 52 : 40, headerSize);
  set(2, wide ? 54 : 42, program.entrySize ?? entrySize); set(2, wide ? 56 : 44, program.count ?? segments.length);
  segments.forEach((segment, index) => {
    const at = headerSize + index * entrySize, fileSize = segment.size ?? segment.data?.length ?? size;
    set(4, at, segment.type);
    set(word, at + (wide ? 8 : 4), segment.offset ?? (segment.data ? dataAt[index] : 0));
    set(word, at + (wide ? 16 : 8), 0x400000); set(word, at + (wide ? 24 : 12), 0x400000);
    set(word, at + (wide ? 32 : 16), fileSize); set(word, at + (wide ? 40 : 20), BigInt(fileSize) + 0x1000n);
    segment.data?.copy(bytes, dataAt[index]);
  });
  return bytes.subarray(0, program.length ?? size);
}

const cString = (value: string | Buffer) => Buffer.concat([Buffer.from(value), Buffer.from([0])]);
const dynamic = (cpu: Cpu, loader: string | Buffer) => elf(cpu, { segments: [{ type: PT_INTERP, data: cString(loader) }, { type: PT_LOAD }] });
const withNotes = (cpu: Cpu, ...notes: Buffer[]) => elf(cpu, { segments: [{ type: PT_LOAD }, ...notes.map((data) => ({ type: PT_GNU_PROPERTY, data }))] });

function property(cpu: Cpu, type: number, data: Buffer, padded = true): Buffer {
  const align = cpu.bits / 8, bytes = Buffer.alloc(8 + (padded ? Math.ceil(data.length / align) * align : data.length));
  put(bytes, cpu.order, 4, 0, type); put(bytes, cpu.order, 4, 4, data.length); data.copy(bytes, 8);
  return bytes;
}

// An NT_GNU_PROPERTY_TYPE_0 note; properties are padded to the word size.
function note(cpu: Cpu, spec: { properties?: Array<[number, Buffer]>; desc?: Buffer; type?: number; nameSize?: number; name?: string; descSize?: number } = {}): Buffer {
  const desc = spec.desc ?? Buffer.concat((spec.properties ?? []).map(([type, data]) => property(cpu, type, data)));
  const bytes = Buffer.alloc(16 + desc.length);
  put(bytes, cpu.order, 4, 0, spec.nameSize ?? 4); put(bytes, cpu.order, 4, 4, spec.descSize ?? desc.length); put(bytes, cpu.order, 4, 8, spec.type ?? 5);
  bytes.write(spec.name ?? 'GNU\0', 12, 'latin1'); desc.copy(bytes, 16);
  return bytes;
}

const judge = (cpu: Cpu, contents: Buffer) => nativeExecutableProblem(contents, 'linux', cpu.arch, cpu.order);

async function on<T>(property: 'platform' | 'arch', value: string, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, property)!;
  Object.defineProperty(process, property, { value });
  try { return await run(); } finally { Object.defineProperty(process, property, original); }
}

let base: string;
beforeEach(async () => { base = await fs.mkdtemp(path.join(os.tmpdir(), 'chora-hook-executable-')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(base, { recursive: true, force: true }); });
async function file(name: string, contents: string | Buffer, mode = 0o755): Promise<string> {
  const target = path.join(base, name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, contents); await fs.chmod(target, mode);
  return target;
}
function fifo(name: string): string {
  const target = path.join(base, name);
  execFileSync('mkfifo', ['-m', '0755', target]);
  return target;
}

describe('nativeExecutableProblem', () => {
  it('accepts complete static and dynamic programs with property notes for each supported Linux CPU and byte order, and no other CPU', async () => {
    for (const cpu of CPUS) {
      const label = `${cpu.arch} ${cpu.order}`, loader = await file(`loader-${cpu.arch}-${cpu.order}`, elf(cpu));
      expect(await judge(cpu, elf(cpu)), label).toBeNull();
      expect(await judge(cpu, elf(cpu, { type: 3 })), label).toBeNull();
      expect(await judge(cpu, dynamic(cpu, loader)), label).toBeNull();
      expect(await judge(cpu, withNotes(cpu, note(cpu, { properties: [[1, Buffer.alloc(4)], [0xc0000000, Buffer.alloc(4)]] }))), label).toBeNull();
      expect(await judge(cpu, elf(cpu, { machine: cpu.machine + 1 })), label).toBe(`an ELF executable for another CPU (machine ${cpu.machine + 1}; this Node is ${cpu.arch})`);
      for (const other of CPUS.filter((item) => item !== cpu)) expect(await judge(cpu, elf(other)), `${other.arch} ${other.order} on ${label}`).not.toBeNull();
    }
  });

  it('names the supported hosts on any other platform or CPU, including inherited property names, and applies Mach-O rules on macOS for every CPU', async () => {
    for (const [platform, arch] of [['linux', 'loong64'], ['linux', 'mips'], ['linux', 'mipsel'], ['linux', 'ppc'], ['linux', 's390'],
      ['linux', 'constructor'], ['linux', 'toString'], ['linux', '__proto__'], ['linux', 'hasOwnProperty'], ['linux', 'valueOf'],
      ['freebsd', 'x64'], ['openbsd', 'arm64'], ['android', 'arm64'], ['aix', 'ppc64'], ['sunos', 'x64'], ['win32', 'x64']]) {
      expect(await nativeExecutableProblem(elf(x64), platform, arch, 'LE')).toBe(`${SUPPORTED} ${platform} ${arch}`);
    }
    for (const arch of ['arm64', 'x64', 'mips', 'constructor']) expect(await nativeExecutableProblem(Buffer.from('cffaedfe', 'hex'), 'darwin', arch, 'LE'), arch).toBeNull();
  });

  it('accepts every thin and universal Mach-O magic on macOS, and nothing else', async () => {
    for (const magic of ['cffaedfe', 'cefaedfe', 'feedfacf', 'feedface', 'cafebabe', 'cafebabf']) {
      expect(await nativeExecutableProblem(Buffer.from(`${magic}${'00'.repeat(28)}`, 'hex'), 'darwin', 'arm64', 'LE'), magic).toBeNull();
      expect(await nativeExecutableProblem(Buffer.from(magic, 'hex'), 'darwin', 'x64', 'BE'), magic).toBeNull();
    }
    for (const contents of [elf(arm64), Buffer.from('#!/bin/sh\n'), Buffer.from('MZ\ntouch marker\n'), Buffer.from('bebafeca', 'hex'), Buffer.from('cafeba', 'hex'), Buffer.alloc(0)]) {
      expect(await nativeExecutableProblem(contents, 'darwin', 'arm64', 'LE')).toBe('not a Mach-O executable');
    }
  });

  it('requires a complete ELF header of this word size and byte order', async () => {
    for (const contents of [Buffer.from('#!/bin/sh\n'), Buffer.from('MZ\ntouch marker\n'), Buffer.from(`cffaedfe${'00'.repeat(60)}`, 'hex'), Buffer.alloc(64), Buffer.alloc(0), Buffer.from('7f454c', 'hex')]) {
      expect(await judge(x64, contents)).toBe('not an ELF executable');
    }
    // The shortest complete headers, whose one-entry tables overlap them, and one byte less.
    expect(await judge(x64, elf(x64, { segments: [], count: 1, tableOffset: 8 }))).toBeNull();
    expect(await judge(ia32, elf(ia32, { segments: [], count: 1, tableOffset: 20 }))).toBeNull();
    expect(await judge(x64, elf(x64, { segments: [], count: 1, tableOffset: 0, length: 63 }))).toBe(TRUNCATED);
    expect(await judge(ia32, elf(ia32, { segments: [], count: 1, tableOffset: 0, length: 51 }))).toBe(TRUNCATED);
    for (const cpu of [x64, s390x]) {
      for (const data of [cpu.order === 'LE' ? 2 : 1, 0, 3]) expect(await judge(cpu, elf(cpu, { ident: { data } })), `${cpu.arch} ${data}`).toBe('an ELF file of the other byte order');
    }
    expect(await judge(x64, elf({ ...x64, order: 'BE' }))).toBe('an ELF file of the other byte order');
    for (const [cpu, bits] of [[x64, 64], [s390x, 64], [ia32, 32], [arm, 32]] as const) {
      for (const value of [0, 3, bits === 64 ? 1 : 2]) expect(await judge(cpu, elf(cpu, { ident: { class: value } })), `${cpu.arch} ${value}`).toBe(`an ELF file that is not ${bits}-bit like this Node`);
    }
    expect(await judge(x64, elf(ia32, { machine: 62 }))).toBe('an ELF file that is not 64-bit like this Node');
    expect(await judge(ia32, elf(x64, { machine: 3 }))).toBe('an ELF file that is not 32-bit like this Node');
  });

  it('accepts only executable and position-independent programs for this CPU, read in its byte order', async () => {
    for (const cpu of [x64, s390x, arm]) {
      for (const type of [2, 3]) expect(await judge(cpu, elf(cpu, { type }))).toBeNull();
      for (const type of [0, 1, 4, 0x0200, 0x0300, 0xfe00, 0xff00]) expect(await judge(cpu, elf(cpu, { type })), `${cpu.arch} ${type}`).toBe('an ELF file that is not a program');
    }
    expect(await judge(s390x, elf(s390x, { machine: 0x1600 }))).toBe('an ELF executable for another CPU (machine 5632; this Node is s390x)');
    expect(await judge(x64, elf(x64, { machine: 0x3e00 }))).toBe('an ELF executable for another CPU (machine 15872; this Node is x64)');
    expect(await judge(x64, elf(arm64))).toBe('an ELF executable for another CPU (machine 183; this Node is x64)');
  });

  it('mirrors the ARM checks for FDPIC, a misaligned entry point and the pre-EABI ABI on ARM only', async () => {
    expect(await judge(arm, elf(arm, { ident: { osabi: 65 } }))).toBe('an ARM FDPIC ELF program');
    for (const osabi of [0, 3, 64, 66, 97]) expect(await judge(arm, elf(arm, { ident: { osabi } })), `osabi ${osabi}`).toBeNull();
    expect(await judge(arm, elf(arm, { entry: 0x10002 }))).toBe('an ARM ELF program with a misaligned entry point');
    for (const entry of [0x10000, 0x10001, 0x10003, 0x10004]) expect(await judge(arm, elf(arm, { entry })), `entry ${entry}`).toBeNull();
    for (const flags of [0, 0x400, 0x00ffffff]) expect(await judge(arm, elf(arm, { flags })), `flags ${flags}`).toBe('an ARM ELF program for the pre-EABI ABI');
    for (const flags of [0x01000000, 0x05000000, 0x05000200, 0xff000000]) expect(await judge(arm, elf(arm, { flags })), `flags ${flags}`).toBeNull();
    for (const cpu of [x64, arm64, ia32]) expect(await judge(cpu, elf(cpu, { ident: { osabi: 65 }, entry: 0x10002, flags: 0 })), cpu.arch).toBeNull();
  });

  it('requires the program header table the kernel loads: its entry size, 1 to 4096 bytes, inside the file', async () => {
    for (const [cpu, sizes] of [[x64, [0, 32, 55, 57, 64]], [ia32, [0, 31, 33, 56]], [s390x, [0x3800]]] as const) {
      for (const entrySize of sizes) expect(await judge(cpu, elf(cpu, { entrySize })), `${cpu.arch} ${entrySize}`).toBe(TABLE);
      for (const count of [0, 0xffff]) expect(await judge(cpu, elf(cpu, { count })), `${cpu.arch} ${count}`).toBe(TABLE);
    }
    const table = (cpu: Cpu, count: number) => elf(cpu, { segments: [{ type: PT_LOAD }, ...Array.from({ length: count - 1 }, () => ({ type: PT_NULL }))] });
    expect(await judge(x64, table(x64, 73))).toBeNull();
    expect(await judge(x64, table(x64, 74))).toBe(TABLE);
    expect(await judge(ia32, table(ia32, 128))).toBeNull();
    expect(await judge(ia32, table(ia32, 129))).toBe(TABLE);
    for (const cpu of [x64, ia32, s390x]) {
      const complete = elf(cpu);
      expect(await judge(cpu, complete.subarray(0, complete.length - 1)), cpu.arch).toBe(TRUNCATED);
      expect(await judge(cpu, elf(cpu, { tableOffset: cpu.bits === 64 ? 0xffffffffffffn : 0xffffffff })), cpu.arch).toBe(TRUNCATED);
    }
  });

  it('follows the first PT_INTERP, whose path must fit, end in NUL and be absolute, to an interpreter that passes the same checks', async () => {
    const loader = await file('ld.so', elf(x64)), missing = path.join(base, 'missing-ld.so');
    const program = (...paths: Buffer[]) => elf(x64, { segments: [...paths.map((data) => ({ type: PT_INTERP, data })), { type: PT_LOAD }] });
    expect(await judge(x64, program(cString(loader)))).toBeNull();
    for (const data of [Buffer.alloc(0), Buffer.from([0])]) expect(await judge(x64, program(data)), `${data.length} bytes`).toBe(INTERP);
    expect(await judge(x64, program(cString('/')))).toBe(`an ELF program whose interpreter / ${IRREGULAR}`);
    expect(await judge(x64, program(cString(loader.padStart(4095, '/'))))).toBeNull();
    expect(await judge(x64, program(cString(loader.padStart(4096, '/'))))).toBe(INTERP);
    const complete = program(cString(loader));
    expect(await judge(x64, complete.subarray(0, complete.length - 1))).toBe(TRUNCATED);
    expect(await judge(x64, program(Buffer.from(`${loader}X`)))).toBe(INTERP);
    expect(await judge(x64, program(cString(`${loader}\0junk`)))).toBeNull();
    for (const data of [cString('ld.so'), cString('./ld.so'), Buffer.from([0, 0])]) expect(await judge(x64, program(data))).toBe('an ELF program whose interpreter path is not absolute');
    expect(await judge(x64, program(cString(missing)))).toBe(`an ELF program whose interpreter ${missing} cannot be read (ENOENT)`);
    expect(await judge(x64, program(cString(base)))).toBe(`an ELF program whose interpreter ${base} ${IRREGULAR}`);
    const interpreters: Array<[string, string]> = [
      [await file('ld-script', '#!/bin/sh\n'), 'not an ELF executable'],
      [await file('ld-short', elf(x64).subarray(0, 63)), TRUNCATED],
      [await file('ld-foreign', elf(arm64)), 'an ELF executable for another CPU (machine 183; this Node is x64)'],
      [await file('ld-object', elf(x64, { type: 1 })), 'an ELF file that is not a program'],
      [await file('ld-no-table', elf(x64, { entrySize: 0 })), TABLE],
      [await file('ld-cut-table', elf(x64).subarray(0, 100)), TRUNCATED]
    ];
    for (const [interpreter, problem] of interpreters) expect(await judge(x64, program(cString(interpreter)))).toBe(`an ELF program whose interpreter ${interpreter} is ${problem}`);
    // The kernel ignores an interpreter's own PT_INTERP, and only the first PT_INTERP counts.
    expect(await judge(x64, program(cString(await file('ld-chained', dynamic(x64, missing)))))).toBeNull();
    expect(await judge(x64, program(cString(loader), cString(missing)))).toBeNull();
    expect(await judge(x64, program(cString(missing), cString(loader)))).toBe(`an ELF program whose interpreter ${missing} cannot be read (ENOENT)`);
  });

  it('opens an ELF interpreter by its raw path bytes, including a non-UTF-8 byte and U+00A0', async () => {
    const latin1 = Buffer.concat([Buffer.from(path.join(base, 'ld-caf')), Buffer.from([0xe9])]);
    await fs.writeFile(latin1, elf(x64));
    const open = vi.spyOn(fs, 'open'), stat = vi.spyOn(fs, 'stat');
    for (const loader of [latin1, Buffer.from(await file('ld\u00a0so', elf(x64)))]) {
      open.mockClear(); stat.mockClear();
      expect(await judge(x64, dynamic(x64, loader))).toBeNull();
      expect(stat.mock.calls).toEqual([[loader]]);
      expect(open.mock.calls).toEqual([[loader, OPEN_FLAGS]]);
      expect(Buffer.isBuffer(stat.mock.calls[0][0])).toBe(true);
      expect(Buffer.isBuffer(open.mock.calls[0][0])).toBe(true);
    }
    const missing = path.join(base, 'missing\u00a0ld.so'), invalid = Buffer.concat([Buffer.from(path.join(base, 'missing-caf')), Buffer.from([0xe9])]);
    expect(await judge(x64, dynamic(x64, missing))).toBe(`an ELF program whose interpreter ${missing} cannot be read (ENOENT)`);
    const text = await file('text\u00a0ld.so', '#!/bin/sh\n');
    expect(await judge(x64, dynamic(x64, text))).toBe(`an ELF program whose interpreter ${text} is not an ELF executable`);
    expect(await judge(x64, dynamic(x64, invalid))).toBe(`an ELF program whose interpreter ${path.join(base, 'missing-caf')}\ufffd cannot be read (ENOENT)`);
  });

  it('parses the last GNU property note like the kernel: its size, header, name and ordered, aligned properties', async () => {
    for (const cpu of [x64, arm64, arm, s390x]) {
      const label = `${cpu.arch} ${cpu.order}`, valid = note(cpu, { properties: [[1, Buffer.alloc(4)]] });
      const notes = (...properties: Array<[number, Buffer]>) => withNotes(cpu, note(cpu, { properties }));
      expect(await judge(cpu, withNotes(cpu, note(cpu))), label).toBeNull();
      for (const spec of [{ type: 1 }, { type: 4 }, { nameSize: 3 }, { nameSize: 5 }, { name: 'GNX\0' }, { name: 'GNU ' }, { descSize: 1 }]) {
        expect(await judge(cpu, withNotes(cpu, note(cpu, spec))), `${label} ${JSON.stringify(spec)}`).toBe(NOTE);
      }
      // At most 1 KiB, of which at least the 16-byte header must be read.
      const largest = note(cpu, { properties: [[1, Buffer.alloc(1000)]] });
      expect(largest.length).toBe(1024);
      expect(await judge(cpu, withNotes(cpu, largest)), label).toBeNull();
      expect(await judge(cpu, withNotes(cpu, Buffer.concat([largest, Buffer.alloc(1)]))), label).toBe(NOTE);
      expect(await judge(cpu, withNotes(cpu, note(cpu).subarray(0, 15))), label).toBe(TRUNCATED);
      expect(await judge(cpu, elf(cpu, { segments: [{ type: PT_LOAD }, { type: PT_GNU_PROPERTY, offset: 1 << 20, size: 32 }] })), label).toBe(TRUNCATED);
      expect(await judge(cpu, elf(cpu, { segments: [{ type: PT_LOAD }, { type: PT_GNU_PROPERTY, data: note(cpu), size: 64 }] })), label).toBeNull();
      expect(await judge(cpu, elf(cpu, { segments: [{ type: PT_LOAD }, { type: PT_GNU_PROPERTY, data: valid, size: 16 }] })), label).toBe(NOTE);
      expect(await judge(cpu, withNotes(cpu, Buffer.concat([note(cpu), Buffer.alloc(4, 0xff)]))), label).toBeNull();
      // Each property needs its 8-byte header and its data padded to the word size.
      expect(await judge(cpu, withNotes(cpu, note(cpu, { desc: Buffer.alloc(4) }))), label).toBe(NOTE);
      expect(await judge(cpu, withNotes(cpu, note(cpu, { desc: property(cpu, 1, Buffer.alloc(8)).subarray(0, 12) }))), label).toBe(NOTE);
      expect(await judge(cpu, withNotes(cpu, note(cpu, { desc: property(cpu, 1, Buffer.alloc(4), false) }))), label).toBe(cpu.bits === 64 ? NOTE : null);
      // Types strictly increase.
      expect(await judge(cpu, notes([0, Buffer.alloc(4)])), label).toBeNull();
      expect(await judge(cpu, notes([1, Buffer.alloc(4)], [2, Buffer.alloc(8)])), label).toBeNull();
      expect(await judge(cpu, notes([1, Buffer.alloc(0)], [2, Buffer.alloc(0)])), label).toBeNull();
      expect(await judge(cpu, notes([2, Buffer.alloc(4)], [2, Buffer.alloc(4)])), label).toBe(NOTE);
      expect(await judge(cpu, notes([2, Buffer.alloc(4)], [1, Buffer.alloc(4)])), label).toBe(NOTE);
      // arm64 reads GNU_PROPERTY_AARCH64_FEATURE_1_AND as exactly 4 bytes.
      expect(await judge(cpu, notes([0xc0000000, Buffer.alloc(8)])), label).toBe(cpu === arm64 ? NOTE : null);
      expect(await judge(cpu, notes([0xc0000000, Buffer.alloc(0)])), label).toBe(cpu === arm64 ? NOTE : null);
      expect(await judge(cpu, notes([0xc0000001, Buffer.alloc(8)])), label).toBeNull();
      // The last note counts.
      expect(await judge(cpu, withNotes(cpu, note(cpu, { type: 1 }), valid)), label).toBeNull();
      expect(await judge(cpu, withNotes(cpu, valid, note(cpu, { type: 1 }))), label).toBe(NOTE);
    }
  });

  it('checks the interpreter\'s note instead of the program\'s own when there is a PT_INTERP', async () => {
    const malformed = note(x64, { type: 1 }), loader = await file('ld.so', elf(x64));
    for (const segments of [[{ type: PT_GNU_PROPERTY, data: malformed }, { type: PT_INTERP, data: cString(loader) }, { type: PT_LOAD }],
      [{ type: PT_INTERP, data: cString(loader) }, { type: PT_GNU_PROPERTY, data: malformed }, { type: PT_LOAD }]]) {
      expect(await judge(x64, elf(x64, { segments }))).toBeNull();
    }
    expect(await judge(x64, dynamic(x64, await file('ld-noted', withNotes(x64, note(x64, { properties: [[1, Buffer.alloc(4)]] })))))).toBeNull();
    const noted = await file('ld-malformed-note', withNotes(x64, malformed));
    expect(await judge(x64, dynamic(x64, noted))).toBe(`an ELF program whose interpreter ${noted} is ${NOTE}`);
    const complete = withNotes(x64, note(x64)), cut = await file('ld-cut-note', complete.subarray(0, complete.length - 8));
    expect(await judge(x64, dynamic(x64, cut))).toBe(`an ELF program whose interpreter ${cut} is ${TRUNCATED}`);
  });

  it('defaults to the running platform, CPU and byte order', async () => {
    expect(await nativeExecutableProblem(await fs.readFile('/bin/true'))).toBeNull();
    expect(await nativeExecutableProblem(Buffer.from('#!/bin/sh\n'))).toBe(notNative);
    expect(await nativeExecutableProblem(elf(host, { machine: host.machine + 1 }))).toBe(`an ELF executable for another CPU (machine ${host.machine + 1}; this Node is ${process.arch})`);
    const otherArch = host.arch === 'x64' ? 'arm64' : 'x64';
    expect(await on('arch', otherArch, () => nativeExecutableProblem(elf(host)))).toBe(`an ELF executable for another CPU (machine ${host.machine}; this Node is ${otherArch})`);
    expect(await on('platform', 'darwin', () => nativeExecutableProblem(elf(host)))).toBe('not a Mach-O executable');
    vi.spyOn(os, 'endianness').mockReturnValue(host.order === 'LE' ? 'BE' : 'LE');
    expect(await nativeExecutableProblem(elf(host))).toBe('an ELF file of the other byte order');
    expect(await hookExecutableProblem(process.execPath)).toBe(`${process.execPath} is an ELF file of the other byte order`);
  });
});

describe('hookExecutableProblem', () => {
  // A valid ELF header for this CPU with e_phentsize 0, followed by shell text.
  const lookalike = () => Buffer.concat([elf(host, { segments: [], entrySize: 0, count: 0, tableOffset: 0 }), Buffer.from('\ntouch marker\n')]);

  it('accepts a native program and a script whose absolute #! interpreter is one', async () => {
    expect(await hookExecutableProblem(process.execPath)).toBeNull();
    expect(await hookExecutableProblem(await file('native', await fs.readFile('/bin/true')))).toBeNull();
    expect(await hookExecutableProblem(await file('static', elf(host)))).toBeNull();
    expect(await hookExecutableProblem(await file('sh', '#!/bin/sh\necho fixture\n'))).toBeNull();
    expect(await hookExecutableProblem(await file('spaced', `#! \t${process.execPath}\nconsole.log(1)\n`))).toBeNull();
    expect(await hookExecutableProblem(await file('env', '#!/usr/bin/env node\nconsole.log(1)\n'))).toBeNull();
    // Like the kernel, it follows symlinks, to the program and to its #! interpreter.
    const link = path.join(base, 'node-link');
    await fs.symlink(process.execPath, link);
    expect(await hookExecutableProblem(link)).toBeNull();
    expect(await hookExecutableProblem(await file('uses-link', `#!${link}\n`))).toBeNull();
  });

  it('rejects anything else, naming the file, including the ELF lookalikes and truncated binaries the kernel refuses with ENOEXEC', async () => {
    const binary = await fs.readFile('/bin/true');
    const rejected: Array<[string, string | Buffer, string]> = [
      ['text', 'touch marker\n', notNative], ['pe', 'MZ\ntouch marker\n', notNative], ['empty', '', notNative], ['bang', '#\n!', notNative],
      ['foreign', elf(host, { machine: host.machine + 1 }), `an ELF executable for another CPU (machine ${host.machine + 1}; this Node is ${process.arch})`],
      ['lookalike', lookalike(), TABLE], ['truncated', binary.subarray(0, 300), TRUNCATED], ['cut-table', elf(host).subarray(0, elf(host).length - 1), TRUNCATED]
    ];
    for (const [name, contents, problem] of rejected) {
      const target = await file(name, contents);
      expect(await hookExecutableProblem(target), name).toBe(`${target} is ${problem}`);
    }
  });

  it('parses the #! line like binfmt_script, within the first 256 bytes, before requiring an absolute name', async () => {
    const slashes = (length: number) => `${'/'.repeat(length - 6)}bin/sh`;
    const accepted = ['#!/bin/sh\n', '#! \t/bin/sh\n', '#!/bin/sh \t \n', '#!/bin/sh -e -x\n', '#!/bin/sh\t-e\n', '#!/bin/sh', '#!/bin/sh\0junk\n',
      `#!/bin/sh ${'x'.repeat(300)}`, `#!/bin/sh -e ${'x'.repeat(200)}\n`];
    for (const contents of accepted) expect(await hookExecutableProblem('/fixture/script', Buffer.from(contents)), JSON.stringify(contents)).toBeNull();
    const unparsed = ['#!', '#!\n', '#!   \n', '#! \t', `#!${' '.repeat(300)}`, `#!${' '.repeat(300)}/bin/sh\n`, '#!sh\n', '#!./sh\n', '#!\n/bin/sh\n', '#!\0/bin/sh\n',
      `#!${'x'.repeat(200)}\n`, `#!${slashes(254)}\n`, `#!${slashes(254)} ${'x'.repeat(50)}`];
    for (const contents of unparsed) expect(await hookExecutableProblem('/fixture/script', Buffer.from(contents)), JSON.stringify(contents)).toBe('/fixture/script has no absolute #! interpreter');
    // Names these 256 bytes still hold, ending at byte 255 or starting past 127, then fail the 127-byte rule.
    for (const contents of [`#!${slashes(253)}\n`, `#!${slashes(253)} ${'x'.repeat(50)}`, `#!${' '.repeat(252)}/ ${'x'.repeat(10)}`, `#!${' '.repeat(130)}/bin/sh\n`]) {
      expect(await hookExecutableProblem('/fixture/script', Buffer.from(contents)), JSON.stringify(contents)).toBe(`/fixture/script ${LONG_SHEBANG}`);
    }
    expect(await hookExecutableProblem('/fixture/script', Buffer.from('#!/bin/sh\r\n'))).toBe('/fixture/script uses #!/bin/sh\r: /bin/sh\r cannot be read (ENOENT)');
  });

  it('requires the #! interpreter name to end within the first 127 bytes, the part Linux before 5.1 uses, for runners on disk and snapshots', async () => {
    const statik = await file('static-interpreter', elf(host)), open = vi.spyOn(fs, 'open'), stat = vi.spyOn(fs, 'stat');
    // `#!`, then `lead`, then `target` padded with leading slashes so that the name ends just before offset `end`.
    const line = (target: string, end: number, after: string, lead = '') => `#!${lead}${target.padStart(end - 2 - lead.length, '/')}${after}`;
    let count = 0;
    for (const target of [statik, '/bin/sh']) {
      const accepted = [line(target, 127, '\n'), line(target, 127, ' -e\n'), line(target, 127, `\t${'x'.repeat(200)}`), line(target, 127, ''), line(target, 127, '\n', ' \t ')];
      const rejected = [line(target, 128, '\n'), line(target, 128, ' -e\n'), line(target, 128, `\t${'x'.repeat(200)}`), line(target, 128, ''), line(target, 128, '\n', ' \t '),
        line(target, 200, '\n'), line(target, 255, ' x'), `#!${' '.repeat(126)}${target}\n`, `#!${' '.repeat(126)}${target}`];
      for (const contents of accepted) {
        const runner = await file(`runner-${count++}`, contents);
        expect(await hookExecutableProblem('/fixture/runner', Buffer.from(contents)), JSON.stringify(contents)).toBeNull();
        expect(await hookExecutableProblem(runner), JSON.stringify(contents)).toBeNull();
      }
      for (const contents of rejected) {
        const runner = await file(`runner-${count++}`, contents);
        open.mockClear(); stat.mockClear();
        expect(await hookExecutableProblem('/fixture/runner', Buffer.from(contents)), JSON.stringify(contents)).toBe(`/fixture/runner ${LONG_SHEBANG}`);
        expect(stat).not.toHaveBeenCalled();
        expect(await hookExecutableProblem(runner), JSON.stringify(contents)).toBe(`${runner} ${LONG_SHEBANG}`);
        expect(open.mock.calls).toEqual([[runner, OPEN_FLAGS]]);
      }
    }
  });

  it('opens the #! interpreter by its raw path bytes, including a non-UTF-8 byte and U+00A0', async () => {
    const latin1 = Buffer.concat([Buffer.from(path.join(base, 'caf')), Buffer.from([0xe9])]);
    await fs.copyFile('/bin/true', latin1);
    const nbsp = Buffer.from(await file('nbsp\u00a0dir/sh', await fs.readFile('/bin/true')));
    const open = vi.spyOn(fs, 'open'), stat = vi.spyOn(fs, 'stat');
    for (const interpreter of [latin1, nbsp]) {
      open.mockClear(); stat.mockClear();
      expect(await hookExecutableProblem('/fixture/script', Buffer.concat([Buffer.from('#!'), interpreter, Buffer.from(' -e\necho fixture\n')]))).toBeNull();
      expect(stat.mock.calls[0]).toEqual([interpreter]);
      expect(open.mock.calls[0]).toEqual([interpreter, OPEN_FLAGS]);
      expect(Buffer.isBuffer(open.mock.calls[0][0])).toBe(true);
    }
    expect(await hookExecutableProblem(await file('uses-latin1', Buffer.concat([Buffer.from('#!'), latin1, Buffer.from('\n')])))).toBeNull();
    const missing = path.join(base, 'missing\u00a0sh'), usesMissing = await file('uses-missing', `#!${missing} -e\n`);
    expect(await hookExecutableProblem(usesMissing)).toBe(`${usesMissing} uses #!${missing}: ${missing} cannot be read (ENOENT)`);
  });

  it('follows exactly one #! level: the interpreter itself must be a complete native program', async () => {
    const inner = await file('inner', '#!/bin/sh\necho inner\n'), outer = await file('outer', `#!${inner}\necho outer\n`);
    expect(await hookExecutableProblem(outer)).toBe(`${outer} uses #!${inner}: ${inner} is ${notNative}`);
    const plain = await file('plain', 'echo plain\n'), usesPlain = await file('uses-plain', `#!${plain} -x\n`);
    expect(await hookExecutableProblem(usesPlain)).toBe(`${usesPlain} uses #!${plain}: ${plain} is ${notNative}`);
    const truncated = await file('truncated', (await fs.readFile('/bin/true')).subarray(0, 300)), runner = await file('runner', `#!${truncated}\ntouch marker\n`);
    expect(await hookExecutableProblem(runner)).toBe(`${runner} uses #!${truncated}: ${truncated} is ${TRUNCATED}`);
    const fake = await file('fake', lookalike()), usesFake = await file('uses-fake', `#!${fake}\n`);
    expect(await hookExecutableProblem(usesFake)).toBe(`${usesFake} uses #!${fake}: ${fake} is ${TABLE}`);
    const missing = path.join(base, 'missing-ld.so'), linked = await file('linked', dynamic(host, missing)), usesLinked = await file('uses-linked', `#!${linked}\n`);
    expect(await hookExecutableProblem(usesLinked)).toBe(`${usesLinked} uses #!${linked}: ${linked} is an ELF program whose interpreter ${missing} cannot be read (ENOENT)`);
  });

  it('reports unreadable programs and interpreters with the error code', async () => {
    const missing = path.join(base, 'missing-interpreter'), script = await file('uses-missing', `#!${missing}\n`);
    expect(await hookExecutableProblem(script)).toBe(`${script} uses #!${missing}: ${missing} cannot be read (ENOENT)`);
    expect(await hookExecutableProblem(missing)).toBe(`${missing} cannot be read (ENOENT)`);
    if (process.getuid && process.getuid() !== 0) {
      const locked = await file('locked', await fs.readFile('/bin/true'), 0o000);
      expect(await hookExecutableProblem(locked)).toBe(`${locked} cannot be read (EACCES)`);
      const lockedInterpreter = await file('uses-locked', `#!${locked}\n`);
      expect(await hookExecutableProblem(lockedInterpreter)).toBe(`${lockedInterpreter} uses #!${locked}: ${locked} cannot be read (EACCES)`);
    }
    const throughFile = path.join(await file('plain', 'plain\n'), 'program');
    expect(await hookExecutableProblem(throughFile)).toBe(`${throughFile} cannot be read (ENOTDIR)`);
    expect(await hookExecutableProblem(base)).toBe(`${base} ${IRREGULAR}`);
  });

  it('refuses a FIFO, a directory or a character device without opening it, as a program, a #! interpreter or an ELF interpreter', async () => {
    const pipe = fifo('pipe'), link = path.join(base, 'pipe-link'), targets = [pipe, link, base, '/dev/null'];
    await fs.symlink(pipe, link);
    const open = vi.spyOn(fs, 'open');
    for (const [index, target] of targets.entries()) {
      const script = await file(`uses-${index}`, `#!${target}\n`);
      expect(await hookExecutableProblem(target), target).toBe(`${target} ${IRREGULAR}`);
      expect(await hookExecutableProblem(script), target).toBe(`${script} uses #!${target}: ${target} ${IRREGULAR}`);
      expect(await hookExecutableProblem('/fixture/script', Buffer.from(`#!${target} -e\n`)), target).toBe(`/fixture/script uses #!${target}: ${target} ${IRREGULAR}`);
      expect(await judge(host, dynamic(host, target)), target).toBe(`an ELF program whose interpreter ${target} ${IRREGULAR}`);
    }
    expect(open.mock.calls.map(([name]) => name.toString())).toEqual(targets.map((_, index) => path.join(base, `uses-${index}`)));
  });

  it('refuses and closes a file that is not regular once opened, though it looked regular before', async () => {
    const targets = [fifo('swapped'), base, '/dev/null'], regular = await fs.stat(process.execPath);
    const realStat = fs.stat.bind(fs), realOpen = fs.open.bind(fs), handles: FileHandle[] = [];
    vi.spyOn(fs, 'stat').mockImplementation((async (name: PathLike) => targets.includes(name.toString()) ? regular : realStat(name)) as unknown as typeof fs.stat);
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => { const handle = await realOpen(...args); handles.push(handle); return handle; });
    for (const target of targets) {
      open.mockClear(); handles.length = 0;
      expect(await hookExecutableProblem(target), target).toBe(`${target} ${IRREGULAR}`);
      expect(await hookExecutableProblem('/fixture/script', Buffer.from(`#!${target}\n`)), target).toBe(`/fixture/script uses #!${target}: ${target} ${IRREGULAR}`);
      expect(await judge(host, dynamic(host, target)), target).toBe(`an ELF program whose interpreter ${target} ${IRREGULAR}`);
      expect(open.mock.calls.map(([name, flags]) => [name.toString(), flags])).toEqual(Array.from({ length: 3 }, () => [target, OPEN_FLAGS]));
      expect(handles.map((handle) => handle.fd)).toEqual([-1, -1, -1]);
    }
  });

  it('reports a failure without an error code by its message, for programs, #! interpreters and ELF interpreters', async () => {
    const loader = await file('ld.so', elf(host));
    vi.spyOn(fs, 'stat').mockRejectedValueOnce(new Error('fixture stat failure'));
    expect(await hookExecutableProblem(process.execPath)).toBe(`${process.execPath} cannot be read (fixture stat failure)`);
    const open = vi.spyOn(fs, 'open').mockRejectedValueOnce(new Error('fixture open failure'));
    expect(await hookExecutableProblem(process.execPath)).toBe(`${process.execPath} cannot be read (fixture open failure)`);
    open.mockRejectedValueOnce(new Error('fixture interpreter failure'));
    expect(await hookExecutableProblem('/fixture/script', Buffer.from('#!/bin/sh\n'))).toBe('/fixture/script uses #!/bin/sh: /bin/sh cannot be read (fixture interpreter failure)');
    open.mockRejectedValueOnce(new Error('fixture loader failure'));
    expect(await hookExecutableProblem('/fixture/program', dynamic(host, loader))).toBe(`/fixture/program is an ELF program whose interpreter ${loader} cannot be read (fixture loader failure)`);
  });

  it('closes every file it opens, including interpreters and files it cannot read or measure', async () => {
    const realOpen = fs.open.bind(fs), handles: FileHandle[] = [];
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => { const handle = await realOpen(...args); handles.push(handle); return handle; });
    const loader = await file('ld.so', elf(host)), interpreter = await file('interpreter', dynamic(host, loader));
    const script = await file('script', `#!${interpreter}\n`), truncated = await file('truncated', elf(host).subarray(0, 100));
    const usesTruncated = await file('uses-truncated', dynamic(host, truncated)), usesDirectory = await file('uses-directory', dynamic(host, base));
    expect(await hookExecutableProblem(interpreter)).toBeNull();
    expect(await hookExecutableProblem(script)).toBeNull();
    expect(await hookExecutableProblem(truncated)).toBe(`${truncated} is ${TRUNCATED}`);
    expect(await hookExecutableProblem(usesTruncated)).toBe(`${usesTruncated} is an ELF program whose interpreter ${truncated} is ${TRUNCATED}`);
    expect(await hookExecutableProblem(base)).toBe(`${base} ${IRREGULAR}`);
    expect(await hookExecutableProblem(usesDirectory)).toBe(`${usesDirectory} is an ELF program whose interpreter ${base} ${IRREGULAR}`);
    expect(handles).toHaveLength(9);
    for (const handle of handles) expect(handle.fd).toBe(-1);
    // Handles whose fstat or read fails, for a program and for an ELF interpreter.
    const failure = () => { throw Object.assign(new Error('fixture failure'), { code: 'EIO' }); };
    const measured = { isFile: () => true, size: 1 << 20 };
    for (const handle of [{ stat: failure }, { stat: async () => measured, read: failure }]) {
      for (const [name, contents] of [[loader, undefined], ['/fixture/program', dynamic(host, loader)]] as const) {
        const close = vi.fn(async () => {});
        open.mockResolvedValueOnce({ ...handle, close } as unknown as FileHandle);
        expect(await hookExecutableProblem(name, contents)).toBe(contents ? `${name} is an ELF program whose interpreter ${loader} cannot be read (EIO)` : `${name} cannot be read (EIO)`);
        expect(close).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('judges complete snapshot contents instead of the file, reading only interpreters from disk', async () => {
    const open = vi.spyOn(fs, 'open'), stat = vi.spyOn(fs, 'stat'), absent = path.join(base, 'not-on-disk');
    expect(await hookExecutableProblem(absent, elf(host))).toBeNull();
    expect(await hookExecutableProblem(process.execPath, Buffer.from('touch marker\n'))).toBe(`${process.execPath} is ${notNative}`);
    expect(await hookExecutableProblem(process.execPath, Buffer.from('#!sh\n'))).toBe(`${process.execPath} has no absolute #! interpreter`);
    expect(await hookExecutableProblem(process.execPath, Buffer.alloc(0))).toBe(`${process.execPath} is ${notNative}`);
    expect(await hookExecutableProblem(process.execPath, (await fs.readFile('/bin/true')).subarray(0, 300))).toBe(`${process.execPath} is ${TRUNCATED}`);
    expect(await hookExecutableProblem(process.execPath, lookalike())).toBe(`${process.execPath} is ${TABLE}`);
    expect(open).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    const loader = await file('ld.so', elf(host));
    expect(await hookExecutableProblem(absent, dynamic(host, loader))).toBeNull();
    expect(await hookExecutableProblem(absent, Buffer.from('#!/bin/sh\n'))).toBeNull();
    expect(open.mock.calls[0]).toEqual([Buffer.from(loader), OPEN_FLAGS]);
    expect(open.mock.calls[1]).toEqual([Buffer.from('/bin/sh'), OPEN_FLAGS]);
    expect(stat.mock.calls.map(([name]) => name.toString())).not.toContain(absent);
  });

  it('rejects every program on an unsupported host without reading it, and applies Mach-O rules on macOS', async () => {
    const open = vi.spyOn(fs, 'open'), stat = vi.spyOn(fs, 'stat');
    expect(await on('arch', 'loong64', () => hookExecutableProblem(process.execPath))).toBe(`${SUPPORTED} ${process.platform} loong64`);
    for (const arch of ['constructor', '__proto__']) expect(await on('arch', arch, () => hookExecutableProblem(process.execPath))).toBe(`${SUPPORTED} ${process.platform} ${arch}`);
    expect(await on('platform', 'freebsd', () => hookExecutableProblem(process.execPath))).toBe(`${SUPPORTED} freebsd ${process.arch}`);
    expect(open).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    const machO = await file('macho', Buffer.from(`cffaedfe${'00'.repeat(28)}`, 'hex')), usesMachO = await file('uses-macho', `#!${machO}\n`);
    const usesSh = await file('uses-sh', '#!/bin/sh\n'), nested = await file('nested', `#!${usesMachO}\n`);
    await on('platform', 'darwin', async () => {
      expect(await hookExecutableProblem(machO)).toBeNull();
      expect(await hookExecutableProblem(usesMachO)).toBeNull();
      expect(await hookExecutableProblem('/fixture/universal', Buffer.from('cafebabf', 'hex'))).toBeNull();
      expect(await hookExecutableProblem(process.execPath)).toBe(`${process.execPath} is not a Mach-O executable`);
      expect(await hookExecutableProblem(usesSh)).toBe(`${usesSh} uses #!/bin/sh: /bin/sh is not a Mach-O executable`);
      expect(await hookExecutableProblem(nested)).toBe(`${nested} uses #!${usesMachO}: ${usesMachO} is not a Mach-O executable`);
    });
  });
});
