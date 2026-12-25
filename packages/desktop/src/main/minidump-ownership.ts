import { closeSync, openSync, readSync, realpathSync } from 'node:fs';
import { constants } from 'node:os';
import { DISPLAY_LOCK_CRASH_KEY } from '../shared/display-lock-crash-key.ts';
import { asReportableAppVersion } from './crashed-app-version.ts';
import { isPathWithinBrain } from './path-containment.ts';

export type MinidumpOwnership = 'ours' | 'foreign' | 'unknown';

const MINIDUMP_SIGNATURE = 0x504d_444d;
const HEADER_BYTES = 32;
const NUMBER_OF_STREAMS_OFFSET = 8;
const STREAM_DIRECTORY_RVA_OFFSET = 12;
const DIRECTORY_ENTRY_BYTES = 12;
const DIRECTORY_ENTRY_SIZE_OFFSET = 4;
const DIRECTORY_ENTRY_RVA_OFFSET = 8;
const MODULE_LIST_STREAM_TYPE = 4;
const MODULE_RECORD_BYTES = 108;
const MODULE_SIZE_OFFSET = 8;
const MODULE_NAME_RVA_OFFSET = 20;
const EXCEPTION_STREAM_TYPE = 6;
const EXCEPTION_CODE_OFFSET = 8;
const EXCEPTION_CODE_BYTES = 4;
const EXCEPTION_PARAMETERS_OFFSET = 40;
const EXCEPTION_CONTEXT_SIZE_OFFSET = 160;
const EXCEPTION_CONTEXT_RVA_OFFSET = 164;
const EXCEPTION_STREAM_BYTES = 168;
const ADDRESS_BYTES = 8;

const SYSTEM_INFO_STREAM_TYPE = 7;
const SYSTEM_INFO_BYTES = 56;
const PROCESSOR_LEVEL_OFFSET = 2;
const PROCESSOR_REVISION_OFFSET = 4;
const PLATFORM_ID_OFFSET = 20;
const PROCESSOR_FEATURES_OFFSET = 32;

const PLATFORM_LINUX = 0x8201;
const PLATFORM_MAC = 0x8101;

const ARCHITECTURES = new Map<
  number,
  { name: MinidumpProcessor['architecture']; programCounterOffset: number }
>([
  [9, { name: 'x64', programCounterOffset: 0xf8 }],
  [12, { name: 'arm64', programCounterOffset: 0x108 }],
]);

const EXC_CRASH = 10;
const EXC_CRASH_SIGNAL_OFFSET = EXCEPTION_PARAMETERS_OFFSET + 11;
const MAC_EXCEPTIONS = new Map([
  [1, 'EXC_BAD_ACCESS'],
  [2, 'EXC_BAD_INSTRUCTION'],
  [3, 'EXC_ARITHMETIC'],
  [4, 'EXC_EMULATION'],
  [5, 'EXC_SOFTWARE'],
  [6, 'EXC_BREAKPOINT'],
  [11, 'EXC_RESOURCE'],
  [12, 'EXC_GUARD'],
]);

const WINDOWS_EXCEPTIONS = new Map([
  [0x8000_0003, 'STATUS_BREAKPOINT'],
  [0xc000_0005, 'STATUS_ACCESS_VIOLATION'],
  [0xc000_0006, 'STATUS_IN_PAGE_ERROR'],
  [0xc000_001d, 'STATUS_ILLEGAL_INSTRUCTION'],
  [0xc000_0094, 'STATUS_INTEGER_DIVIDE_BY_ZERO'],
  [0xc000_0096, 'STATUS_PRIVILEGED_INSTRUCTION'],
  [0xc000_00fd, 'STATUS_STACK_OVERFLOW'],
  [0xc000_0374, 'STATUS_HEAP_CORRUPTION'],
  [0xc000_0409, 'STATUS_STACK_BUFFER_OVERRUN'],
]);

const SIMULATED_EXCEPTION_CODE_BY_PLATFORM: Partial<Record<NodeJS.Platform, number>> = {
  darwin: 0x4350_7378,
};

const DUMP_WITHOUT_CRASHING_KEY = 'is-dump-process-without-crashing';

const CRASHPAD_INFO_STREAM_TYPE = 0x4350_0001;
const CRASHPAD_ANNOTATIONS_SIZE_OFFSET = 36;
const CRASHPAD_ANNOTATIONS_RVA_OFFSET = 40;
const CRASHPAD_INFO_PREFIX_BYTES = 44;
const ANNOTATION_ENTRY_BYTES = 8;
const APP_VERSION_ANNOTATION_KEY = '_version';

