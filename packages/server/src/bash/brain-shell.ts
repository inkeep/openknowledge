import { Buffer } from 'node:buffer';
import { posix } from 'node:path';
import type { BrainReadClient } from '@inkeep/openknowledge-core/brain-reads';
import {
  escapeNameForDisplay,
  holdsStrayTagCharacter,
} from '@inkeep/openknowledge-core/unsafe-name-characters';
import type {
  Bash,
  BashExecResult,
  BashOptions,
  Command,
  CommandName,
  CpOptions,
  ExecResult,
  FsStat,
  IFileSystem,
  LineMatcherFactory,
} from 'just-bash/browser';
import { BUILT_IN_COMPONENTS } from '../component-reference.ts';
import { BRAIN_ROOT, PREVIOUS_PROJECT_ROOT } from '../mcp/brain/shared/mount-root.ts';
import { decodeByteRuns, type RecalledTexts, withBrainReadTexts } from './brain-read-text.ts';
import { componentsCommand } from './components-command.ts';
import {
  type BrainConnection,
  basesWithWhatWasShown,
  rememberReads,
  type SeenHeadVersion,
} from './connection-views.ts';
import {
  type AssetReadNote,
  CrdtFileSystem,
  type CrdtFileSystemDeps,
  noEntry,
  type ReadBudget,
  type ReaderSizing,
  type ReadLogEntry,
  resolveShellPath,
  type StagedChanges,
  type StoredAssetRef,
} from './crdt-fs.ts';
import type { GivenPages } from './given-pages.ts';
import { grepSearch } from './grep-needles.ts';
import { createHtmlToMarkdownCommand } from './html-to-markdown.ts';
import {
  indexAssetReasons,
  namedOperands,
  type OperandEndings,
  redirectsOutputTo,
} from './named-operands.ts';
import { overflowingWriter } from './overflowing-writer.ts';
import { execSettled, type Refusal, RefusalLog, refusalOf } from './refusals.ts';
import { rgSearch } from './rg-needles.ts';
import { SearchClock } from './search-clock.ts';
import type { SearchLiterals } from './search-literals.ts';

export { BRAIN_ROOT, PREVIOUS_PROJECT_ROOT };

const BRAIN_HOME = '/home/agent';
const DEV_NULL = '/dev/null';
const PROCESS_SUBSTITUTION_DIR = '/dev/fd/';

export const BRAIN_COMMANDS = [
  'echo',
  'cat',
  'printf',
  'ls',
  'mkdir',
  'rmdir',
  'touch',
  'rm',
  'cp',
  'mv',
  'ln',
  'chmod',
  'pwd',
  'readlink',
  'head',
  'tail',
  'wc',
  'stat',
  'grep',
  'fgrep',
  'egrep',
  'rg',
  'sed',
  'awk',
  'sort',
  'uniq',
  'comm',
  'cut',
  'paste',
  'tr',
  'rev',
  'nl',
  'fold',
  'expand',
  'unexpand',
  'strings',
  'split',
  'column',
  'join',
  'tee',
  'find',
  'basename',
  'dirname',
  'tree',
  'du',
  'env',
  'printenv',
  'alias',
  'unalias',
  'history',
  'xargs',
  'true',
  'false',
  'clear',
  'bash',
  'sh',
  'jq',
  'base64',
  'diff',
  'date',
  'sleep',
  'timeout',
  'time',
  'seq',
  'expr',
  'md5sum',
  'sha1sum',
  'sha256sum',
  'file',
  'html-to-markdown',
  'help',
  'which',
  'tac',
  'hostname',
  'whoami',
  'od',
  'gzip',
  'gunzip',
  'zcat',
] as const satisfies readonly CommandName[];

const DEV_NULL_STAT: FsStat = {
  isFile: true,
  isDirectory: false,
  isSymbolicLink: false,
  mode: 0o666,
  size: 0,
  mtime: new Date(0),
};

export class RefusingBaseFileSystem implements IFileSystem {
  private readonly refusals: RefusalLog;

  constructor(refusals: RefusalLog) {
    this.refusals = refusals;
  }

  private refuse(op: string, path: string): Error {
    return this.refusals.refuse('outside-brain', op, path);
  }

  async readFile(path: string): Promise<string> {
    if (path === DEV_NULL) return '';
    throw noEntry('open', path);
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    if (path === DEV_NULL) return new Uint8Array();
    throw noEntry('open', path);
  }

