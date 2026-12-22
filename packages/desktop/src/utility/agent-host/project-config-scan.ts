import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parseFrontmatterRecord } from '@inkeep/openknowledge-core';
import {
  AGENT_CONFIG_FILES,
  AGENT_CONFIG_FOLDERS,
  AGENT_SKILL_HOMES,
  RUNNABLE_FRONTMATTER_KEYS,
} from '@inkeep/openknowledge-core/acp/agent-config';
import { pathHasBuiltinSkipSegment, skillRootPathsFor } from '@inkeep/openknowledge-server';
import { withYamlMerges } from './skill-mirror.ts';

const RUNNABLE_FILES = Object.keys(AGENT_CONFIG_FILES);
const MARKDOWN_FOLDERS = ['skills', 'agents', 'commands'] as const;
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set(['.git', 'node_modules']);
const MAX_DEPTH = 16;
const MAX_ENTRIES = 50_000;
const MAX_FOUND = 20;
const MAX_MS = 5_000;

type Kind = 'file' | 'directory' | null;

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

async function kindOf(path: string, entry?: Dirent): Promise<Kind> {
  if (entry !== undefined && !entry.isSymbolicLink())
    return entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : null;
  try {
    const target = await stat(path);
    return target.isDirectory() ? 'directory' : target.isFile() ? 'file' : null;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

function declaresRunnable(text: string): boolean {
  if (!/^---(?!-)/.test(text.trimStart())) return false;
  const declared = parseFrontmatterRecord(text);
  if (declared === null) return true;
  return Object.keys(withYamlMerges(declared)).some((key) => RUNNABLE_FRONTMATTER_KEYS.has(key));
}

type MarkdownMode = (typeof MARKDOWN_FOLDERS)[number];
type Mode = 'notes' | MarkdownMode;

function markdownFolder(name: string): Mode | undefined {
  return MARKDOWN_FOLDERS.find((folder) => folder === name);
}

export interface ProjectConfigScan {
  readonly found: readonly string[];
  readonly complete: boolean;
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
  let complete = true;
  const shown = (path: string) => relative(folder, path).split(sep).join('/');
  const full = () => {
    if (found.size < MAX_FOUND) return false;
    complete = false;
    return true;
  };
  for (const file of RUNNABLE_FILES)
    if ((await kindOf(join(folder, file))) === 'file') found.add(file);

  async function walk(absolute: string, depth: number, mode: Mode): Promise<void> {
    if (full()) return;
    if (depth > MAX_DEPTH) throw new TooLargeToCheck();
    const insideHome =
      absolute !== folder && Object.hasOwn(AGENT_SKILL_HOMES, basename(absolute).toLowerCase());
    let children: Dirent[];
    try {
      const key = `${mode}:${insideHome}:${await realpath(absolute)}`;
      if (visited.has(key)) return;
      visited.add(key);
      children = await readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if (!missing(error)) complete = false;
      return;
    }
    for (const child of children) {
      if (full()) return;
      entries += 1;
      if (entries > MAX_ENTRIES || Date.now() > deadline) throw new TooLargeToCheck();
      const name = child.name.toLowerCase();
      const path = join(absolute, child.name);
      const kind = await kindOf(path, child);
      if (kind === 'directory') {
        if (SKIPPED_FOLDERS.has(name)) continue;
        const manifest = join(path, 'plugin.json');
        if (name === '.claude-plugin' && (await kindOf(manifest)) === 'file')
          found.add(shown(manifest));
        const inner = (insideHome && markdownFolder(name)) || mode;
        await walk(path, depth + 1, inner);
      } else if (kind === 'file' && runsFromFolder(shown(path))) {
        found.add(shown(path));
      } else if (kind === 'file' && loads(mode, name)) {
        if (declaresRunnable(await readFile(path, 'utf8'))) found.add(shown(path));
      }
    }
  }

  try {
    await walk(folder, 0, 'notes');
    const above = await configAbove(folder);
    for (const file of above.files) if ((await kindOf(file)) === 'file') found.add(shown(file));
    for (const { path, mode } of above.markdownFolders) await walk(path, 0, mode);
    for (const file of mcpConfigsAbove(folder))
      if ((await kindOf(file)) === 'file') found.add(shown(file));
  } catch (error) {
    if (!(error instanceof TooLargeToCheck)) throw error;
    complete = false;
  }
  const listed = [...found];
  return { found: listed.slice(0, MAX_FOUND), complete: complete && listed.length <= MAX_FOUND };
}

interface ConfigAbove {
  readonly files: readonly string[];
  readonly markdownFolders: readonly { readonly path: string; readonly mode: MarkdownMode }[];
}

async function configAbove(folder: string): Promise<ConfigAbove> {
  const claudeFolders: string[] = [];
  let root = folder;
  while ((await kindOf(join(root, '.git'))) === null) {
    const parent = dirname(root);
    if (parent === root) return { files: [], markdownFolders: [] };
    root = parent;
    claudeFolders.push(join(root, '.claude'));
  }
  const roots = [root];
  const markdownFolders = claudeFolders.flatMap((claude) =>
    MARKDOWN_FOLDERS.map((mode) => ({ path: join(claude, mode), mode })),
  );
  const main = await mainCheckoutOf(root);
  if (main !== null) {
    roots.push(main);
    for (const mode of MARKDOWN_FOLDERS)
      if ((await kindOf(join(root, '.claude', mode))) !== 'directory')
        markdownFolders.push({ path: join(main, '.claude', mode), mode });
  }
  return {
    files: roots
      .filter((candidate) => candidate !== folder)
      .map((candidate) => join(candidate, '.claude', 'settings.local.json')),
    markdownFolders,
  };
}

function mcpConfigsAbove(folder: string): string[] {
  const files: string[] = [];
  for (let parent = dirname(folder); ; parent = dirname(parent)) {
    files.push(join(parent, '.mcp.json'));
    if (dirname(parent) === parent) return files;
  }
}

async function mainCheckoutOf(root: string): Promise<string | null> {
  const marker = join(root, '.git');
  if ((await kindOf(marker)) !== 'file') return null;
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(marker, 'utf8'))?.[1];
  if (gitdir === undefined) return null;
  const worktreeGitDir = resolve(root, gitdir);
  let commondir: string;
  try {
    commondir = (await readFile(join(worktreeGitDir, 'commondir'), 'utf8')).trim();
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const common = resolve(worktreeGitDir, commondir);
  return basename(common) === '.git' ? dirname(common) : null;
}

function runsFromFolder(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    Object.hasOwn(AGENT_CONFIG_FILES, lower) ||
    Object.hasOwn(AGENT_CONFIG_FOLDERS, lower.split('/').slice(0, 2).join('/'))
  );
}

function loads(mode: Mode, name: string): boolean {
  if (mode === 'notes') return false;
  return mode === 'skills' ? name === 'skill.md' : name.endsWith('.md');
}

export function teammateSyncable(folder: string): (path: string) => boolean {
  const roots = [...skillRootPathsFor(folder)];
  return (path) =>
    !pathHasBuiltinSkipSegment(path) || roots.some((root) => path.startsWith(`${root}/`));
}

export interface ProjectConfigChanges {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly first: boolean;
  readonly remember: () => Promise<void>;
}

async function fingerprintOf(
  folder: string,
  found: readonly string[],
): Promise<Record<string, string>> {
  const prints: Record<string, string> = {};
  for (const path of found) {
    const bytes = await readFile(join(folder, path)).catch(() => null);
    if (bytes !== null) prints[path] = createHash('sha256').update(bytes).digest('hex');
  }
  return prints;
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
  complete = true,
): Promise<ProjectConfigChanges> {
  const now = await fingerprintOf(folder, found);
  const before = await savedFingerprint(seenFile).catch(() => null);
  const remember = async () => {
    if (!complete && Object.keys(now).length === 0) return;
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
  if (before === null) return { added: [], changed: [], first: true, remember };
  const paths = Object.keys(now);
  return {
    added: paths.filter((path) => before[path] === undefined),
    changed: paths.filter((path) => before[path] !== undefined && before[path] !== now[path]),
    first: false,
    remember,
  };
}
