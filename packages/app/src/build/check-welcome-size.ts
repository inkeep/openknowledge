import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { type DefaultTreeAdapterMap, parse } from 'parse5';
import type { Manifest } from 'vite';
import { collectStartupFiles } from './size-limit-checks.ts';

const WELCOME_LIMIT_BYTES = 1_300_000;

export function checkWelcomeSize(dist: string, limit: number) {
  const manifest: Manifest = JSON.parse(readFileSync(join(dist, '.vite/manifest.json'), 'utf8'));
  const files = new Set(collectStartupFiles(manifest, 'welcome.html'));
  const nodes: DefaultTreeAdapterMap['node'][] = [
    parse(readFileSync(join(dist, 'welcome.html'), 'utf8')),
  ];
  for (const node of nodes) {
    if ('childNodes' in node) nodes.push(...node.childNodes);
    if (!('tagName' in node)) continue;
    const attr = (name: string) => node.attrs.find((a) => a.name === name)?.value;
    const script = node.tagName === 'script';
    if (!script && !(node.tagName === 'link' && attr('rel') === 'stylesheet')) continue;
    const path = attr(script ? 'src' : 'href');
    if (!path?.startsWith('/')) throw new Error('Expected an absolute asset path in welcome.html');
    files.add(path.slice(1));
  }
  if (![...files].some((file) => file.endsWith('.css')))
    throw new Error('No stylesheets in welcome.html');

  let bytes = 0;
  let largest = { file: '', bytes: 0 };
  for (const file of files) {
    const size = gzipSync(readFileSync(join(dist, file)), { level: 9 }).length;
    bytes += size;
    if (size > largest.bytes) largest = { file, bytes: size };
  }
  if (bytes > limit)
    throw new Error(
      `/welcome startup JS and CSS total ${bytes} bytes gzipped, ${bytes - limit} bytes over the ${limit} byte limit. Largest import is ${largest.file} (${largest.bytes} bytes). Defer unrelated code or justify a budget change in packages/app/BUNDLE-SIZE.md.`,
    );
  return bytes;
}

if (import.meta.main) {
  const dist = process.argv[2];
  if (!dist) throw new Error('Expected the Cloud browser build directory');
  const bytes = checkWelcomeSize(dist, WELCOME_LIMIT_BYTES);
  process.stdout.write(
    `/welcome startup JS and CSS total ${bytes} of ${WELCOME_LIMIT_BYTES} bytes gzipped\n`,
  );
}