  async writeFile(path: string): Promise<void> {
    if (path.startsWith(PROCESS_SUBSTITUTION_DIR)) throw noEntry('open', path);
    if (path !== DEV_NULL) throw this.refuse('open', path);
  }

  async appendFile(path: string): Promise<void> {
    if (path !== DEV_NULL) throw this.refuse('open', path);
  }

  async exists(path: string): Promise<boolean> {
    return path === DEV_NULL;
  }

  async stat(path: string): Promise<FsStat> {
    if (path === DEV_NULL) return DEV_NULL_STAT;
    throw noEntry('stat', path);
  }

  lstat(path: string): Promise<FsStat> {
    return this.stat(path);
  }

  async readdir(path: string): Promise<string[]> {
    throw noEntry('scandir', path);
  }

  async realpath(path: string): Promise<string> {
    if (path === DEV_NULL || path === '/') return path;
    throw noEntry('realpath', path);
  }

  async readlink(path: string): Promise<string> {
    throw noEntry('readlink', path);
  }

  resolvePath(base: string, path: string): string {
    return resolveShellPath(base, path);
  }

  getAllPaths(): string[] {
    return [];
  }

  async mkdir(path: string): Promise<void> {
    throw this.refuse('mkdir', path);
  }

  async rm(path: string): Promise<void> {
    throw this.refuse('rm', path);
  }

  async cp(_src: string, dest: string): Promise<void> {
    throw this.refuse('cp', dest);
  }

  async mv(_src: string, dest: string): Promise<void> {
    throw this.refuse('rename', dest);
  }

  async chmod(path: string): Promise<void> {
    throw this.refuse('chmod', path);
  }

  async symlink(_target: string, linkPath: string): Promise<void> {
    throw this.refuse('symlink', linkPath);
  }

  async link(_existingPath: string, newPath: string): Promise<void> {
    throw this.refuse('link', newPath);
  }

  async utimes(path: string): Promise<void> {
    throw this.refuse('utimes', path);
  }
}

const EXEC_OUTPUT_LIMIT_BYTES = 512 * 1024;
// UPSTREAM(just-bash@3.6.5+da9829769ae9): maxOutputSize counts retained output and redirects, refunds bytes passed to the next pipeline stage and caps buffered pipeline input. Keep it above the largest page and measure final output separately.
const EXEC_PIPE_LIMIT_BYTES = 8 * 1024 * 1024;
export const EXEC_DEADLINE_MS = 60_000;
const EXEC_WORK_BUDGET = 100_000;

const EXEC_LIMITS = {
  maxCommandCount: 10_000,
  maxLoopIterations: 1_000_000,
  maxAwkIterations: 10_000,
  maxSedIterations: 10_000,
  maxJqIterations: 10_000,
  maxGlobOperations: 100_000,
  maxOutputSize: EXEC_PIPE_LIMIT_BYTES,
  maxStringLength: 10 * 1024 * 1024,
  maxHeredocSize: 10 * 1024 * 1024,
  maxLiveBytes: 48 * 1024 * 1024,
} as const satisfies NonNullable<BashOptions['executionLimits']>;

const REDIRECT_WRITER = 'redirection';

const BUDGET_LIMITS = {
  recursion:
    'nesting depth in one call, such as nested shell calls or deeply nested JSON or awk programs',
  commands: 'shell operations in one call',
  iterations:
    'loop iterations in one call, 10,000 records read by one awk command, or 10,000 steps of one awk loop, one sed cycle or one jq command, where jq counts each expression it evaluates',
  // UPSTREAM(just-bash@3.6.5+da9829769ae9): each variable, array item and argument slot costs 128 bytes plus two bytes per UTF-16 unit of its key and value against maxLiveBytes.
  string_length:
    'text or working memory held at once in one call, intermediate values included, or the input one awk command reads from all its files together. Each stored variable, array item and argument also counts 128 bytes beyond its text',
  regex_size:
    '16,384 UTF-16 code units in one regular expression or combined pattern list, before and after translation',
  glob_operations: 'file name matches in one call',
  substitution_depth: 'nested shell substitutions',
  array_elements: 'items in one array',
  file_descriptors: 'open files in one call',
} satisfies Record<Exclude<BashExecResult['limitType'], 'output_size' | undefined>, string>;

