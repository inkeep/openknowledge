import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { parseFrontmatterRecord } from '@inkeep/openknowledge-core';
import {
  AGENT_CONFIG_FILES,
  AGENT_CONFIG_FOLDERS,
  AGENT_SKILL_HOMES,
  RUNNABLE_FRONTMATTER_KEYS,
} from '@inkeep/openknowledge-core/acp/agent-config';
import { inspectGitRepository } from '@inkeep/openknowledge-core/git-repository';
import { isNeverSyncedInboundPath, isRelativePathOutsideRoot } from '@inkeep/openknowledge-server';
import { withYamlMerges } from './skill-mirror.ts';

const RUNNABLE_FILES = Object.keys(AGENT_CONFIG_FILES);
const OPENCODE_FILES = RUNNABLE_FILES.filter(
  (file) => file === 'opencode.json' || file === 'opencode.jsonc' || file.startsWith('.opencode/'),
);
const RUNNABLE_FOLDERS = Object.keys(AGENT_CONFIG_FOLDERS);
const OPENCODE_FOLDERS = RUNNABLE_FOLDERS.filter((path) => path.startsWith('.opencode/'));
const OPENCODE_MANIFEST = join('.opencode', 'package.json');
const GENERATED_OPENCODE_MANIFEST =
  /^\s*\{\s*"dependencies":\s*\{\s*"@opencode-ai\/plugin":\s*"\d+\.\d+\.\d+"\s*\}\s*\}\s*$/;
const MARKDOWN_FOLDERS = ['skills', 'agents', 'commands'] as const;
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set(['.git', 'node_modules']);
const MAX_DEPTH = 16;
const MAX_ENTRIES = 50_000;
const MAX_MS = 5_000;

type Kind = 'file' | 'directory' | null;

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

async function kindOf(path: string, entry?: Dirent): Promise<Kind> {
  const target = entry === undefined || entry.isSymbolicLink() ? await stat(path) : entry;
  return target.isDirectory() ? 'directory' : target.isFile() ? 'file' : null;
}

type Inspect = <T>(look: Promise<T>, otherwise: T) => Promise<T>;

function declaresRunnable(text: string): boolean {
  if (!/^---(?!-)/.test(text.trimStart())) return false;
  const declared = parseFrontmatterRecord(text);
  if (declared === null) return true;
  return Object.keys(withYamlMerges(declared)).some((key) => RUNNABLE_FRONTMATTER_KEYS.has(key));
}

type MarkdownMode = (typeof MARKDOWN_FOLDERS)[number];
type Mode = 'notes' | 'runnable' | MarkdownMode;

function markdownFolder(name: string): Mode | undefined {
  return MARKDOWN_FOLDERS.find((folder) => folder === name);
}

function agentHome(name: string): string | undefined {
  const home = name.toLowerCase();
  return Object.hasOwn(AGENT_SKILL_HOMES, home) ? home : undefined;
}

export interface ProjectConfigScan {
  readonly found: readonly string[];
  readonly complete: boolean;
  readonly gap?: unknown;
}

class TooLargeToCheck extends Error {}

