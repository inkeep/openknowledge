import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HEAD_FIELDS,
  PREVIEW_POLICY,
  refusedFrontmatter,
  SLIDE_FIELDS,
} from '@inkeep/openknowledge-slidev-toolchain/runner/compile-gate.mjs';
import * as parser from '@slidev/parser/core';
import { expect, onTestFinished, test } from 'vitest';
import { stringify } from 'yaml';
import {
  HeadSchema,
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

async function launch(signal: AbortSignal, content: string) {
  const toolchain = await workspaceSlidevToolchain().resolve();
  signal.throwIfAborted();
  if (!toolchain) throw new Error('The workspace Slidev toolchain did not resolve');
  const root = mkdtempSync(join(tmpdir(), 'ok-slidev-parent-test-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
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
  return { child, messages, listening, output: () => output };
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
  expect(await disconnectedExit).toEqual([0, null]);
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