function sleepUntilAborted(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    signal.addEventListener('abort', wake, { once: true });
  });
}

type ShellRuntime = typeof import('just-bash/browser');

let shellRuntime: Promise<ShellRuntime> | undefined;

export function loadShellRuntime(): Promise<ShellRuntime> {
  shellRuntime ??= import('just-bash/browser');
  return shellRuntime;
}

function insideBrain(path: string): boolean {
  return path === BRAIN_ROOT || path.startsWith(`${BRAIN_ROOT}/`);
}

function brainMounts(shell: ShellRuntime, base: IFileSystem, project: CrdtFileSystem): IFileSystem {
  // UPSTREAM(just-bash@3.6.5+da9829769ae9): a copy across mounts reads its source before it writes its destination, so a source the project will not hand over pre-empts a destination the base refuses.
  class DestinationFirstMounts extends shell.MountableFs {
    override async exists(path: string): Promise<boolean> {
      await project.letOthersIn();
      return super.exists(path);
    }

    override async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
      const leaving =
        insideBrain(this.resolvePath('/', src)) && !insideBrain(this.resolvePath('/', dest));
      if (leaving && (await this.lstat(src)).isFile) await this.writeFile(dest, new Uint8Array());
      return super.cp(src, dest, options);
    }

    override async symlink(target: string, linkPath: string): Promise<void> {
      const link = this.resolvePath('/', linkPath);
      if (!target.startsWith('/') || !insideBrain(link)) return super.symlink(target, linkPath);
      const relative = posix.relative(posix.dirname(link), this.resolvePath('/', target));
      return super.symlink(relative === '' ? '.' : relative, linkPath);
    }
  }
  return new DestinationFirstMounts({
    base,
    mounts: [{ mountPoint: BRAIN_ROOT, filesystem: project }],
  });
}

function readerSized(project: CrdtFileSystem, name: 'head' | 'tail' | 'wc'): Command {
  return {
    name,
    streaming: name === 'head',
    execute: (args, context) => {
      const bundled = context.origCommand;
      if (!bundled) {
        return Promise.resolve({
          stdout: '',
          stderr: `bash: ${name}: command not found\n`,
          exitCode: 127,
        });
      }
      if (name === 'wc')
        return project.searchingFor({ needles: undefined, skipBinary: false, summary: true }, () =>
          bundled(args),
        );
      return project.sizedForReading(() => bundled(args));
    },
  };
}

const NAME_LISTING_OPTION =
  /^-(?:[aA1FhrRd]+|-all|-almost-all|-classify|-directory|-human-readable|-recursive|-reverse)$/;

function listsNamesOnly(args: readonly string[]): boolean {
  const operandsFrom = args.indexOf('--');
  const options = operandsFrom < 0 ? args : args.slice(0, operandsFrom);
  return options.every((arg) => !arg.startsWith('-') || NAME_LISTING_OPTION.test(arg));
}

function nameListing(project: CrdtFileSystem): Command {
  return {
    name: 'ls',
    execute: (args, context) => {
      const bundled = context.origCommand;
      if (!bundled) {
        return Promise.resolve({
          stdout: '',
          stderr: 'bash: ls: command not found\n',
          exitCode: 127,
        });
      }
      return listsNamesOnly(args) ? project.listingNames(() => bundled(args)) : bundled(args);
    },
  };
}

function withoutWalkSizing(args: readonly string[]): string[] {
  const names = args.some((arg) => arg === '--max-filesize' || arg.startsWith('--max-filesize='));
  return names ? [...args] : ['--max-filesize=0', ...args];
}

function prefilteredSearch(
  project: CrdtFileSystem,
  clock: SearchClock,
  name: 'grep' | 'egrep' | 'fgrep' | 'rg',
): Command {
  const sizing: ReaderSizing = name === 'rg' ? 'bounded' : 'streaming';
  return {
    name,
    streaming: name !== 'rg',
    execute: (args, context) => {
      const bundled = context.origCommand;
      if (!bundled) {
        return Promise.resolve({
          stdout: '',
          stderr: `bash: ${name}: command not found\n`,
          exitCode: 127,
        });
      }
      const search = name === 'rg' ? rgSearch(args) : grepSearch(name, args);
      const run = name === 'rg' ? withoutWalkSizing(args) : args;
      return project.sizedForReading(
        () => clock.time(() => project.searchingFor(search, () => bundled(run))),
        sizing,
      );
    },
  };
}

