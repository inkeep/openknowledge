import {
  accessSync,
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { canonicalizeForCompare } from '../util/canonicalize-for-compare.ts';
import { boundedErrnoCode } from '../util/cause-code.ts';
import { type GitConfigEntry, parseGitConfig } from './git-config-syntax.ts';

const WINDOWS_NETWORK_OR_DEVICE_ROOT = /^[\\/](?:[\\/]|\?\?[\\/])/;
const DRIVE_RELATIVE_OR_UNDECODABLE = /^[a-z]:(?![\\/])|\uFFFD/i;
const SEGMENT_WINDOWS_TRIMS = /(?:^|[\\/])(?!\.{1,2}(?:[\\/]|$))[^\\/]*[. ](?:[\\/]|$)/;

const MAX_GIT_POINTER_BYTES = 1024 * 1024;
const MAX_LINK_DEPTH = 8;
const MAX_LINKED_FILES = 64;
const MAX_SYMBOLIC_LINKS = 64;
const GIT_HEAD_BYTES = 255;

const GIT_HEAD = /^(?:ref:[ \t\r\n]*refs\/|[\da-fA-F]{40})/;
const LINKED_GIT_HEAD = /^refs[\\/]/;
const GIT_FALSE = /^(?:false|no|off|[-+]?0+)?$/i;
const INSTALL_PREFIX = '%(prefix)/';
const INCLUDE_KEY = /^include(?:if\..*)?\.path$/s;
const PATH_KEY = /^(?:core\.(?:attributesfile|excludesfile|worktree)|mailmap\.file)$/;
const STORAGE_KEY = /^extensions\.(?:objectstorage|refstorage)$/;
const STORAGE_LOCATION = /^[^:]*:\/\/(.+)$/s;

export type GitMetadataFile =
  | '.git'
  | 'HEAD'
  | 'commondir'
  | 'objects'
  | 'refs'
  | 'config'
  | 'config.worktree'
  | 'an included config file'
  | 'an ignore file'
  | 'info/exclude'
  | 'objects/info/alternates';

type GitRefusalReason =
  | 'network-path'
  | 'unresolvable-path'
  | 'malformed'
  | 'too-large'
  | 'too-many-files'
  | 'unreadable';

export interface GitReadRefusal {
  readonly reason: GitRefusalReason;
  readonly file: GitMetadataFile;
  readonly code?: string;
}

const REFUSAL_MESSAGES: Readonly<Record<GitRefusalReason, string>> = {
  'network-path': 'Git would open a network path',
  'unresolvable-path': 'Git metadata names a path that Git resolves in its own way',
  malformed: 'Git metadata is malformed',
  'too-large': 'Git metadata is over 1 MiB',
  'too-many-files': 'Git metadata leads through too many files',
  unreadable: 'Git metadata is not a readable file',
};

export function describeGitReadRefusal({ reason, file, code }: GitReadRefusal): string {
  return `${REFUSAL_MESSAGES[reason]} (${[file, code].filter(Boolean).join(', ')})`;
}

class RefusedGitMetadata extends Error {
  readonly reason: GitRefusalReason;

  constructor(reason: GitRefusalReason) {
    super(REFUSAL_MESSAGES[reason]);
    this.name = 'RefusedGitMetadata';
    this.reason = reason;
  }
}

export function isNetworkPathRefusal(cause: unknown): cause is Error {
  return cause instanceof RefusedGitMetadata && cause.reason === 'network-path';
}

export function isWindowsNetworkPath(path: string): boolean {
  return WINDOWS_NETWORK_OR_DEVICE_ROOT.test(path);
}

export interface GitSearch {
  readonly ceilings?: string;
  readonly acrossFilesystems?: boolean;
}

export function inheritedGitSearch(env: NodeJS.ProcessEnv = process.env): GitSearch {
  const across = env.GIT_DISCOVERY_ACROSS_FILESYSTEM;
  return {
    ceilings: env.GIT_CEILING_DIRECTORIES,
    acrossFilesystems: across !== undefined && !GIT_FALSE.test(across),
  };
}

interface ConsultedGitPath {
  readonly path: string;
  readonly entry: string;
  readonly openFailure?: string;
}

export interface GitFolderInspection {
  readonly refusal: GitReadRefusal | null;
  readonly ignoreRefusal: GitReadRefusal | null;
  readonly repository: {
    readonly top: string;
    readonly gitDir: string | null;
    readonly excludeFile: string | null;
  } | null;
  readonly ignoreFile: string | null;
  readonly consulted: readonly ConsultedGitPath[];
}

export function inspectGitFolder(folder: string, search: GitSearch = {}): GitFolderInspection {
  const start = canonicalizeForCompare(resolve(folder));
  const ceilings = ceilingDirectories(search.ceilings);
  const staysOnDevice = !search.acrossFilesystems && process.platform !== 'win32';
  const device = staysOnDevice ? deviceOf(start) : undefined;
  const lookUps = new PathLookUps(start);
  for (let directory = start; ; ) {
    const found = new GitMetadataInspection(start, directory, lookUps);
    if (found.endsDiscovery()) return found.result();
    const parent = dirname(directory);
    if (
      parent === directory ||
      ceilings.has(asGitSpells(parent)) ||
      (staysOnDevice && deviceOf(parent) !== device)
    )
      return found.result();
    directory = parent;
  }
}

export function refusedGitDirectory(gitDir: string): GitReadRefusal | null {
  const named = resolve(gitDir);
  const found = new GitMetadataInspection(named, named, new PathLookUps());
  found.readNamedGitDirectory(named);
  return found.result().refusal;
}

export function haveGitPathsChanged(consulted: readonly ConsultedGitPath[]): boolean {
  return consulted.some(
    ({ path, entry, openFailure }) =>
      entryAt(path) !== entry || (openFailure !== undefined && openFailureAt(path) !== openFailure),
  );
}

function entryAt(path: string): string {
  try {
    return describeEntry(path, lookUpEntry(path));
  } catch (cause) {
    return describeFailure(cause);
  }
}

function openFailureAt(path: string): string | undefined {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      readSync(fd, Buffer.alloc(1));
      return undefined;
    } finally {
      closeSync(fd);
    }
  } catch (cause) {
    return describeFailure(cause);
  }
}

