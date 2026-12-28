import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HEAD_FIELDS,
  loadStagedDeck,
  normalizeLineEndings as normalizeRunnerLineEndings,
  PREVIEW_POLICY,
  refusedFrontmatter,
  SLIDE_FIELDS,
} from '@inkeep/openknowledge-slidev-toolchain/runner/compile-gate.mjs';
import * as parser from '@slidev/parser/fs';
import { expect, onTestFinished, test } from 'vitest';
import { stringify } from 'yaml';
import {
  HeadSchema,
  normalizeLineEndings,
  previewPolicy,
  SlideSchema,
  serializeHeadmatter,
} from '../slides-preview/frontmatter.ts';
import { workspaceSlidevToolchain } from './slidev-toolchain.test-helper.ts';

const header = (policy: Record<string, unknown>) =>
  `---\n${stringify({ ...policy, slides: true })}`;
const head = header(previewPolicy);
const { mcp: _mcp, ...withoutMcp } = previewPolicy;
const taggedDeck = `${header({ ...previewPolicy, tags: ['roadmap'], title: 'Launch', description: 'Release plan' })}---\n# Parent lifetime\n`;

test('the runner accepts the admitted fields and pins the projected policy', () => {
  const [first] = parser.parseSync(
    `---\n${serializeHeadmatter(previewPolicy)}---\n# Deck\n`,
    'deck.md',
  ).slides;
  expect(first.frontmatterDoc?.errors).toEqual([]);
  expect(first.frontmatter).toEqual(PREVIEW_POLICY);
  expect(SLIDE_FIELDS).toEqual(new Set(Object.keys(SlideSchema.shape)));
  const admitted = Object.keys(HeadSchema.shape).filter((key) => key !== 'theme');
  expect(HEAD_FIELDS).toEqual(new Set([...admitted, ...Object.keys(first.frontmatter)]));
  expect(refusedFrontmatter(parser, taggedDeck, 'deck.md')).toBeNull();
});

test.each([
  ['a theme', `${head}theme: default\n`],
  ['a duplicate policy key with the same value', `${head}editor: false\n`],
  ['a changed policy value', header({ ...previewPolicy, remoteAssets: true })],
  ['a missing policy key', header(withoutMcp)],
  [
    'an additional drawing option',
    header({ ...previewPolicy, drawings: { ...previewPolicy.drawings, syncAll: true } }),
  ],
])('the runner refuses %s in the projected header', (_name, header) => {
  expect(refusedFrontmatter(parser, `${header}---\n# Deck\n`, 'deck.md')).toEqual({
    sourceIndex: 0,
  });
});

test.each(['a\nb', 'a\r\nb', 'a\rb', 'a\r\r\nb', 'a\r\r\r\nb'])(
  'the runner and the desktop app read %j as the same two lines',
  (text) => {
    expect(normalizeLineEndings(text)).toBe('a\nb');
    expect(normalizeRunnerLineEndings(text)).toBe('a\nb');
  },
);

test.each([
  ['line feeds', '---\nsrc: ./other.md\n---\n# Second\n'],
  ['carriage returns before line feeds', '---\r\nsrc: ./other.md\r\n---\r\n# Second\r\n'],
  ['two carriage returns after the opener', '---\r\r\nsrc: ./other.md\n---\n# Second\n'],
  ['three carriage returns after the opener', '---\r\r\r\nsrc: ./other.md\n---\n# Second\n'],
  ['lone carriage returns', '---\rsrc: ./other.md\r---\r# Second\r'],
  [
    'a lone carriage return that would open a code block around the import',
    '---\n\ntext\r```\n---\nsrc: ./other.md\n---\n# Third\n```\n',
  ],
])('the runner refuses an imported slide written with %s', (_name, slides) => {
  expect(refusedFrontmatter(parser, `${taggedDeck}\n${slides}`, 'deck.md')).toEqual({
    sourceIndex: expect.any(Number),
  });
});

test.each(['../outside.md', './inside.md', '/inside.md'])(
  'the runner loads no other file for a slide that imports %s',
  async (path) => {
    const parent = mkdtempSync(join(tmpdir(), 'ok-slidev-load-test-'));
    onTestFinished(() => rm(parent, { recursive: true, force: true }));
    const root = join(parent, 'deck');
    mkdirSync(root);
    writeFileSync(join(parent, 'outside.md'), '# Imported\n');
    writeFileSync(join(root, 'inside.md'), '# Imported\n');
    const entry = join(root, 'deck.md');
    const content = `# First\n\n---\nsrc: ${path}\n---\n`;
    const options = { userRoot: root, roots: [root] };
    const normalizedEntry = entry.replace(/\\/g, '/');
    const unrestricted = await parser.load(
      options,
      entry,
      { [entry]: content, [normalizedEntry]: content },
      'dev',
    );
    expect(unrestricted.slides.map(({ title }) => title)).toEqual(['First', 'Imported']);
    const loaded = await loadStagedDeck(parser, options, entry, content);
    expect(loaded.slides).toMatchObject([{ title: 'First' }]);
    expect(Object.keys(loaded.markdownFiles)).toEqual([loaded.entry.filepath]);
  },
);