export interface BrainBashOptions {
  readonly refusals?: RefusalLog;
  readonly signal?: AbortSignal;
  readonly lineMatcherFactory?: LineMatcherFactory;
  readonly searchLiterals?: SearchLiterals;
}

export async function createBrainBash(
  base: IFileSystem,
  project: CrdtFileSystem,
  {
    signal,
    lineMatcherFactory,
    searchLiterals,
    refusals = new RefusalLog(),
  }: BrainBashOptions = {},
): Promise<Bash> {
  const shell = await loadShellRuntime();
  const clock = project.searchClock ?? new SearchClock();
  return new shell.Bash({
    fs: brainMounts(shell, base, project),
    cwd: BRAIN_ROOT,
    env: { HOME: BRAIN_HOME },
    commands: [...BRAIN_COMMANDS],
    customCommands: [
      componentsCommand(BUILT_IN_COMPONENTS),
      createHtmlToMarkdownCommand(refusals, EXEC_PIPE_LIMIT_BYTES),
      nameListing(project),
      readerSized(project, 'wc'),
      readerSized(project, 'head'),
      readerSized(project, 'tail'),
      prefilteredSearch(project, clock, 'rg'),
      prefilteredSearch(project, clock, 'grep'),
      prefilteredSearch(project, clock, 'egrep'),
      prefilteredSearch(project, clock, 'fgrep'),
    ],
    python: false,
    javascript: false,
    executionLimits: EXEC_LIMITS,
    ...(signal ? { sleep: (ms: number) => sleepUntilAborted(signal, ms) } : {}),
    ...(lineMatcherFactory ? { lineMatcherFactory } : {}),
    ...(searchLiterals ? { trace: searchLiterals.trace } : {}),
  });
}

function overflowingWrite(
  project: CrdtFileSystem,
  script: string,
  cwd: string | undefined,
  stderr: string,
): string | undefined {
  const target = project.openedWriteTarget();
  const writer = overflowingWriter(stderr);
  if (target === undefined || writer === undefined) return undefined;
  return redirectsOutputTo(
    script,
    cwd ?? BRAIN_ROOT,
    `${BRAIN_ROOT}/${target}`,
    writer === REDIRECT_WRITER ? undefined : writer,
  )
    ? target
    : undefined;
}

function meterWork(
  bash: Bash,
  project: CrdtFileSystem,
  stop: AbortController,
  stopped: () => boolean,
  refusals: RefusalLog,
): void {
  let spent = 0;
  const run = bash.exec.bind(bash);
  const metered = (extra: AbortSignal | undefined): AbortSignal => {
    const controller = new AbortController();
    let halted = false;
    Object.defineProperty(controller.signal, 'aborted', {
      get: () => {
        spent += 1;
        if (spent > EXEC_WORK_BUDGET) stop.abort();
        if (!halted && (stopped() || extra?.aborted)) {
          halted = true;
          controller.abort();
        }
        return halted;
      },
    });
    return controller.signal;
  };
  bash.exec = async (script, options) => {
    const result = await run(script, { ...options, signal: metered(options?.signal) });
    if (result.limitType === undefined) return result;
    if (result.limitType === 'output_size') {
      const writing = overflowingWrite(project, script, options?.cwd, result.stderr);
      refusals.refuse('output-too-large', 'exec', writing ?? '');
    } else {
      refusals.refuse('exec-budget-exceeded', 'exec', '', BUDGET_LIMITS[result.limitType]);
    }
    stop.abort();
    return result;
  };
}

function brainDirectory(
  bash: Bash,
  project: CrdtFileSystem,
  cwd: string | undefined,
): string | undefined {
  const path = bash.fs.resolvePath(BRAIN_ROOT, cwd ?? '.');
  if (!insideBrain(path)) return undefined;
  return project.holdsFolder(path.slice(BRAIN_ROOT.length)) ? path : undefined;
}