export async function findRunnableProjectConfig(
  brainFolder: string,
  budgetMs = MAX_MS,
): Promise<ProjectConfigScan> {
  const folder = await realpath(brainFolder);
  const found = new Set<string>();
  const visited = new Set<string>();
  const deadline = Date.now() + budgetMs;
  let entries = 0;
  let gap: unknown;
  const shown = (path: string) => relative(folder, path).split(sep).join('/');
  const inspect: Inspect = (look, otherwise) =>
    look.catch((error: unknown) => {
      if (!missing(error)) gap ??= error;
      return otherwise;
    });

  async function probe(path: string): Promise<void> {
    if ((await inspect(kindOf(path), null)) !== 'file') return;
    const generated =
      path.endsWith(OPENCODE_MANIFEST) &&
      GENERATED_OPENCODE_MANIFEST.test(await inspect(readFile(path, 'utf8'), ''));
    if (!generated) found.add(shown(path));
  }

  async function walk(absolute: string, depth: number, mode: Mode, root = absolute): Promise<void> {
    if (depth > MAX_DEPTH) {
      gap ??= new Error(`folder is more than ${MAX_DEPTH} levels deep: ${absolute}`);
      return;
    }
    const real = await inspect(realpath(absolute), null);
    if (real === null) return;
    const home = absolute === folder ? undefined : agentHome(basename(absolute));
    const key = `${mode}:${home}:${root}:${real}`;
    if (visited.has(key)) return;
    visited.add(key);
    for (const child of await inspect(readdir(absolute, { withFileTypes: true }), [])) {
      entries += 1;
      if (entries > MAX_ENTRIES || Date.now() > deadline)
        throw new TooLargeToCheck(`stopped after ${entries} entries at ${absolute}`);
      const name = child.name.toLowerCase();
      const path = join(absolute, child.name);
      const kind = await inspect(kindOf(path, child), null);
      if (kind === 'directory') {
        if (SKIPPED_FOLDERS.has(name)) continue;
        if (name === '.claude-plugin') await probe(join(path, 'plugin.json'));
        const inner = (mode !== 'runnable' && home && markdownFolder(name)) || mode;
        const listedFrom = mode === 'notes' && inner !== 'notes' ? path : root;
        await walk(path, depth + 1, inner, listedFrom);
      } else if (kind === 'file' && mode === 'runnable') {
        found.add(shown(path));
      } else if (kind === 'file' && loads(mode, name)) {
        if (declaresRunnable(await inspect(readFile(path, 'utf8'), ''))) found.add(shown(path));
      }
    }
  }

  for (const file of RUNNABLE_FILES) await probe(join(folder, file));
  try {
    for (const path of RUNNABLE_FOLDERS)
      await walk(join(folder, path), path.split('/').length, 'runnable');
    const above = await configAbove(folder, inspect);
    for (const file of above.files) await probe(file);
    for (const { path, mode } of above.folders) await walk(path, 0, mode);
    await walk(folder, 0, 'notes');
  } catch (error) {
    if (!(error instanceof TooLargeToCheck)) throw error;
    gap ??= error;
  }
  return { found: [...found], complete: gap === undefined, gap };
}

interface ConfigAbove {
  readonly files: readonly string[];
  readonly folders: readonly { readonly path: string; readonly mode: Mode }[];
}

function foldersAbove(folder: string): string[] {
  const parent = dirname(folder);
  return parent === folder ? [] : [parent, ...foldersAbove(parent)];
}

async function configAbove(folder: string, inspect: Inspect): Promise<ConfigAbove> {
  const above = foldersAbove(folder);
  const home = await inspect(realpath(homedir()), null);
  const readWhateverTheAnswer = home === null ? [] : [home, ...foldersAbove(home)];
  const files = above.map((parent) => join(parent, '.mcp.json'));
  const folders: { path: string; mode: Mode }[] = [];
  for (const parent of above) {
    if (readWhateverTheAnswer.includes(parent)) continue;
    for (const file of OPENCODE_FILES) files.push(join(parent, file));
    for (const path of OPENCODE_FOLDERS)
      folders.push({ path: join(parent, path), mode: 'runnable' });
  }
  const kind = (path: string) => inspect(kindOf(path), null);
  let root: string | undefined;
  for (const candidate of [folder, ...above]) {
    if ((await kind(join(candidate, '.git'))) === null) continue;
    root = candidate;
    break;
  }
  if (root === undefined) return { files, folders };
  for (const parent of above.slice(0, above.indexOf(root) + 1))
    for (const mode of MARKDOWN_FOLDERS)
      folders.push({ path: join(parent, '.claude', mode), mode });
  if (root !== folder) files.push(join(root, '.claude', 'settings.local.json'));
  const main = await inspect(mainCheckoutOf(root), null);
  if (main !== null) {
    if (main !== folder) files.push(join(main, '.claude', 'settings.local.json'));
    for (const mode of MARKDOWN_FOLDERS)
      if ((await kind(join(root, '.claude', mode))) !== 'directory')
        folders.push({ path: join(main, '.claude', mode), mode });
  }
  return { files, folders };
}