function lookUpEntry(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch (cause) {
    if (boundedErrnoCode(cause) === 'ENOTDIR') return undefined;
    throw cause;
  }
}

function describeEntry(path: string, entry: BigIntStats | undefined): string {
  if (entry === undefined) return 'missing';
  const { dev, ino, mode, size, mtimeNs, ctimeNs } = entry;
  if (entry.isDirectory()) return `folder:${dev}:${ino}:${mode}`;
  const described = `entry:${dev}:${ino}:${mode}:${size}:${mtimeNs}:${ctimeNs}`;
  return entry.isSymbolicLink() ? `${described}:${readlinkSync(path)}` : described;
}

function describeFailure(cause: unknown): string {
  return `unreadable:${boundedErrnoCode(cause) ?? 'unknown'}`;
}

function asGitSpells(path: string): string {
  return sep === '\\' ? path.replaceAll('\\', '/') : path;
}

function ceilingDirectories(list: string | undefined): ReadonlySet<string> {
  const ceilings = new Set<string>();
  let keepsSpelling = false;
  for (const entry of list?.split(delimiter) ?? []) {
    if (entry === '') keepsSpelling = true;
    else if (isAbsolute(entry))
      ceilings.add(
        keepsSpelling ? entry.replace(/(.)\/$/, '$1') : asGitSpells(canonicalizeForCompare(entry)),
      );
  }
  return ceilings;
}

function deviceOf(directory: string): number | undefined {
  try {
    return statSync(directory, { throwIfNoEntry: false })?.dev;
  } catch {
    return undefined;
  }
}

type EntryKind = 'missing' | 'folder' | 'link' | 'file' | 'other';

function kindOf(entry: BigIntStats | undefined): EntryKind {
  if (entry === undefined) return 'missing';
  if (entry.isDirectory()) return 'folder';
  if (entry.isSymbolicLink()) return 'link';
  return entry.isFile() ? 'file' : 'other';
}