export interface BrainCommandInput {
  readonly projectReads?: BrainReadClient;
  readonly recalledTexts?: RecalledTexts;
  readonly givenPages?: GivenPages;
  readonly store: Omit<
    CrdtFileSystemDeps,
    | 'refusals'
    | 'connection'
    | 'readBudget'
    | 'base'
    | 'expectedHeads'
    | 'givenPages'
    | 'searchClock'
    | 'signal'
  >;
  readonly command: string;
  readonly stdin?: string;
  readonly cwd?: string;
  readonly connection?: BrainConnection;
  readonly base?: ReadonlyMap<string, SeenHeadVersion>;
  readonly expectedHeads?: CrdtFileSystemDeps['expectedHeads'];
  readonly readBudget?: ReadBudget;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly searchClock?: SearchClock;
  readonly searchLiterals?: SearchLiterals;
  readonly env?: Readonly<Record<string, string>>;
  readonly refuseUnreadOverwrites?: boolean;
  readonly refuseUnreadableFrontmatter?: boolean;
  readonly lineMatcherFactory?: LineMatcherFactory;
}

export interface FileRead {
  readonly path: string;
  readonly type: string;
  readonly size: number;
  readonly stored?: StoredAssetRef;
}

interface BrainCommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly cwd: string;
  readonly reads: readonly ReadLogEntry[];
  readonly assetReads: readonly AssetReadNote[];
  readonly filesRead: readonly FileRead[];
  readonly namesWithTagCharacters: readonly string[];
}

function filesReadBy(command: string, cwd: string, project: CrdtFileSystem): FileRead[] {
  const binary = project
    .assetReads()
    .filter((note) => note.outcome === 'binary' || note.outcome === 'not-utf8');
  if (binary.length === 0) return [];
  const named = namedOperands(command, cwd);
  return binary
    .filter((note) => named.has(`${BRAIN_ROOT}/${note.path}`))
    .map(({ path, type, size }) => {
      const stored = project.storedAsset(path);
      return { path, type, size, ...(stored === undefined ? {} : { stored }) };
    });
}

export const BINARY_READ_REASON = 'binary file, not readable as text';

export const NOT_UTF8_READ_REASON = 'not valid UTF-8 throughout, not readable as text';

const MISSING_FILE_LINE = /^([^\s:]+): (.+): No such file or directory$/;
const DENIED_FILE_LINE = /^([^\s:]+): EACCES: permission denied, open '\/(.+)'$/;
const UNCOPIED_PREFIX = "cp: cannot copy '";
const UNCOPIED_SEPARATOR = "': EACCES: permission denied, cp '/";
const UNOPENED_FILE_LINE = /^(.+): cannot open \(No such file or directory\)$/;
const UNREADABLE_FILE_LINE = /^rg: (.+): Unable to read file$/;
const STDOUT_ERROR_COMMANDS: ReadonlySet<string> = new Set([
  'md5sum',
  'sha1sum',
  'sha256sum',
  'sha512sum',
]);

function assetReadReason(note: AssetReadNote, listed: boolean): string {
  switch (note.outcome) {
    case 'binary':
      return listed ? `${BINARY_READ_REASON} (see filesRead)` : BINARY_READ_REASON;
    case 'not-utf8':
      return listed ? `${NOT_UTF8_READ_REASON} (see filesRead)` : NOT_UTF8_READ_REASON;
    case 'not-ready':
    case 'not-copied':
      return 'upload not finished yet';
    case 'stopped':
    case 'stopped-not-copied':
      return 'upload stopped, upload the file again';
    case 'unreadable':
      return 'could not be read, try again';
  }
}

function assetReadReasons(
  notes: readonly AssetReadNote[],
  filesRead: readonly FileRead[],
): Map<string, string> {
  const listed = new Set(filesRead.map((file) => file.path));
  const reasons = new Map<string, string>();
  for (const note of notes) {
    if (!reasons.has(note.path))
      reasons.set(note.path, assetReadReason(note, listed.has(note.path)));
  }
  return reasons;
}

function brainRelative(path: string): string | undefined {
  return path.startsWith(`${BRAIN_ROOT}/`) ? path.slice(BRAIN_ROOT.length + 1) : undefined;
}

function uncopiedFileLine(line: string): readonly [shown: string, path: string] | undefined {
  if (!line.startsWith(UNCOPIED_PREFIX) || !line.endsWith("'")) return undefined;
  const at = line.lastIndexOf(UNCOPIED_SEPARATOR, line.length - UNCOPIED_SEPARATOR.length - 2);
  if (at <= UNCOPIED_PREFIX.length) return undefined;
  return [line.slice(UNCOPIED_PREFIX.length, at), line.slice(at + UNCOPIED_SEPARATOR.length, -1)];
}