const CRASHPAD_MODULE_LIST_SIZE_OFFSET = 44;
const CRASHPAD_MODULE_LIST_RVA_OFFSET = 48;
const CRASHPAD_INFO_MODULE_LIST_PREFIX_BYTES = 52;
const MODULE_LINK_BYTES = 12;
const MODULE_LINK_RVA_OFFSET = 8;
const MODULE_CRASHPAD_INFO_BYTES = 28;
const MODULE_ANNOTATION_OBJECTS_SIZE_OFFSET = 20;
const MODULE_ANNOTATION_OBJECTS_RVA_OFFSET = 24;
const ANNOTATION_OBJECT_BYTES = 12;
const ANNOTATION_OBJECT_TYPE_OFFSET = 4;
const ANNOTATION_OBJECT_VALUE_RVA_OFFSET = 8;
const ANNOTATION_TYPE_STRING = 1;

const AX_MODE_ANNOTATION_KEY = 'ax_mode';

const PROCESS_TYPE_ANNOTATION_KEY = 'process_type';

const MAX_STREAMS = 4096;
const MAX_MODULES = 4096;
const MAX_MODULE_NAME_BYTES = 8192;
const MAX_ANNOTATIONS = 256;
const MAX_ANNOTATION_STRING_BYTES = 256;
const MAX_MODULE_LINKS = 4096;
const MAX_ANNOTATION_OBJECTS_SCANNED = 1024;

function readExactly(fd: number, length: number, position: number): Buffer | null {
  const buf = Buffer.alloc(length);
  return readSync(fd, buf, 0, length, position) === length ? buf : null;
}

interface MinidumpStream {
  size: number;
  rva: number;
}

type MinidumpStreams = ReadonlyMap<number, MinidumpStream>;