interface FollowedPath {
  readonly path: string;
  readonly kind: EntryKind;
}

class PathLookUps {
  readonly #folders = new Set<string>();
  readonly #consulted = new Map<string, ConsultedGitPath>();

  constructor(ownFolder?: string) {
    for (let folder = ownFolder; folder !== undefined; ) {
      this.#folders.add(folder);
      const parent = dirname(folder);
      folder = parent === folder ? undefined : parent;
    }
  }

  get consulted(): readonly ConsultedGitPath[] {
    return [...this.#consulted.values()];
  }

  kindAt(path: string): EntryKind {
    if (this.#folders.has(path)) return 'folder';
    try {
      const entry = lookUpEntry(path);
      this.#record(path, describeEntry(path, entry));
      const kind = kindOf(entry);
      if (kind === 'folder') this.#folders.add(path);
      return kind;
    } catch (cause) {
      this.#record(path, describeFailure(cause));
      throw cause;
    }
  }

  open<T>(path: string, read: (path: string) => T): T {
    try {
      return read(path);
    } catch (cause) {
      const looked = this.#consulted.get(path);
      if (looked !== undefined && !(cause instanceof RefusedGitMetadata))
        this.#consulted.set(path, { ...looked, openFailure: describeFailure(cause) });
      throw cause;
    }
  }

  follow(path: string): FollowedPath {
    const followed = this.#walk(path);
    const collapsed = resolve(path);
    if (collapsed === path) return followed;
    const opened = this.#walk(collapsed);
    if (process.platform !== 'win32') return followed;
    if (opened.path !== followed.path) throw new RefusedGitMetadata('unresolvable-path');
    return opened;
  }

  #walk(path: string): FollowedPath {
    let followed = parse(path).root;
    let kind: EntryKind = 'folder';
    const pending = namesBelow(followed, path);
    let links = 0;
    for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
      if (name === '..') {
        followed = dirname(followed);
        kind = 'folder';
        continue;
      }
      const next = join(followed, name);
      kind = this.kindAt(next);
      if (kind === 'missing') return { path: join(next, ...pending.reverse()), kind };
      if (kind !== 'link') {
        followed = next;
        continue;
      }
      links += 1;
      if (links > MAX_SYMBOLIC_LINKS) return { path, kind };
      const target = localPath(followed, readlinkSync(next));
      followed = parse(target).root;
      kind = 'folder';
      pending.push(...namesBelow(followed, target));
    }
    return { path: followed, kind };
  }

  #record(path: string, entry: string): void {
    if (!this.#consulted.has(path)) this.#consulted.set(path, { path, entry });
  }
}

function namesBelow(root: string, path: string): string[] {
  return path
    .slice(root.length)
    .split(sep === '\\' ? /[\\/]/ : sep)
    .filter((name) => name !== '' && name !== '.')
    .reverse();
}

export function withoutSymbolicLinks(path: string, ownFolder?: string): string {
  return new PathLookUps(ownFolder).follow(path).path;
}

export function followLocalGitPath(base: string, named: string, ownFolder?: string): string | null {
  try {
    return withoutSymbolicLinks(localPath(base, named), ownFolder);
  } catch (cause) {
    if (cause instanceof RefusedGitMetadata) return null;
    throw cause;
  }
}

interface PathSetting {
  readonly file: GitMetadataFile;
  readonly key: string;
  readonly named: string;
  readonly isConditional: boolean;
}

class GitMetadataInspection {
  readonly #start: string;
  readonly #top: string;
  readonly #lookUps: PathLookUps;
  #refusal: GitReadRefusal | null = null;
  #ignoreRefusal: GitReadRefusal | null = null;
  #gitDir: string | null = null;
  #excludeFile: string | null = null;
  #ignoreFile: string | null = null;
  #worktree: string | null | undefined = null;
  #pathSettings: PathSetting[] = [];
  #followed = 0;

  constructor(start: string, top: string, lookUps: PathLookUps) {
    this.#start = start;
    this.#top = top;
    this.#lookUps = lookUps;
  }