function shownPathReason(
  shown: string,
  cwd: string,
  named: Pick<ReadonlySet<string>, 'has'>,
  operandEndings: OperandEndings,
  reasonForTail: (tail: string) => string | undefined,
  reasons: ReadonlyMap<string, string>,
): string | undefined {
  const resolved = posix.resolve(cwd, shown);
  const direct = brainRelative(resolved);
  if (direct !== undefined && reasons.has(direct)) return reasons.get(direct);
  if (shown.startsWith('/') || named.has(resolved)) return undefined;
  const normalized = posix.normalize(shown);
  const ending = operandEndings.endingIn(`/${normalized}`);
  if (ending.kind === 'no-operand') return reasonForTail(normalized.replace(/^(?:\.\.\/)+/, ''));
  const carried = ending.listedPath === undefined ? undefined : brainRelative(ending.listedPath);
  return carried === undefined ? undefined : reasons.get(carried);
}

function explainAssetReadLines(
  text: string,
  stream: 'stdout' | 'stderr',
  reasonOf: (shown: string) => string | undefined,
  reasons: ReadonlyMap<string, string>,
): string {
  return text
    .split('\n')
    .map((line) => {
      const missing = MISSING_FILE_LINE.exec(line);
      if (missing && (stream === 'stderr' || STDOUT_ERROR_COMMANDS.has(missing[1] as string))) {
        const reason = reasonOf(missing[2] as string);
        return reason === undefined ? line : `${missing[1]}: ${missing[2]}: ${reason}`;
      }
      const denied = stream === 'stderr' ? DENIED_FILE_LINE.exec(line) : null;
      if (denied) {
        const reason = reasons.get(denied[2] as string);
        return reason === undefined ? line : `${denied[1]}: ${denied[2]}: ${reason}`;
      }
      const uncopied = stream === 'stderr' ? uncopiedFileLine(line) : undefined;
      if (uncopied) {
        const [shown, path] = uncopied;
        const reason = reasons.get(path);
        return reason === undefined ? line : `cp: ${shown}: ${reason}`;
      }
      const unreadable = stream === 'stderr' ? UNREADABLE_FILE_LINE.exec(line) : null;
      if (unreadable) {
        const reason = reasonOf(unreadable[1] as string);
        return reason === undefined ? line : `rg: ${unreadable[1]}: ${reason}`;
      }
      const unopened = stream === 'stdout' ? UNOPENED_FILE_LINE.exec(line) : null;
      if (unopened) {
        const reason = reasonOf(unopened[1] as string);
        return reason === undefined ? line : `${unopened[1]}: ${reason}`;
      }
      return line;
    })
    .join('\n');
}

function explainAssetReads(
  output: { readonly stdout: string; readonly stderr: string },
  command: string,
  cwd: string,
  notes: readonly AssetReadNote[],
  filesRead: readonly FileRead[],
): { stdout: string; stderr: string } {
  const reasons = assetReadReasons(notes, filesRead);
  if (reasons.size === 0) return { ...output };
  const named = namedOperands(command, cwd);
  const operandEndings = named.endingsOf(
    [...reasons.keys()].map((path) => `${BRAIN_ROOT}/${path}`),
  );
  const reasonForTail = indexAssetReasons(reasons);
  const reasonOf = (shown: string) =>
    shownPathReason(shown, cwd, named, operandEndings, reasonForTail, reasons);
  return {
    stdout: explainAssetReadLines(output.stdout, 'stdout', reasonOf, reasons),
    stderr: explainAssetReadLines(output.stderr, 'stderr', reasonOf, reasons),
  };
}

const MISSING_PATH = 'No such file or directory';
const PREVIOUS_MOUNT_OPERAND = new RegExp(`(?:^|[\\s'"])${PREVIOUS_PROJECT_ROOT}[/\\s'":]`);
const PREVIOUS_MOUNT_HINT = ` (the brain is at ${BRAIN_ROOT}, the folder earlier releases called ${PREVIOUS_PROJECT_ROOT}: use ${BRAIN_ROOT} instead)`;

function missesPreviousMount(line: string): boolean {
  const missing = line.lastIndexOf(MISSING_PATH);
  return missing > 0 && PREVIOUS_MOUNT_OPERAND.test(line.slice(0, missing));
}