async function mainCheckoutOf(root: string): Promise<string | null> {
  const inspected = inspectGitRepository(root);
  if (inspected.kind !== 'repository') {
    if (inspected.kind === 'absent' || inspected.cause === undefined) return null;
    throw inspected.cause;
  }
  if (inspected.repository.kind !== 'linked') return null;
  const common = inspected.repository.readCommonDir();
  if (common.kind !== 'resolved') throw common.cause;
  if (common.path === inspected.repository.gitDir) return null;
  return basename(common.path) === '.git' ? dirname(common.path) : null;
}

function loads(mode: Mode, name: string): boolean {
  if (mode === 'notes' || mode === 'runnable') return false;
  return mode === 'skills' ? name === 'skill.md' : name.endsWith('.md');
}

export async function teammateSyncable(
  folder: string,
  found: readonly string[],
): Promise<readonly string[]> {
  const linkedFromSyncedFolder = async (path: string) => {
    const base = await realpath(folder);
    const place = relative(base, await realpath(join(base, path)));
    return (
      !isRelativePathOutsideRoot(place, 'native') &&
      !isNeverSyncedInboundPath(place.split(sep).join('/'))
    );
  };
  const syncable: string[] = [];
  for (const path of found)
    if (!isNeverSyncedInboundPath(path) || (await linkedFromSyncedFolder(path).catch(() => true)))
      syncable.push(path);
  return syncable;
}

export interface ProjectConfigChanges {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly first: boolean;
  readonly complete: boolean;
  readonly gap?: unknown;
  readonly remember: () => Promise<void>;
}

async function fingerprintOf(
  folder: string,
  found: readonly string[],
): Promise<{ readonly prints: Record<string, string>; readonly gap: unknown }> {
  const base = await realpath(folder);
  const prints: Record<string, string> = {};
  const signal = AbortSignal.timeout(MAX_MS);
  let gap: unknown;
  for (const path of found) {
    const bytes = await readFile(join(base, path), { signal }).catch((cause: unknown) => {
      gap ??= new Error(`agent config file could not be read: ${path}`, { cause });
      return null;
    });
    if (bytes !== null) prints[path] = createHash('sha256').update(bytes).digest('hex');
  }
  return { prints, gap };
}

async function savedFingerprint(file: string): Promise<Record<string, string> | null> {
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (text === null) return null;
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, string>) : null;
}

export async function projectConfigChangesSinceLastChat(
  folder: string,
  found: readonly string[],
  seenFile: string,
  scanComplete = true,
): Promise<ProjectConfigChanges> {
  const { prints: now, gap } = await fingerprintOf(folder, found);
  const paths = Object.keys(now);
  const complete = scanComplete && gap === undefined;
  const before = await savedFingerprint(seenFile).catch(() => null);
  const remember = async () => {
    if (!complete && paths.length === 0) return;
    const latest = (await savedFingerprint(seenFile).catch(() => null)) ?? {};
    const next: Record<string, string> = complete
      ? Object.fromEntries(
          Object.entries(latest).filter(([path, print]) => print !== before?.[path]),
        )
      : { ...latest };
    for (const [path, print] of Object.entries(now)) {
      const newer = latest[path] !== undefined && latest[path] !== before?.[path];
      next[path] = newer ? latest[path] : print;
    }
    await mkdir(dirname(seenFile), { recursive: true });
    await writeFile(seenFile, JSON.stringify(next));
  };
  if (before === null) return { added: [], changed: [], first: true, complete, gap, remember };
  return {
    added: paths.filter((path) => before[path] === undefined),
    changed: paths.filter((path) => before[path] !== undefined && before[path] !== now[path]),
    first: false,
    complete,
    gap,
    remember,
  };
}