  result(): GitFolderInspection {
    const isRepository = this.#refusal !== null || this.#gitDir !== null;
    return {
      refusal: this.#refusal,
      ignoreRefusal: this.#ignoreRefusal,
      repository: isRepository
        ? {
            top: this.#workingTop(),
            gitDir: this.#gitDir,
            excludeFile: this.#excludeFile,
          }
        : null,
      ignoreFile: this.#ignoreFile,
      consulted: this.#lookUps.consulted,
    };
  }

  #workingTop(): string {
    if (typeof this.#worktree !== 'string') return this.#top;
    return isWithin(this.#worktree, this.#start) ? this.#worktree : this.#start;
  }

  endsDiscovery(): boolean {
    const found = this.#attempt('.git', () => this.#lookUps.follow(join(this.#top, '.git')));
    if (found === undefined) return true;
    if (found.kind === 'missing') return this.#readGitDirectory(this.#top);
    if (found.kind === 'folder')
      return this.#readGitDirectory(found.path) || this.#readGitDirectory(this.#top);
    const target = this.#attempt('.git', () => this.#pointedGitDirectory(found.path));
    if (target !== undefined) this.readNamedGitDirectory(target);
    return true;
  }

  readNamedGitDirectory(named: string): void {
    const gitDir = this.#attempt('.git', () => this.#follow(named));
    if (gitDir !== undefined) this.#readGitDirectory(gitDir);
  }

  #readGitDirectory(gitDir: string): boolean {
    if (this.#attempt('HEAD', () => this.#hasGitHead(join(gitDir, 'HEAD'))) === false) return false;
    const commonDir = this.#attempt('commondir', () => this.#pointedCommonDirectory(gitDir));
    if (commonDir === undefined) {
      this.#gitDir = gitDir;
      return true;
    }
    const [objects, refs] = (['objects', 'refs'] as const).map((name) =>
      this.#attempt(name, () => this.#follow(join(commonDir, name))),
    );
    if ([objects, refs].some((path) => path !== undefined && !isReachable(path)))
      return this.#refusal !== null;
    this.#gitDir = gitDir;
    const exclude = join(commonDir, 'info', 'exclude');
    if (this.#attempt('info/exclude', () => this.#follow(exclude)) !== undefined)
      this.#excludeFile = exclude;
    this.#readSettings(gitDir, commonDir);
    this.#followed = 0;
    if (objects !== undefined) this.#readAlternates(objects);
    return true;
  }

  #hasGitHead(path: string): boolean {
    const kind = this.#lookUps.kindAt(path);
    if (kind === 'link') return LINKED_GIT_HEAD.test(readlinkSync(path));
    return kind === 'file' && this.#lookUps.open(path, startsLikeGitHead);
  }

  #refuse(refusal: GitReadRefusal, setting?: string): void {
    this.#refusal ??= refusal;
    const { file } = refusal;
    if (file === 'objects' || file === 'refs' || file === 'objects/info/alternates') return;
    if (setting !== undefined && setting !== 'core.excludesfile') return;
    this.#ignoreRefusal ??= refusal;
  }

