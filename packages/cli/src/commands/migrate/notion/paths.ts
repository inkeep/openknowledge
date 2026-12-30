import { closeSync, openSync, readSync } from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { windowsSegmentHazard } from '@inkeep/openknowledge-core/asset-naming';
import { namedSource } from './databases.ts';
import type { Report } from './plan.ts';

export function pathKey(path: string) {
  return path.normalize().toLowerCase();
}

function attachmentExtension(path: string) {
  const fd = openSync(path, 'r');
  const bytes = Buffer.alloc(12);
  try {
    readSync(fd, bytes, 0, bytes.length, 0);
  } finally {
    closeSync(fd);
  }
  const hex = bytes.toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) return '.png';
  if (hex.startsWith('ffd8ff')) return '.jpg';
  if (/^47494638(37|39)61/.test(hex)) return '.gif';
  if (/^52494646.{8}57454250/.test(hex)) return '.webp';
  if (hex.startsWith('255044462d')) return '.pdf';
  return null;
}

function strippedName(
  name: string,
  file: boolean,
  isDatabase?: (stem: string, database: string, source: string) => boolean,
) {
  if (file === false && /^[a-f0-9]{32}$/i.test(name)) return '';
  const suffix = file ? name.match(/(?:\.mdx?|_all\.csv)$/i)?.[0] : '';
  if (suffix === undefined) return name;
  const stem = name.slice(0, name.length - suffix.length);
  const named = file && namedSource(stem);
  const shorter =
    named && isDatabase?.(stem, named.database, named.source)
      ? `${named.database}_${named.source}`
      : stem.replace(/\s+[a-f0-9]{32}$/i, '');
  if (!shorter || shorter.startsWith('.') || windowsSegmentHazard(shorter)) return name;
  return shorter + suffix;
}

export function matchesStrippedPath(original: string, saved: string) {
  const parts = original.split('/');
  if (parts.some((part) => part.toLowerCase() === 'attachments')) return false;
  const kept = saved.split('/');
  let at = 0;
  for (const [i, name] of parts.entries()) {
    const next = strippedName(name, i === parts.length - 1);
    const key = pathKey(kept[at] ?? '');
    if (key === pathKey(name) || (next && key === pathKey(next))) at++;
    else if (next) return false;
  }
  return at === kept.length;
}

export function planPaths(
  root: string,
  files: Set<string>,
  report: Report,
  {
    directories,
    keepIds,
    stripIds,
    attachments,
  }: {
    directories: ReadonlySet<string>;
    keepIds: ReadonlySet<string>;
    stripIds: boolean;
    attachments: boolean;
  },
) {
  const names = new Map<string, string>();
  for (const path of [...directories, ...files]) {
    const name = basename(path);
    const isFile = files.has(path);
    const parts = relative(root, path).split(sep);
    if (parts.some((part) => part.toLowerCase() === 'attachments')) {
      if (attachments && isFile && !extname(name)) {
        try {
          const extension = attachmentExtension(path);
          if (extension) names.set(path, name + extension);
          else report.unknownAttachments.push(path);
        } catch {
          report.unreadable.push(path);
        }
      }
    } else if (stripIds && !keepIds.has(path)) {
      const next = strippedName(
        name,
        isFile,
        (stem, database, source) =>
          files.has(join(dirname(path), `${stem}_all.csv`)) ||
          directories.has(join(dirname(path), database, source)),
      );
      if (next !== name) names.set(path, next);
    }
  }

  function destination(path: string): string {
    const parts = [];
    for (let at = path; at !== root; at = dirname(at)) parts.unshift(names.get(at) ?? basename(at));
    return join(root, ...parts);
  }

  if (report.unreadable.length > 0) names.clear();
  const nodes = [...directories, ...files];
  const occupied = new Set(nodes.map(pathKey));
  const collisions = new Set<string>();
  while (names.size) {
    const before = names.size;
    const groups = Map.groupBy(
      nodes.filter((path) => names.get(path) !== ''),
      (path) => pathKey(destination(path)),
    );
    for (const [key, paths] of groups) {
      const folderConflict =
        key.endsWith('_all.csv') &&
        groups.has(key.slice(0, -'_all.csv'.length)) &&
        namedSource(basename(paths[0], '_all.csv'));
      if (paths.length === 1 && !occupied.has(key) && !folderConflict) continue;
      for (const path of paths) {
        if (path === destination(path)) continue;
        let at = path;
        while (at !== root && !names.has(at)) at = dirname(at);
        if (at === root) continue;
        collisions.add(at);
        names.delete(at);
        const base = at.replace(/(?:\.mdx?|_all\.csv)$/i, '');
        if (files.has(`${base}_all.csv`)) {
          for (const suffix of ['.md', '.mdx', '_all.csv']) names.delete(base + suffix);
        }
      }
    }
    if (names.size === before) break;
  }
  report.collisions.push(...collisions);
  const paths = new Map([...files].map((path) => [path, destination(path)] as const));
  const populated = new Set<string>();
  for (const file of files) {
    for (let dir = dirname(file); dir !== root && !populated.has(dir); dir = dirname(dir)) {
      populated.add(dir);
    }
  }
  const cleanup = [...populated]
    .filter((path) => destination(path) !== path)
    .sort((a, b) => b.length - a.length);
  const reserved = new Set([...paths.values()].map(pathKey));
  for (const dir of directories) {
    reserved.add(pathKey(dir));
    reserved.add(pathKey(destination(dir)));
  }
  return { paths, cleanup, reserved };
}