function readMinidump<T>(
  dumpPath: string,
  unreadable: T,
  read: (fd: number, streams: MinidumpStreams) => T,
): T {
  let fd: number | null = null;
  try {
    fd = openSync(dumpPath, 'r');
    const header = readExactly(fd, HEADER_BYTES, 0);
    if (header === null || header.readUInt32LE(0) !== MINIDUMP_SIGNATURE) return unreadable;
    const streamCount = header.readUInt32LE(NUMBER_OF_STREAMS_OFFSET);
    if (streamCount === 0 || streamCount > MAX_STREAMS) return unreadable;

    const directory = readExactly(
      fd,
      streamCount * DIRECTORY_ENTRY_BYTES,
      header.readUInt32LE(STREAM_DIRECTORY_RVA_OFFSET),
    );
    if (directory === null) return unreadable;
    const streams = new Map<number, MinidumpStream>();
    for (let at = 0; at < directory.length; at += DIRECTORY_ENTRY_BYTES) {
      const streamType = directory.readUInt32LE(at);
      if (streams.has(streamType)) continue;
      streams.set(streamType, {
        size: directory.readUInt32LE(at + DIRECTORY_ENTRY_SIZE_OFFSET),
        rva: directory.readUInt32LE(at + DIRECTORY_ENTRY_RVA_OFFSET),
      });
    }
    return read(fd, streams);
  } catch {
    return unreadable;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

interface MinidumpFacts {
  mainModulePath: string | null;
  appVersion: string | null;
  appVersionParseFailed: boolean;
}

const NO_FACTS: MinidumpFacts = Object.freeze({
  mainModulePath: null,
  appVersion: null,
  appVersionParseFailed: false,
});

function readAnnotationString(fd: number, rva: number): string | null {
  if (rva === 0) return null;
  const length = readExactly(fd, 4, rva);
  if (length === null) return null;
  const byteLength = length.readUInt32LE(0);
  if (byteLength === 0 || byteLength > MAX_ANNOTATION_STRING_BYTES) return null;
  const bytes = readExactly(fd, byteLength, rva + 4);
  return bytes === null ? null : bytes.toString('utf8');
}

function readAppVersionAnnotation(
  fd: number,
  infoRva: number,
  infoSize: number,
): { version: string | null; parseFailed: boolean } {
  try {
    return { version: parseAppVersionAnnotation(fd, infoRva, infoSize), parseFailed: false };
  } catch {
    return { version: null, parseFailed: true };
  }
}

function parseAppVersionAnnotation(fd: number, infoRva: number, infoSize: number): string | null {
  if (infoSize < CRASHPAD_INFO_PREFIX_BYTES) return null;
  const info = readExactly(fd, CRASHPAD_INFO_PREFIX_BYTES, infoRva);
  if (info === null) return null;
  const dictRva = info.readUInt32LE(CRASHPAD_ANNOTATIONS_RVA_OFFSET);
  if (dictRva === 0) return null;
  const count = readExactly(fd, 4, dictRva);
  if (count === null) return null;
  const entryCount = count.readUInt32LE(0);
  if (entryCount === 0 || entryCount > MAX_ANNOTATIONS) return null;
  const declaredBytes = info.readUInt32LE(CRASHPAD_ANNOTATIONS_SIZE_OFFSET);
  if (declaredBytes < 4 + entryCount * ANNOTATION_ENTRY_BYTES) return null;

  const entries = readExactly(fd, entryCount * ANNOTATION_ENTRY_BYTES, dictRva + 4);
  if (entries === null) return null;
  for (let i = 0; i < entryCount; i += 1) {
    const at = i * ANNOTATION_ENTRY_BYTES;
    if (readAnnotationString(fd, entries.readUInt32LE(at)) !== APP_VERSION_ANNOTATION_KEY) {
      continue;
    }
    return asReportableAppVersion(readAnnotationString(fd, entries.readUInt32LE(at + 4)));
  }
  return null;
}

function readMinidumpFacts(dumpPath: string): MinidumpFacts {
  return readMinidump(dumpPath, NO_FACTS, (fd, streams) => {
    const crashpadInfo = streams.get(CRASHPAD_INFO_STREAM_TYPE);
    const annotation =
      crashpadInfo === undefined
        ? null
        : readAppVersionAnnotation(fd, crashpadInfo.rva, crashpadInfo.size);
    return {
      mainModulePath: readMainModule(fd, streams.get(MODULE_LIST_STREAM_TYPE)?.rva ?? null),
      appVersion: annotation?.version ?? null,
      appVersionParseFailed: annotation?.parseFailed ?? false,
    };
  });
}

function readMainModule(fd: number, moduleListRva: number | null): string | null {
  if (moduleListRva === null) return null;
  const moduleCount = readExactly(fd, 4, moduleListRva);
  if (moduleCount === null || moduleCount.readUInt32LE(0) === 0) return null;
  const firstModule = readExactly(fd, MODULE_RECORD_BYTES, moduleListRva + 4);
  if (firstModule === null) return null;

  return readModulePath(fd, firstModule.readUInt32LE(MODULE_NAME_RVA_OFFSET));
}

function readModulePath(fd: number, nameRva: number): string | null {
  const nameLength = readExactly(fd, 4, nameRva);
  if (nameLength === null) return null;
  const nameBytes = nameLength.readUInt32LE(0);
  if (nameBytes === 0 || nameBytes % 2 !== 0 || nameBytes > MAX_MODULE_NAME_BYTES) return null;
  const name = readExactly(fd, nameBytes, nameRva + 4);
  return name === null ? null : name.toString('utf16le');
}

function canonicalize(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function classifyMinidumpOwnership(
  dumpPath: string,
  appBundleRoot: string,
): MinidumpOwnership {
  const mainModule = readMinidumpFacts(dumpPath).mainModulePath;
  if (mainModule === null) return 'unknown';
  const ours =
    isPathWithinBrain(canonicalize(mainModule), canonicalize(appBundleRoot), process.platform) ||
    isPathWithinBrain(mainModule, appBundleRoot, process.platform);
  return ours ? 'ours' : 'foreign';
}

export interface MinidumpAppVersionRead {
  version: string | null;
  parseFailed: boolean;
}

export function readMinidumpAppVersion(dumpPath: string): MinidumpAppVersionRead {
  const facts = readMinidumpFacts(dumpPath);
  return { version: facts.appVersion, parseFailed: facts.appVersionParseFailed };
}

export type MinidumpCrashKind = 'crash' | 'non-crash' | 'indeterminate';

function findSimpleAnnotation(
  fd: number,
  infoRva: number,
  infoSize: number,
  key: string,
): string | null {
  if (infoSize < CRASHPAD_INFO_PREFIX_BYTES) return null;
  const info = readExactly(fd, CRASHPAD_INFO_PREFIX_BYTES, infoRva);
  if (info === null) return null;
  const dictRva = info.readUInt32LE(CRASHPAD_ANNOTATIONS_RVA_OFFSET);
  if (dictRva === 0) return null;
  const count = readExactly(fd, 4, dictRva);
  if (count === null) return null;
  const entryCount = count.readUInt32LE(0);
  if (entryCount === 0 || entryCount > MAX_ANNOTATIONS) return null;
  const declaredBytes = info.readUInt32LE(CRASHPAD_ANNOTATIONS_SIZE_OFFSET);
  if (declaredBytes < 4 + entryCount * ANNOTATION_ENTRY_BYTES) return null;

  const entries = readExactly(fd, entryCount * ANNOTATION_ENTRY_BYTES, dictRva + 4);
  if (entries === null) return null;
  for (let i = 0; i < entryCount; i += 1) {
    const at = i * ANNOTATION_ENTRY_BYTES;
    if (readAnnotationString(fd, entries.readUInt32LE(at)) !== key) continue;
    return readAnnotationString(fd, entries.readUInt32LE(at + 4));
  }
  return null;
}

export function classifyMinidumpCrashKind(
  dumpPath: string,
  platform: NodeJS.Platform = process.platform,
): MinidumpCrashKind {
  const simulatedCode = SIMULATED_EXCEPTION_CODE_BY_PLATFORM[platform];
  if (simulatedCode === undefined) return 'indeterminate';

  return readMinidump<MinidumpCrashKind>(dumpPath, 'indeterminate', (fd, streams) => {
    const exception = streams.get(EXCEPTION_STREAM_TYPE);
    if (exception !== undefined) {
      const code = readExactly(fd, EXCEPTION_CODE_BYTES, exception.rva + EXCEPTION_CODE_OFFSET);
      if (code === null) return 'indeterminate';
      return code.readUInt32LE(0) === simulatedCode ? 'non-crash' : 'crash';
    }

    const crashpadInfo = streams.get(CRASHPAD_INFO_STREAM_TYPE);
    if (crashpadInfo === undefined) return 'indeterminate';
    const marker = findSimpleAnnotation(
      fd,
      crashpadInfo.rva,
      crashpadInfo.size,
      DUMP_WITHOUT_CRASHING_KEY,
    );
    return marker === 'true' ? 'non-crash' : 'indeterminate';
  });
}

export interface MinidumpAccessibilityModeRead {
  mode: string | null;
  parseFailed: boolean;
}

const FIRST_PRINTABLE_ASCII = 0x20;
const LAST_PRINTABLE_ASCII = 0x7e;

function asReportableAnnotationValue(value: string | null): string | null {
  if (value === null || value === '') return null;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < FIRST_PRINTABLE_ASCII || code > LAST_PRINTABLE_ASCII) return null;
  }
  return value;
}

function findAnnotationObjectInModule(
  fd: number,
  moduleInfoRva: number,
  key: string,
  budget: number,
): { value: string | null; budget: number } {
  const moduleInfo = readExactly(fd, MODULE_CRASHPAD_INFO_BYTES, moduleInfoRva);
  if (moduleInfo === null) return { value: null, budget };
  const listRva = moduleInfo.readUInt32LE(MODULE_ANNOTATION_OBJECTS_RVA_OFFSET);
  if (listRva === 0) return { value: null, budget };

  const count = readExactly(fd, 4, listRva);
  if (count === null) return { value: null, budget };
  const objectCount = count.readUInt32LE(0);
  if (objectCount === 0 || objectCount > MAX_ANNOTATIONS) return { value: null, budget };
  const declaredBytes = moduleInfo.readUInt32LE(MODULE_ANNOTATION_OBJECTS_SIZE_OFFSET);
  if (declaredBytes < 4 + objectCount * ANNOTATION_OBJECT_BYTES) return { value: null, budget };

  const objects = readExactly(fd, objectCount * ANNOTATION_OBJECT_BYTES, listRva + 4);
  if (objects === null) return { value: null, budget };

  let remaining = budget;
  for (let i = 0; i < objectCount; i += 1) {
    if (remaining === 0) return { value: null, budget: 0 };
    remaining -= 1;
    const at = i * ANNOTATION_OBJECT_BYTES;
    if (objects.readUInt16LE(at + ANNOTATION_OBJECT_TYPE_OFFSET) !== ANNOTATION_TYPE_STRING) {
      continue;
    }
    if (readAnnotationString(fd, objects.readUInt32LE(at)) !== key) continue;
    const value = readAnnotationString(
      fd,
      objects.readUInt32LE(at + ANNOTATION_OBJECT_VALUE_RVA_OFFSET),
    );
    return { value: asReportableAnnotationValue(value), budget: remaining };
  }
  return { value: null, budget: remaining };
}

function readModuleAnnotation(
  fd: number,
  streams: MinidumpStreams,
  key: string,
): { value: string | null; parseFailed: boolean } {
  const crashpadInfo = streams.get(CRASHPAD_INFO_STREAM_TYPE);
  if (crashpadInfo === undefined) return { value: null, parseFailed: false };
  try {
    return {
      value: findModuleAnnotation(fd, crashpadInfo.rva, crashpadInfo.size, key),
      parseFailed: false,
    };
  } catch {
    return { value: null, parseFailed: true };
  }
}

function findModuleAnnotation(
  fd: number,
  infoRva: number,
  infoSize: number,
  key: string,
): string | null {
  if (infoSize < CRASHPAD_INFO_MODULE_LIST_PREFIX_BYTES) return null;
  const info = readExactly(fd, CRASHPAD_INFO_MODULE_LIST_PREFIX_BYTES, infoRva);
  if (info === null) return null;
  const listRva = info.readUInt32LE(CRASHPAD_MODULE_LIST_RVA_OFFSET);
  if (listRva === 0) return null;

  const count = readExactly(fd, 4, listRva);
  if (count === null) return null;
  const linkCount = count.readUInt32LE(0);
  if (linkCount === 0 || linkCount > MAX_MODULE_LINKS) return null;
  const declaredBytes = info.readUInt32LE(CRASHPAD_MODULE_LIST_SIZE_OFFSET);
  if (declaredBytes < 4 + linkCount * MODULE_LINK_BYTES) return null;

  const links = readExactly(fd, linkCount * MODULE_LINK_BYTES, listRva + 4);
  if (links === null) return null;

  let budget = MAX_ANNOTATION_OBJECTS_SCANNED;
  for (let i = 0; i < linkCount; i += 1) {
    const found = findAnnotationObjectInModule(
      fd,
      links.readUInt32LE(i * MODULE_LINK_BYTES + MODULE_LINK_RVA_OFFSET),
      key,
      budget,
    );
    if (found.value !== null) return found.value;
    budget = found.budget;
    if (budget === 0) return null;
  }
  return null;
}

export function readMinidumpAccessibilityMode(dumpPath: string): MinidumpAccessibilityModeRead {
  const read = readDumpAnnotation(dumpPath, AX_MODE_ANNOTATION_KEY);
  return { mode: read.value, parseFailed: read.parseFailed };
}

export interface MinidumpProcessTypeRead {
  processType: string | null;
  parseFailed: boolean;
}

export function readMinidumpProcessType(dumpPath: string): MinidumpProcessTypeRead {
  const read = readDumpAnnotation(dumpPath, PROCESS_TYPE_ANNOTATION_KEY);
  return { processType: read.value, parseFailed: read.parseFailed };
}

function readDumpAnnotation(
  dumpPath: string,
  key: string,
): { value: string | null; parseFailed: boolean } {
  return readMinidump<{ value: string | null; parseFailed: boolean }>(
    dumpPath,
    { value: null, parseFailed: false },
    (fd, streams) => readModuleAnnotation(fd, streams, key),
  );
}

export interface MinidumpDisplayLockRead {
  state: string | null;
  parseFailed: boolean;
}

export function readMinidumpDisplayLockState(dumpPath: string): MinidumpDisplayLockRead {
  const read = readDumpAnnotation(dumpPath, DISPLAY_LOCK_CRASH_KEY);
  return { state: read.value, parseFailed: read.parseFailed };
}

type MinidumpProcessor =
  | { architecture: 'x64'; family: number; model: number; stepping: number; features: string }
  | { architecture: 'arm64'; revision?: string };

type MinidumpCrashPlace =
  | { crashedIn: 'module'; module: string | null; moduleOffset: string }
  | { crashedIn: 'outside-every-module' };

export type MinidumpCrash = {
  processType: string | null;
  exceptionCode: string;
  exceptionName: string | null;
  signal?: string;
  processor: MinidumpProcessor;
} & MinidumpCrashPlace;

function hex(value: number | bigint): string {
  return `0x${value.toString(16)}`;
}

function signalName(signal: number): string | null {
  return Object.entries(constants.signals).find(([, number]) => number === signal)?.[0] ?? null;
}

function readStream(fd: number, stream: MinidumpStream | undefined, length: number): Buffer | null {
  if (stream === undefined || stream.size < length) return null;
  return readExactly(fd, length, stream.rva);
}

function describeException(
  exception: Buffer,
  platformId: number,
): Pick<MinidumpCrash, 'exceptionCode' | 'exceptionName' | 'signal'> {
  const code = exception.readUInt32LE(EXCEPTION_CODE_OFFSET);
  const exceptionCode = hex(code);
  if (platformId === PLATFORM_LINUX) return { exceptionCode, exceptionName: signalName(code) };
  if (platformId !== PLATFORM_MAC) {
    return { exceptionCode, exceptionName: WINDOWS_EXCEPTIONS.get(code) ?? null };
  }
  const signal =
    exception.readUInt32LE(EXCEPTION_PARAMETERS_OFFSET) === EXC_CRASH
      ? signalName(exception.readUInt8(EXC_CRASH_SIGNAL_OFFSET))
      : null;
  return {
    exceptionCode,
    exceptionName: MAC_EXCEPTIONS.get(code) ?? null,
    ...(signal === null ? {} : { signal }),
  };
}

function describeProcessor(
  system: Buffer,
  architecture: MinidumpProcessor['architecture'],
): MinidumpProcessor {
  const level = system.readUInt16LE(PROCESSOR_LEVEL_OFFSET);
  const revision = system.readUInt16LE(PROCESSOR_REVISION_OFFSET);
  if (architecture === 'x64') {
    return {
      architecture,
      family: level,
      model: revision >> 8,
      stepping: revision & 0xff,
      features: hex(system.readBigUInt64LE(PROCESSOR_FEATURES_OFFSET)),
    };
  }
  const whole = level * 0x1_0000 + revision;
  return whole === 0 ? { architecture } : { architecture, revision: hex(whole) };
}

function readProgramCounter(fd: number, exception: Buffer, offset: number): bigint | null {
  const contextRva = exception.readUInt32LE(EXCEPTION_CONTEXT_RVA_OFFSET);
  const contextSize = exception.readUInt32LE(EXCEPTION_CONTEXT_SIZE_OFFSET);
  if (contextRva === 0 || contextSize < offset + ADDRESS_BYTES) return null;
  return readExactly(fd, ADDRESS_BYTES, contextRva + offset)?.readBigUInt64LE(0) ?? null;
}

function locateCrash(
  fd: number,
  moduleList: MinidumpStream | undefined,
  programCounter: bigint,
): MinidumpCrashPlace | null {
  const moduleCount = readStream(fd, moduleList, 4)?.readUInt32LE(0) ?? 0;
  if (moduleList === undefined || moduleCount === 0 || moduleCount > MAX_MODULES) return null;
  const list = readStream(fd, moduleList, 4 + moduleCount * MODULE_RECORD_BYTES);
  if (list === null) return null;

  for (let at = 4; at < list.length; at += MODULE_RECORD_BYTES) {
    const offset = programCounter - list.readBigUInt64LE(at);
    if (offset < 0n || offset >= BigInt(list.readUInt32LE(at + MODULE_SIZE_OFFSET))) continue;
    const path = readModulePath(fd, list.readUInt32LE(at + MODULE_NAME_RVA_OFFSET));
    return {
      crashedIn: 'module',
      module: asReportableAnnotationValue(path?.split(/[\\/]/).at(-1) ?? null),
      moduleOffset: hex(offset),
    };
  }
  return { crashedIn: 'outside-every-module' };
}

export function readMinidumpCrash(dumpPath: string): MinidumpCrash | null {
  return readMinidump<MinidumpCrash | null>(dumpPath, null, (fd, streams) => {
    const exception = readStream(fd, streams.get(EXCEPTION_STREAM_TYPE), EXCEPTION_STREAM_BYTES);
    const system = readStream(fd, streams.get(SYSTEM_INFO_STREAM_TYPE), SYSTEM_INFO_BYTES);
    if (exception === null || system === null) return null;
    const architecture = ARCHITECTURES.get(system.readUInt16LE(0));
    if (architecture === undefined) return null;
    const programCounter = readProgramCounter(fd, exception, architecture.programCounterOffset);
    if (programCounter === null) return null;
    const place = locateCrash(fd, streams.get(MODULE_LIST_STREAM_TYPE), programCounter);
    if (place === null) return null;
    return {
      processType: readModuleAnnotation(fd, streams, PROCESS_TYPE_ANNOTATION_KEY).value,
      ...describeException(exception, system.readUInt32LE(PLATFORM_ID_OFFSET)),
      ...place,
      processor: describeProcessor(system, architecture.name),
    };
  });
}