  #attempt<T>(file: GitMetadataFile, read: () => T, setting?: string): T | undefined {
    try {
      return read();
    } catch (cause) {
      this.#refuse(
        cause instanceof RefusedGitMetadata
          ? { reason: cause.reason, file }
          : { reason: 'unreadable', file, code: boundedErrnoCode(cause) },
        setting,
      );
      return undefined;
    }
  }

  #follow(path: string): string {
    return this.#lookUps.follow(path).path;
  }

  #readFile(path: string): string | undefined {
    const { path: followed, kind } = this.#lookUps.follow(path);
    return kind === 'missing' ? undefined : this.#lookUps.open(followed, readGitFile);
  }

  #pointedGitDirectory(gitFile: string): string | undefined {
    const target = /^gitdir: (.*)$/s.exec(this.#readFile(gitFile) ?? '')?.[1];
    return target === undefined ? undefined : localPath(this.#top, withoutLineEnd(target));
  }

  #pointedCommonDirectory(gitDir: string): string {
    const pointer = this.#readFile(join(gitDir, 'commondir'));
    return pointer === undefined
      ? gitDir
      : this.#follow(localPath(gitDir, withoutLineEnd(pointer)));
  }

  #mayFollowAnother(file: GitMetadataFile, depth: number): boolean {
    this.#followed += 1;
    if (depth <= MAX_LINK_DEPTH && this.#followed <= MAX_LINKED_FILES) return true;
    this.#refuse({ reason: 'too-many-files', file });
    return false;
  }

  #readSettings(gitDir: string, commonDir: string): void {
    this.#followed = 0;
    const shared = this.#readConfig('config', join(commonDir, 'config'));
    this.#followed = 0;
    const readsOwn = shared === undefined || hasWorktreeConfig(shared);
    if (readsOwn) this.#readConfig('config.worktree', join(gitDir, 'config.worktree'));
    this.#followed = 0;
    const worktree = this.#pathSettings.findLast(
      ({ file, key, named }) =>
        key === 'core.worktree' &&
        named !== '' &&
        (file === 'config.worktree' || (file === 'config' && (readsOwn || gitDir === commonDir))),
    );
    if (worktree !== undefined)
      this.#worktree = this.#attempt(worktree.file, () =>
        this.#localFolder(gitDir, worktree.named),
      );
    for (const setting of this.#pathSettings) this.#followSetting(setting, gitDir, commonDir);
  }

  #localFolder(base: string, named: string): string {
    return this.#follow(localPath(base, named));
  }

  #readConfig(
    file: GitMetadataFile,
    path: string,
    depth = 0,
    isConditional = false,
  ): readonly GitConfigEntry[] | undefined {
    if (!this.#mayFollowAnother(file, depth)) return undefined;
    const entries = this.#attempt(file, () => {
      const text = this.#readFile(path);
      const parsed = text === undefined ? [] : parseGitConfig(text);
      if (parsed === null) throw new RefusedGitMetadata('malformed');
      return parsed;
    });
    for (const { key, value } of entries ?? []) {
      if (value === null) continue;
      const named = value.replace(/^:\(optional\)/, '');
      if (INCLUDE_KEY.test(key)) {
        const included = this.#attempt(file, () => includedPath(dirname(path), named));
        if (included === undefined) continue;
        const conditional = isConditional || key !== 'include.path';
        this.#readConfig('an included config file', included, depth + 1, conditional);
      } else if (PATH_KEY.test(key) || STORAGE_KEY.test(key)) {
        if (!this.#mayFollowAnother(file, depth)) return undefined;
        this.#pathSettings.push({ file, key, named, isConditional });
      } else if (named !== value || named.startsWith(INSTALL_PREFIX)) {
        this.#attempt(file, () => localPath(path, withoutInstallPrefix(named)), key);
      }
    }
    return entries;
  }

  #followSetting(
    { file, key, named, isConditional }: PathSetting,
    gitDir: string,
    commonDir: string,
  ): void {
    if (key === 'core.worktree') {
      this.#attempt(file, () => this.#localFolder(gitDir, named));
    } else if (STORAGE_KEY.test(key)) {
      const location = STORAGE_LOCATION.exec(named)?.[1];
      if (location === undefined) return;
      const folder = this.#attempt(file, () => this.#localFolder(commonDir, location), key);
      if (key === 'extensions.objectstorage' && folder !== undefined) this.#readAlternates(folder);
    } else {
      const targets = this.#settingBases().map((base) =>
        this.#attempt(
          file,
          () => {
            const path = settingPath(base, named);
            return path === null ? null : this.#follow(path);
          },
          key,
        ),
      );
      const target = targets.at(-1);
      if (key === 'core.excludesfile' && named !== '' && target && !isConditional)
        this.#ignoreFile = target;
    }
  }

  #settingBases(): readonly (string | undefined)[] {
    if (this.#worktree === undefined) return [undefined];
    return [...new Set([this.#worktree ?? this.#top, this.#workingTop()])];
  }

  #readAlternates(objects: string, depth = 0): void {
    const file = 'objects/info/alternates';
    const text = this.#attempt(file, () => this.#readFile(join(objects, 'info', 'alternates')));
    for (const line of text?.split('\n') ?? []) {
      if (line === '' || line.startsWith('#')) continue;
      if (!this.#mayFollowAnother(file, depth + 1)) return;
      const alternate = this.#attempt(file, () => {
        if (line.startsWith('"')) throw new RefusedGitMetadata('unresolvable-path');
        return this.#localFolder(objects, line);
      });
      if (alternate !== undefined) this.#readAlternates(alternate, depth + 1);
    }
  }
}