function withPreviousMountHint(output: { readonly stdout: string; readonly stderr: string }): {
  stdout: string;
  stderr: string;
} {
  const lines = output.stderr.split('\n');
  const missed = lines.findIndex(missesPreviousMount);
  if (missed !== -1) lines[missed] = `${lines[missed]}${PREVIOUS_MOUNT_HINT}`;
  return { stdout: output.stdout, stderr: missed === -1 ? output.stderr : lines.join('\n') };
}

const ACCENT_HINT_LIMIT = 3;

function respelledPaths(typed: readonly string[], stored: () => readonly string[]): string[] {
  const wanted = new Set(
    typed.filter((path) => /[^\p{ASCII}]/u.test(path)).map((path) => path.normalize()),
  );
  if (!wanted.size) return [];
  const matches = stored().filter((path) => wanted.has(path.normalize()));
  return Array.from(Map.groupBy(matches, (path) => path.normalize()).values()).flatMap((paths) =>
    paths.length === 1 ? paths : [],
  );
}

function withFoldersAbove(path: string): string[] {
  return path.split('/').map((_, index, names) => names.slice(0, index + 1).join('/'));
}

export function accentHint(stored: string): string {
  const quoted = `${BRAIN_ROOT}/${stored}`.replace(/[^\w ./-]/g, (char) => {
    const code = char.charCodeAt(0).toString(16);
    return char > '\x7f' ? `\\u${code.padStart(4, '0')}` : `\\x${code.padStart(2, '0')}`;
  });
  return `${escapeNameForDisplay(stored)} uses a different accent encoding, so try $'${quoted}'\n`;
}

function overOutputLimit(output: { readonly stdout: string; readonly stderr: string }): boolean {
  return (
    Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr) > EXEC_OUTPUT_LIMIT_BYTES
  );
}

export type BrainCommandResult = BrainCommandOutput & {
  readonly respelled?: readonly string[];
  readonly missed?: readonly string[];
  readonly missedMore?: boolean;
  readonly listed?: readonly string[];
  readonly listingIncomplete?: boolean;
} & (
    | { readonly refusal: undefined; readonly changes: StagedChanges }
    | { readonly refusal: Refusal; readonly changes: undefined }
  );

