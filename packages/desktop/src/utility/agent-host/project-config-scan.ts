import type { Dirent } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parseFrontmatterRecord } from '@inkeep/openknowledge-core';
import { withYamlMerges } from './skill-mirror.ts';

const RUNNABLE_FILES = ['.mcp.json', '.claude/settings.json', '.claude/settings.local.json'];
const RUNNABLE_KEYS: ReadonlySet<string> = new Set([
  'hooks',
  'allowed-tools',
  'mcpServers',
  'permissionMode',
]);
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
  return Object.keys(withYamlMerges(declared)).some((key) => RUNNABLE_KEYS.has(key));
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
  folder: string,
  budgetMs = MAX_MS,
): Promise<ProjectConfigScan> {
  const found: string[] = [];
  const visited = new Set<string>();
  const deadline = Date.now() + budgetMs;
  let entries = 0;
  let complete = true;
  const shown = (path: string, base = folder) => relative(base, path).split(sep).join('/');
  for (const file of RUNNABLE_FILES)
    if ((await kindOf(join(folder, file))) === 'file') found.push(file);

  async function walk(absolute: string, depth: number, mode: Mode): Promise<void> {
    if (found.length >= MAX_FOUND) return;
    if (depth > MAX_DEPTH) throw new TooLargeToCheck();
    const insideClaude = absolute !== folder && basename(absolute).toLowerCase() === '.claude';
    let children: Dirent[];
    try {
      const key = `${mode}:${insideClaude}:${await realpath(absolute)}`;
      if (visited.has(key)) return;
      visited.add(key);
      children = await readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if (!missing(error)) complete = false;
      return;
    }
    for (const child of children) {
      if (found.length >= MAX_FOUND) return;
      entries += 1;
      if (entries > MAX_ENTRIES || Date.now() > deadline) throw new TooLargeToCheck();
      const name = child.name.toLowerCase();
      const path = join(absolute, child.name);
      const kind = await kindOf(path, child);
      if (kind === 'directory') {
        if (SKIPPED_FOLDERS.has(name)) continue;
        const manifest = join(path, 'plugin.json');
        if (name === '.claude-plugin' && (await kindOf(manifest)) === 'file')
          found.push(shown(manifest));
        const inner = (insideClaude && markdownFolder(name)) || mode;
        await walk(path, depth + 1, inner);
      } else if (kind === 'file' && loads(mode, name)) {
        if (declaresRunnable(await readFile(path, 'utf8'))) found.push(shown(path));
      }
    }
  }

  try {
    await walk(folder, 0, 'notes');
    const above = await configAbove(folder);
    for (const file of above.files) if ((await kindOf(file)) === 'file') found.push(shown(file));
    for (const { path, mode } of above.markdownFolders) await walk(path, 0, mode);
    const resolved = await realpath(folder);
    for (const file of mcpConfigsAbove(resolved))
      if ((await kindOf(file)) === 'file') found.push(shown(file, resolved));
  } catch (error) {
    if (!(error instanceof TooLargeToCheck)) throw error;
    complete = false;
  }
  return { found: [...new Set(found)].slice(0, MAX_FOUND), complete };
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

function loads(mode: Mode, name: string): boolean {
  if (mode === 'notes') return false;
  return mode === 'skills' ? name === 'skill.md' : name.endsWith('.md');
}