async function launch(signal: AbortSignal, content: string) {
  const toolchain = await workspaceSlidevToolchain().resolve();
  signal.throwIfAborted();
  if (!toolchain) throw new Error('The workspace Slidev toolchain did not resolve');
  const parent = mkdtempSync(join(tmpdir(), 'ok-slidev-parent-test-'));
  onTestFinished(() => rm(parent, { recursive: true, force: true }));
  writeFileSync(join(parent, 'outside.md'), '# Outside\n');
  const root = join(parent, 'deck');
  mkdirSync(root);
  const entry = join(root, 'deck.md');
  writeFileSync(entry, content);
  writeFileSync(join(root, 'package.json'), '{"type":"module","private":true}');
  const child = spawn(
    process.execPath,
    [toolchain.runnerScript, entry, '--payload', toolchain.payloadRoot, '--port', '0'],
    {
      cwd: root,
      env: { PATH: process.env.PATH, NODE_ENV: 'test', OK_SLIDEV_COMPILER_TOKEN: '0'.repeat(64) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  child.stdout?.resume();
  let output = '';
  child.stderr?.on('data', (data: Buffer) => {
    output = `${output}${data}`.slice(-2000);
  });
  const exited = once(child, 'exit');
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  });
  const messages: unknown[] = [];
  const listening = new Promise<void>((resolve) =>
    child.on('message', (message: { type?: unknown }) => {
      messages.push(message);
      if (message.type === 'ok-slidev-listening/1') resolve();
    }),
  );
  return { child, entry, messages, listening, output: () => output };
}

test('the real compiler exits when its held parent IPC channel disconnects', async ({ signal }) => {
  const { child, messages, listening, output } = await launch(signal, taggedDeck);
  await Promise.race([
    listening,
    once(child, 'exit', { signal: AbortSignal.timeout(20_000) }).then(() => {
      throw new Error(`Compiler exited before listening: ${output()}`);
    }),
  ]);
  expect(messages).toEqual([
    {
      type: 'ok-slidev-checked/1',
      digest: createHash('sha256').update(taggedDeck).digest('hex'),
      refusal: null,
    },
    { type: 'ok-slidev-listening/1', port: expect.any(Number) },
  ]);
  const disconnectedExit = once(child, 'exit', { signal: AbortSignal.timeout(5_000) });
  child.disconnect();
  expect(await disconnectedExit).toEqual(
    process.platform === 'win32' ? [1, null] : [null, 'SIGKILL'],
  );
});

async function expectRefusal(signal: AbortSignal, content: string, sourceIndex: number) {
  const { child, messages, listening, output } = await launch(signal, content);
  const status = await Promise.race([once(child, 'close'), listening]);
  expect(messages, output()).toEqual([
    {
      type: 'ok-slidev-checked/1',
      digest: createHash('sha256').update(content).digest('hex'),
      refusal: { sourceIndex, code: 'frontmatter' },
    },
  ]);
  expect(status).toEqual([2, null]);
}

test('the real compiler refuses a deck with an addons field before listening', async ({
  signal,
}) => {
  await expectRefusal(signal, `${head}addons: []\n---\n# Deck\n`, 0);
});

test('the real compiler refuses an addon without loading its setup', async ({ signal }) => {
  const addon = mkdtempSync(join(tmpdir(), 'slidev-addon-'));
  onTestFinished(() => rm(addon, { recursive: true, force: true }));
  writeFileSync(join(addon, 'package.json'), '{"name":"slidev-addon-fixture","private":true}');
  mkdirSync(join(addon, 'setup'));
  writeFileSync(
    join(addon, 'setup', 'vite-plugins.ts'),
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(addon, 'loaded'))}, '');
export default () => [];`,
  );
  await expectRefusal(signal, `${head}addons: ${JSON.stringify([addon])}\n---\n# Deck\n`, 0);
  expect((await readdir(addon)).sort()).toEqual(['package.json', 'setup']);
});

test('the real compiler refuses a duplicate editor setting before listening', async ({
  signal,
}) => {
  await expectRefusal(signal, `${head}editor: true\n---\n# Deck\n`, 0);
});

test('the real compiler refuses an imported slide before listening', async ({ signal }) => {
  await expectRefusal(signal, `${head}---\n# Deck\n\n---\nsrc: ./other.md\n---\n# Second\n`, 1);
});

test.for<[string, string, number]>([
  ['an imported slide', '---\nsrc: ../outside.md\n---\n# Second\n', 1],
  [
    'an imported slide behind two carriage returns',
    '---\r\r\nsrc: ../outside.md\n---\n# Second\n',
    1,
  ],
  [
    'an imported slide between lone carriage returns',
    '---\rsrc: ../outside.md\r---\r# Second\n',
    1,
  ],
  ['an unapproved slide field', '---\nrouteAlias: second\n---\n# Second\n', 1],
])(
  'the real compiler refuses a live edit that adds %s and keeps the deck it had',
  { timeout: 90_000 },
  async ([_name, added, sourceIndex], { signal }) => {
    const { child, entry, listening, output } = await launch(signal, taggedDeck);
    const exited = once(child, 'exit').then(() => {
      throw new Error(`Compiler exited early: ${output()}`);
    });
    await Promise.race([listening, exited]);
    const checks = on(child, 'message', { signal });
    const nextCheck = async () => {
      const check = await Promise.race([checks.next(), exited]);
      assert(!check.done, 'Compiler message stream ended before reporting the deck check');
      return check.value[0];
    };
    const edited = `${taggedDeck}\n${added}`;
    await writeFile(`${entry}.next`, edited);
    await rename(`${entry}.next`, entry);
    child.send({ type: 'ok-slidev-check/1' });
    expect(await nextCheck()).toEqual({
      type: 'ok-slidev-checked/1',
      digest: createHash('sha256').update(edited).digest('hex'),
      refusal: { sourceIndex, code: 'frontmatter' },
    });
    expect(await nextCheck()).toEqual({
      type: 'ok-slidev-checked/1',
      digest: createHash('sha256').update(taggedDeck).digest('hex'),
      refusal: null,
    });
  },
);