export async function runBrainCommand(input: BrainCommandInput): Promise<BrainCommandResult> {
  const refusals = new RefusalLog();
  const { connection, base, readBudget, expectedHeads } = input;
  const since = connection?.views.mark();
  const searchClock = input.searchClock ?? new SearchClock();
  const stop = new AbortController();
  const project = new CrdtFileSystem({
    ...(input.projectReads === undefined
      ? input.store
      : withBrainReadTexts(input.store, input.projectReads, stop.signal, {
          ...(input.recalledTexts === undefined ? {} : { recalled: input.recalledTexts }),
          ...(input.givenPages === undefined ? {} : { given: input.givenPages }),
        })),
    ...(input.givenPages === undefined ? {} : { givenPages: input.givenPages }),
    refusals,
    connection,
    base: connection && base ? basesWithWhatWasShown(connection, base) : base,
    readBudget,
    expectedHeads,
    searchClock,
    signal: stop.signal,
    ...(input.refuseUnreadableFrontmatter ? { guardsFrontmatter: true } : {}),
  });
  const bash = await createBrainBash(new RefusingBaseFileSystem(refusals), project, {
    refusals,
    signal: stop.signal,
    ...(input.lineMatcherFactory === undefined
      ? {}
      : { lineMatcherFactory: input.lineMatcherFactory }),
    ...(input.searchLiterals === undefined ? {} : { searchLiterals: input.searchLiterals }),
  });
  const halt = () => stop.abort();
  const deadlineMs = input.deadlineMs ?? EXEC_DEADLINE_MS;
  const deadlineAt = performance.now() + deadlineMs;
  const timer = setTimeout(halt, deadlineMs);
  const stopped = () => {
    if (performance.now() >= deadlineAt) halt();
    return stop.signal.aborted;
  };
  if (input.signal?.aborted) halt();
  input.signal?.addEventListener('abort', halt, { once: true });
  meterWork(bash, project, stop, stopped, refusals);
  try {
    const cwd = brainDirectory(bash, project, input.cwd);
    if (cwd === undefined) {
      const requested = bash.fs.resolvePath(BRAIN_ROOT, input.cwd ?? '.');
      refusals.refuse(insideBrain(requested) ? 'cwd-not-found' : 'outside-brain', 'cd', requested);
    }
    const run: ExecResult =
      cwd === undefined
        ? {
            stdout: '',
            stderr: `bash: cd: ${input.cwd}: No such file or directory\n`,
            exitCode: 1,
          }
        : await execSettled(bash, input.command, {
            cwd,
            env: { ...input.env },
            stdin: input.stdin,
          });
    const shellCwd = cwd ?? BRAIN_ROOT;
    const assetReads = project.assetReads();
    const filesRead = filesReadBy(input.command, shellCwd, project);
    const decoded = { stdout: decodeByteRuns(run.stdout), stderr: decodeByteRuns(run.stderr) };
    const shown = overOutputLimit(decoded)
      ? decoded
      : withPreviousMountHint(
          explainAssetReads(decoded, input.command, shellCwd, assetReads, filesRead),
        );
    if (overOutputLimit(shown)) refusals.refuse('output-too-large', 'exec', '');
    if (stopped()) refusals.refuse('exec-budget-exceeded', 'exec', '');
    if (input.refuseUnreadOverwrites && refusals.entries().length === 0)
      project.refuseUnreadOverwrites();
    if (refusals.entries().length === 0) project.refuseSecretFiles();
    if (refusals.entries().length === 0) project.refuseInadmissibleLinks();
    if (refusals.entries().length === 0) {
      await project.stageAssetLinkRewrites(stop.signal).catch((error: unknown) => {
        if (refusals.entries().length === 0) throw error;
      });
      if (stopped()) refusals.refuse('exec-budget-exceeded', 'exec', '');
    }
    if (input.refuseUnreadableFrontmatter && refusals.entries().length === 0)
      project.refuseUnreadableFrontmatter();
    const output = {
      ...shown,
      exitCode: run.exitCode,
      cwd: shellCwd,
      reads: project.readLog(),
      assetReads,
      filesRead,
      namesWithTagCharacters:
        holdsStrayTagCharacter(shown.stdout) || holdsStrayTagCharacter(shown.stderr)
          ? project.namesWhere(holdsStrayTagCharacter)
          : [],
    };
    const missed = project.missed();
    const missedMore = project.missedPastLimit();
    const listed = project.listed();
    const refusedWith = (refusal: Refusal) => ({
      ...output,
      exitCode: output.exitCode || 1,
      refusal,
      respelled:
        refusal.code === 'case-clash'
          ? respelledPaths(withFoldersAbove(refusal.path), () => project.originalPaths())
          : [],
      changes: undefined,
      missed,
      missedMore,
      listed,
    });
    const [refusal] = refusals.entries();
    if (refusal) return refusedWith(refusal);
    const found = respelledPaths(missed, () => project.paths().map((path) => path.slice(1))).filter(
      (path) => !missed.includes(path),
    );
    const hints = found
      .filter((path) => !found.some((other) => other.startsWith(`${path}/`)))
      .slice(0, ACCENT_HINT_LIMIT)
      .map(accentHint);
    if (hints.length) {
      const separator = output.stderr && !output.stderr.endsWith('\n') ? '\n' : '';
      const stderr = output.stderr + separator + hints.join('');
      if (!overOutputLimit({ stdout: output.stdout, stderr })) output.stderr = stderr;
    }
    const printed = output.stderr ? `${output.stdout}\n${output.stderr}` : output.stdout;
    try {
      output.reads = await project.readsShown(printed, input.command);
    } catch (error) {
      if (!stopped()) throw error;
      return refusedWith(refusalOf('exec-budget-exceeded', 'exec', ''));
    }
    const changes = project.stagedChanges(printed);
    if (stopped()) return refusedWith(refusalOf('exec-budget-exceeded', 'exec', ''));
    const destinations = changes.wrote.flatMap(({ op, path }) =>
      op === 'delete' || op === 'update' ? [] : withFoldersAbove(path),
    );
    if (connection) rememberReads(connection, output, since, base);
    return {
      ...output,
      refusal: undefined,
      changes,
      respelled: respelledPaths(destinations, () => project.originalPaths()),
      ...(project.listingIncomplete ? { listingIncomplete: true } : {}),
      missed,
      missedMore,
      listed,
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', halt);
    halt();
  }
}