function startsLikeGitHead(path: string): boolean {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    const start = Buffer.alloc(GIT_HEAD_BYTES);
    return GIT_HEAD.test(start.toString('latin1', 0, readSync(fd, start)));
  } finally {
    closeSync(fd);
  }
}

function isReachable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function readGitFile(path: string): string | undefined {
  const named = lstatSync(path, { throwIfNoEntry: false });
  if (named === undefined) return undefined;
  if (!named.isFile()) throw new RefusedGitMetadata('unreadable');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const entry = fstatSync(fd);
    if (!entry.isFile()) throw new RefusedGitMetadata('unreadable');
    if (entry.size > MAX_GIT_POINTER_BYTES) throw new RefusedGitMetadata('too-large');
    const text = readFileSync(fd, 'utf-8');
    if (text.includes('\0')) throw new RefusedGitMetadata('malformed');
    return text;
  } finally {
    closeSync(fd);
  }
}

function withoutLineEnd(pointer: string): string {
  let end = pointer.length;
  while (end > 0 && (pointer[end - 1] === '\n' || pointer[end - 1] === '\r')) end -= 1;
  return pointer.slice(0, end);
}

function localPath(base: string, named: string): string {
  if (isWindowsNetworkPath(named)) throw new RefusedGitMetadata('network-path');
  if (
    DRIVE_RELATIVE_OR_UNDECODABLE.test(named) ||
    (process.platform === 'win32' && SEGMENT_WINDOWS_TRIMS.test(named))
  )
    throw new RefusedGitMetadata('unresolvable-path');
  return unresolvedPath(base, named);
}

export function unresolvedPath(base: string, named: string): string {
  const { root } = parse(named);
  return root === ''
    ? `${base}${sep}${named}`
    : `${parse(resolve(base, named)).root}${named.slice(root.length)}`;
}

function isWithin(folder: string, path: string): boolean {
  const below = relative(folder, path);
  return below !== '..' && !below.startsWith(`..${sep}`) && !isAbsolute(below);
}

function hasWorktreeConfig(settings: readonly GitConfigEntry[]): boolean {
  const enabled = settings.findLast(({ key }) => key === 'extensions.worktreeconfig');
  return enabled !== undefined && !GIT_FALSE.test(enabled.value ?? 'true');
}

function withoutInstallPrefix(named: string): string {
  return named.startsWith(INSTALL_PREFIX) ? named.slice(INSTALL_PREFIX.length) : named;
}

function includedPath(base: string, named: string): string {
  const spelled = spelledPath(named);
  const path = localPath(base, spelled ?? withoutInstallPrefix(named));
  if (spelled === null) throw new RefusedGitMetadata('unresolvable-path');
  return path;
}

function settingPath(base: string | undefined, named: string): string | null {
  const path = localPath(base ?? sep, withoutInstallPrefix(named));
  const spelled = spelledPath(named);
  if (spelled !== named) return spelled === null ? null : unresolvedPath(process.cwd(), spelled);
  return base === undefined && !isAbsolute(named) ? null : path;
}

function spelledPath(named: string): string | null {
  if (named === '~' || named.startsWith('~/')) return `${gitHome()}${named.slice(1)}`;
  return named.startsWith('~') || named.startsWith(INSTALL_PREFIX) ? null : named;
}

function gitHome(): string {
  const { HOME, HOMEDRIVE, HOMEPATH, USERPROFILE } = process.env;
  if (HOME !== undefined) return HOME;
  if (process.platform !== 'win32') return homedir();
  if (HOMEDRIVE !== undefined && HOMEPATH !== undefined) {
    const home = `${HOMEDRIVE}${HOMEPATH}`;
    if (statSync(home, { throwIfNoEntry: false })?.isDirectory()) return home;
  }
  return USERPROFILE ?? homedir();
}
