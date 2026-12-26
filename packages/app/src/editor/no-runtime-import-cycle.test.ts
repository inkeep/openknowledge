import { globSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { Project, ts } from 'ts-morph';
import { describe, expect, test } from 'vitest';
import { NOT_SCANNED, SCANNED } from './no-runtime-import-cycle.reads';

const APP_SRC = dirname(import.meta.dirname);
const APP_DIR = dirname(APP_SRC);
const OK_ROOT = join(APP_DIR, '..', '..');
const LIB_DIR = join(APP_SRC, 'lib') + sep;
const EDITOR_DIR = join(APP_SRC, 'editor') + sep;
const DOCUMENT_CONTEXT = join(APP_SRC, 'editor', 'DocumentContext.tsx');
const COLLABORATION_SESSION = join(APP_SRC, 'lib', 'collaboration-session.ts');

interface ValueEdge {
  from: string;
  to: string;
  line: number;
  spec: string;
}

const project = new Project({
  tsConfigFilePath: join(APP_DIR, 'tsconfig.json'),
  skipAddingFilesFromTsConfig: true,
  skipFileDependencyResolution: true,
});

const files = globSync(SCANNED, { cwd: OK_ROOT, exclude: NOT_SCANNED }).map((path) =>
  project.addSourceFileAtPath(join(OK_ROOT, path)),
);
const fileSet = new Set<string>(files.map((sf) => sf.getFilePath()));

const compilerOptions = project.getCompilerOptions();
const appModuleOf = (from: string, spec: string): string | null => {
  if (!/^(\.{1,2}|@)\//.test(spec)) return null;
  const to = ts.resolveModuleName(spec, from, compilerOptions, ts.sys).resolvedModule
    ?.resolvedFileName;
  return to !== undefined && to !== from && fileSet.has(to) ? to : null;
};

const adjacency = new Map<string, Set<string>>();
const edges: ValueEdge[] = [];

const linkOf = (from: string): Set<string> => {
  let set = adjacency.get(from);
  if (!set) {
    set = new Set();
    adjacency.set(from, set);
  }
  return set;
};

for (const sf of files) {
  const from = sf.getFilePath();

  for (const imp of sf.getImportDeclarations()) {
    if (imp.isTypeOnly()) continue;
    const to = appModuleOf(from, imp.getModuleSpecifierValue());
    if (to === null) continue;
    linkOf(from).add(to);
    edges.push({ from, to, line: imp.getStartLineNumber(), spec: imp.getModuleSpecifierValue() });
  }

  for (const exp of sf.getExportDeclarations()) {
    const spec = exp.getModuleSpecifierValue();
    if (spec === undefined || exp.isTypeOnly()) continue;
    const to = appModuleOf(from, spec);
    if (to === null) continue;
    linkOf(from).add(to);
    edges.push({ from, to, line: exp.getStartLineNumber(), spec });
  }
}

const nodes = [...fileSet].sort();

function computeSccGroups(): string[][] {
  const groups: string[][] = [];
  let counter = 0;
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];

  const strongconnect = (v: string): void => {
    index.set(v, counter);
    lowlink.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of [...(adjacency.get(v) ?? [])].sort()) {
      if (!index.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, index.get(w) ?? 0));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const group: string[] = [];
      let w = '';
      do {
        const popped = stack.pop();
        if (popped === undefined) break;
        w = popped;
        onStack.delete(w);
        group.push(w);
      } while (w !== v);
      groups.push(group);
    }
  };

  for (const n of nodes) if (!index.has(n)) strongconnect(n);
  return groups;
}

const sccGroups = computeSccGroups();

const rel = (p: string) => relative(APP_SRC, p);

const offending = sccGroups
  .filter((group) => group.length > 1)
  .filter(
    (group) =>
      group.some((p) => p.startsWith(LIB_DIR)) && group.some((p) => p.startsWith(EDITOR_DIR)),
  );

const buildReport = (): string => {
  const blocks = offending.map((group) => {
    const members = new Set(group);
    const closing = edges
      .filter(
        (e) =>
          members.has(e.from) &&
          members.has(e.to) &&
          e.from.startsWith(LIB_DIR) &&
          e.to.startsWith(EDITOR_DIR),
      )
      .map((e) => `      ${rel(e.from)}:${e.line}  →  ${rel(e.to)}   (${e.spec})`)
      .sort();
    const hasDocContext = members.has(DOCUMENT_CONTEXT);
    return [
      `  • lib/↔editor/ value-import cycle (${group.length} modules)${
        hasDocContext ? ' — includes editor/DocumentContext.tsx' : ''
      }:`,
      `      ${group.map(rel).sort().join('\n      ')}`,
      `    lib/ → editor/ VALUE edge(s) that close it (the layering inversion to cut):`,
      ...closing,
    ].join('\n');
  });

  return [
    `Found ${offending.length} runtime (value-import) cycle(s) crossing the lib/ ↔ editor/ boundary.`,
    `This is the latent SCC behind the CI flake "Export named 'useDocumentTransition' not found in module DocumentContext.tsx".`,
    ``,
    ...blocks,
    ``,
    `Fix: cut the lib/ → editor/ value-import edge(s) listed above — they are the layering`,
    `inversion that closes the cycle. Dependency-invert: move the imported value into lib/, or`,
    `pass it as a prop/parameter from an App-tier host. 'import type' edges are ignored by this`,
    `guard, so a type-only re-point will NOT satisfy it.`,
  ].join('\n');
};

describe('editor module graph layering', () => {
  test('static import-graph analyser sees both sides of the lib/ ↔ editor/ boundary', () => {
    expect(fileSet.has(DOCUMENT_CONTEXT)).toBe(true);
    expect(fileSet.has(COLLABORATION_SESSION)).toBe(true);
    expect([...fileSet].filter((p) => p.startsWith(EDITOR_DIR)).length).toBeGreaterThan(10);
    expect([...fileSet].filter((p) => p.startsWith(LIB_DIR)).length).toBeGreaterThan(10);
    expect(adjacency.get(DOCUMENT_CONTEXT)?.size ?? 0).toBeGreaterThan(0);
    expect(adjacency.get(COLLABORATION_SESSION)?.size ?? 0).toBeGreaterThan(0);
    for (const form of ['@/', './', '../'])
      expect(
        edges.some(({ spec }) => spec.startsWith(form)),
        `imports that start with ${form}`,
      ).toBe(true);
  });

  test('no runtime (value-import) cycle crosses the lib/ ↔ editor/ boundary', () => {
    expect(offending.length === 0 ? '' : buildReport()).toBe('');
  });
});
