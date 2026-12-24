import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  chmod,
  mkdtempDisposable,
  readdir,
  readFile,
  rename,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  SlidePreviewError,
  type SlidePreviewSource,
  SlidePreviewSourceSchema,
  slideImageReferences,
} from '@inkeep/openknowledge-core/slides-preview';
import { parseSync } from '@slidev/parser/core';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { admitDeck, type DeckAdmission } from '../slides-preview/admission.ts';
import { PreviewManager, PreviewRuntimeStartError } from '../slides-preview/manager.ts';
import {
  type SlidevDeckCheck,
  type SlidevProcess,
  type SlidevRefusal,
  slidevDeckCheck,
} from '../slidev-server.ts';
import { LocalSlidesRuntime, type LocalSlidevStarter, startLocalSlidev } from './local-deck.ts';
import {
  compilingSlidevProcess,
  liveProcess,
  silentDeckChecks,
} from './slidev-process.test-helper.ts';

const readPaths = vi.hoisted(() => [] as string[]);
const renameFile = vi.hoisted(() => vi.fn<typeof import('node:fs/promises').rename>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  renameFile.mockImplementation(actual.rename);
  return {
    ...actual,
    rename: renameFile,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      readPaths.push(String(args[0]));
      return actual.readFile(...args);
    }) as typeof actual.readFile,
  };
});

function source(assets: SlidePreviewSource['assets'] = []): SlidePreviewSource {
  return {
    projectId: randomUUID(),
    docId: randomUUID(),
    epoch: randomUUID(),
    seq: 0,
    name: storedDocumentPath('folder/deck.md'),
    content: '---\nslides: true\ntheme: default\n---\n# Local preview\n',
    assets,
  };
}

async function watchedDeck(signal: AbortSignal) {
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const scratch = await mkdtempDisposable(join(tmpdir(), 'ok-deck-checks-'));
  onTestFinished(() => scratch.remove());
  const entry = join(scratch.path, 'deck.md');
  await writeFile(entry, 'earlier deck');
  if (signal.aborted) throw new Error('Test aborted before timer setup');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const compiler = compilingSlidevProcess(() => entry);
  const { promise: exited, resolve: exit } = Promise.withResolvers<number | null>();
  compiler.onExit(exit);
  return { entry, compiler, exited };
}

test('the simulated compiler checks only the deck published after it subscribes', async ({
  signal,
}) => {
  const { entry, compiler, exited } = await watchedDeck(signal);
  const { promise: reported, resolve: report } = Promise.withResolvers<SlidevDeckCheck>();
  const unsubscribe = compiler.onDeckCheck(report);
  onTestFinished(unsubscribe);
  await writeFile(`${entry}.published`, 'published deck');
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersToNextTimer();
  expect(readPaths).not.toContain(entry);
  await rename(`${entry}.published`, entry);
  vi.setTimerTickMode('nextTimerAsync');
  expect(await Promise.race([reported, exited])).toEqual({
    digest: createHash('sha256').update('published deck', 'utf8').digest('hex'),
    admitted: true,
  });
  expect(readPaths.filter((path) => path === entry)).toEqual([entry]);
});

test('the simulated compiler stops and reports a missing deck without acknowledging it', async ({
  signal,
}) => {
  const { entry, compiler, exited } = await watchedDeck(signal);
  const report = vi.fn();
  const unsubscribe = compiler.onDeckCheck(report);
  onTestFinished(unsubscribe);
  await rename(entry, `${entry}.moved`);
  vi.setTimerTickMode('nextTimerAsync');
  expect(await exited).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(unsubscribe).toThrow(expect.objectContaining({ code: 'ENOENT', path: entry }));
  expect(report).not.toHaveBeenCalled();
});

test('materializes only a private projection, updates assets and removes the owned workspace', async () => {
  let directory = '',
    entry = '';
  const process = compilingSlidevProcess(() => entry);
  const signal = vi.spyOn(process, 'signal');
  const asset = {
    path: '/assets/pixel.png',
    mediaType: 'image/png' as const,
    references: ['./pixel.png'],
    base64: Buffer.from('first image').toString('base64'),
  };
  const initial = source([asset]);
  initial.content += '\n![pixel](./pixel.png)\n';
  const original = initial.content;
  const runtime = await LocalSlidesRuntime.start(initial, async (file, root) => {
    entry = file;
    directory = root;
    return { port: 12345, process };
  });
  try {
    expect(initial.content).toBe(original);
    const projected = await readFile(entry, 'utf8');
    expect(projected).toContain('editor: false');
    expect(projected).toContain('mcp: false');
    expect(projected).toContain('# Local preview');
    expect(projected).toContain('![pixel](/folder/pixel.png)');
    expect(await readFile(join(directory, 'folder/pixel.png'), 'utf8')).toBe('first image');
    expect(await readFile(join(directory, 'public/folder/pixel.png'), 'utf8')).toBe('first image');
    await runtime.update({
      ...initial,
      seq: 1,
      content: original.replace('Local', 'Updated'),
      assets: [{ ...asset, base64: Buffer.from('second image').toString('base64') }],
    });
    expect(await readFile(entry, 'utf8')).toContain('# Updated preview');
    expect(await readFile(join(directory, 'folder/pixel.png'), 'utf8')).toBe('second image');
    await runtime.update({ ...initial, seq: 2, content: source().content, assets: [] });
    await expect(access(join(directory, 'folder/pixel.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await runtime.stop();
    await runtime.stop();
    expect(signal).toHaveBeenCalledTimes(1);
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await runtime.stop();
  }
});

test('an update still lands when Windows briefly refuses to replace the open deck', async () => {
  let entry = '';
  const initial = source();
  const runtime = await LocalSlidesRuntime.start(initial, async (file) => {
    entry = file;
    return { port: 12345, process: compilingSlidevProcess(() => entry) };
  });
  onTestFinished(() => runtime.stop());
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  assert(platform);
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  let refusedTarget: unknown;
  renameFile.mockImplementationOnce(async (_from, to) => {
    refusedTarget = to;
    throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
  });
  await runtime.update({
    ...initial,
    seq: 1,
    content: initial.content.replace('Local', 'Updated'),
  });
  expect(refusedTarget).toBe(entry);
  expect(await readFile(entry, 'utf8')).toContain('# Updated preview');
});

test('passes the theme as a preset and preserves the other deck fields and notes', async () => {
  const deck = source();
  deck.content =
    '---\r\nslides: true\r\n"theme": none\r\ntitle: "A: title"\r\n---\r\n# Intro\r\n<!-- Note -->\r\n';
  const runtime = await LocalSlidesRuntime.start(deck, async (file, _root, _token, preset) => {
    const [first] = parseSync(await readFile(file, 'utf8'), file).slides;
    expect(preset).toBe('none');
    expect(first.frontmatter).not.toHaveProperty('theme');
    expect(first.frontmatter).toMatchObject({
      title: 'A: title',
      slides: true,
      editor: false,
      remoteAssets: false,
    });
    expect(first.note).toBe('Note');
    return { port: 12345, process: liveProcess(silentDeckChecks) };
  });
  await runtime.stop();
});

test.each(['Road\\x2d--map', 'Road---map'])(
  'keeps the quoted title "%s" with an explicit theme',
  async (title) => {
    const deck = source();
    deck.content = `---\nslides: true\ntheme: default\ntitle: "${title}"\ntags: ["Q1\\x2d--\\x2d--Q2"]\n---\n# First\n\n---\n\n# Second\n`;
    const runtime = await LocalSlidesRuntime.start(deck, async (file) => {
      const { slides } = parseSync(await readFile(file, 'utf8'), file);
      expect(slides).toHaveLength(2);
      expect(slides[0].frontmatterDoc?.errors).toEqual([]);
      expect(slides[0].frontmatter).toMatchObject({ title: 'Road---map', tags: ['Q1------Q2'] });
      expect(slides[0].content).toBe('# First');
      expect(slides[1].content).toBe('# Second');
      return { port: 12345, process: liveProcess(silentDeckChecks) };
    });
    await runtime.stop();
  },
);

async function openProjectedDeck(deck: SlidePreviewSource, signal: AbortSignal) {
  signal.throwIfAborted();
  let entry = '';
  const starting = LocalSlidesRuntime.start(deck, async (file) => {
    entry = file;
    return { port: 12345, process: compilingSlidevProcess(() => file) };
  });
  const pending = new Set<Promise<unknown>>();
  onTestFinished(async () => {
    const [started] = await Promise.allSettled([starting, ...pending]);
    if (started.status === 'fulfilled') await started.value.stop();
    else if (started.reason instanceof PreviewRuntimeStartError)
      await started.reason.cleanup.stop();
  });
  const runtime = await starting;
  signal.throwIfAborted();
  function track<T>(operation: () => Promise<T>) {
    signal.throwIfAborted();
    const task = operation();
    pending.add(task);
    return task.finally(() => pending.delete(task));
  }
  return {
    update: (source: SlidePreviewSource) => track(() => runtime.update(source)),
    readEntry: () => track(() => readFile(entry, 'utf8')),
    readAsset: (name: string) => track(() => readFile(join(dirname(entry), 'public', name))),
  };
}

test('projects wrapped image titles on start and update without moving the next slide', async ({
  signal,
}) => {
  const deck = source([
    {
      path: '/assets/photo.png',
      references: ['photo.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
  ]);
  deck.content +=
    '\n![Photo](photo.png\n  "Launch")\n\n---\nlayout: center\n---\n# Next\n<!-- Notes -->\n';
  const { update, readEntry } = await openProjectedDeck(deck, signal);
  const check = async (title: string) => {
    const { slides } = parseSync(await readEntry(), 'deck.md');
    expect(slides).toHaveLength(2);
    expect(slideImageReferences(slides[0].content)).toMatchObject([
      { href: '/folder/photo.png', alt: 'Photo', title },
    ]);
    expect(slides[1]).toMatchObject({
      frontmatter: { layout: 'center' },
      content: '# Next',
      note: 'Notes',
    });
  };
  await check('Launch');
  await update({ ...deck, seq: 1, content: deck.content.replace('Launch', 'Release') });
  await check('Release');
});

test.for([
  { layout: 'spaced', example: '~~~text\n---\n\n[logo]: old.png\n\n~~~\n\n---' },
  { layout: 'compact', example: '~~~text\n---\n[logo]: old.png\n~~~' },
])(
  'projects the saved logo across a $layout tilde fence on open and update',
  async ({ example }, { signal }) => {
    const deck = source();
    deck.name = storedDocumentPath('deck.md');
    deck.content = `---\nslides: true\n---\n# Demo\n\n![Logo][logo]\n\n${example}\n\n# Last\n\n[logo]: new.png\n`;
    const references = slideImageReferences(deck.content).map((image) => image.href);
    expect(references).toEqual(['new.png']);
    deck.assets = [
      { path: '/assets/logo.png', references, mediaType: 'image/png', base64: 'eA==' },
    ];
    const { readEntry, readAsset, update } = await openProjectedDeck(deck, signal);
    const check = async (title: string | null) => {
      const [first] = parseSync(await readEntry(), 'deck.md').slides;
      expect(slideImageReferences(first.content)).toMatchObject([
        { href: '/new.png', alt: 'Logo', title },
      ]);
      expect(await readAsset('new.png')).toEqual(Buffer.from('x'));
      await expect(readAsset('old.png')).rejects.toMatchObject({ code: 'ENOENT' });
    };
    await check(null);
    await update({
      ...deck,
      seq: 1,
      content: deck.content.replace('new.png', 'new.png "Updated"'),
    });
    await check('Updated');
  },
);

test('keeps an indented code example out of image definitions on open and update', async ({
  signal,
}) => {
  const deck = source([
    { path: '/assets/new.png', references: ['new.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  deck.name = storedDocumentPath('deck.md');
  deck.content =
    '---\nslides: true\n---\n\n    [logo]: old.png\n\n# First\n\n---\n\n# Second\n\n![Logo][logo]\n\n[logo]: new.png "New"\n';
  const { update, readEntry } = await openProjectedDeck(deck, signal);
  const check = async (title: string) => {
    const { slides } = parseSync(await readEntry(), 'deck.md');
    expect(slides[0].raw).toContain('\n    [logo]: old.png\n');
    expect(slideImageReferences(slides[1].content)).toMatchObject([
      { href: '/new.png', alt: 'Logo', title },
    ]);
  };
  await check('New');
  await update({ ...deck, seq: 1, content: deck.content.replace('"New"', '"Updated"') });
  await check('Updated');
});

test('resolves an image defined on another slide on start and update', async ({ signal }) => {
  const deck = source([
    { path: '/assets/logo.png', references: ['logo.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  deck.name = storedDocumentPath('deck.md');
  deck.content += '\n![Logo][logo]\n\n---\n\n# Next\n\n[logo]: logo.png\n';
  const { update, readEntry } = await openProjectedDeck(deck, signal);
  const firstSlide = async () => parseSync(await readEntry(), 'deck.md').slides[0].content;
  const initial = await firstSlide();
  await update({ ...deck, seq: 1, content: deck.content.replace('Local', 'Edited') });
  expect([initial, await firstSlide()]).toEqual([
    '# Local preview\n\n![Logo](/logo.png)',
    '# Edited preview\n\n![Logo](/logo.png)',
  ]);
});

test('an unfinished fence leaves local reference images on the next slide visible to planning and projection', async ({
  signal,
}) => {
  const deck = source([
    { path: '/assets/plot.png', references: ['plot.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  deck.name = storedDocumentPath('deck.md');
  deck.content +=
    '\n![Plot](plot.png)\n\n```text\n![Example](plot.png)\n\n---\n\n![Plot][plot]\n\n[plot]: plot.png\n';
  expect(slideImageReferences(deck.content).map((image) => image.href)).toEqual([
    'plot.png',
    'plot.png',
  ]);
  const { readEntry, update } = await openProjectedDeck(deck, signal);
  const check = async () =>
    parseSync(await readEntry(), 'deck.md').slides.map((slide) => slide.content);
  expect(await check()).toEqual([
    '# Local preview\n\n![Plot](/plot.png)\n\n```text\n![Example](plot.png)',
    '![Plot](/plot.png)\n\n[plot]: plot.png',
  ]);
  await update({ ...deck, seq: 1, content: deck.content.replace('Local', 'Updated') });
  expect(await check()).toEqual([
    '# Updated preview\n\n![Plot](/plot.png)\n\n```text\n![Example](plot.png)',
    '![Plot](/plot.png)\n\n[plot]: plot.png',
  ]);
});

test('a slide description does not override an image reference defined on another slide', async ({
  signal,
}) => {
  const deck = source([
    { path: '/assets/old.png', references: ['/old.png'], mediaType: 'image/png', base64: 'b2xk' },
    { path: '/assets/new.png', references: ['/new.png'], mediaType: 'image/png', base64: 'bmV3' },
  ]);
  deck.name = storedDocumentPath('deck.md');
  deck.content = [
    '---',
    'slides: true',
    '---',
    '# Comparison',
    '',
    '![Old](/old.png) ![New](/new.png) ![Cross][logo]',
    '',
    '---',
    'description: |',
    '',
    '  [logo]: /old.png',
    '',
    '  ~~~',
    '---',
    '# Selected',
    '',
    '![Logo][logo]',
    '',
    '---',
    '',
    '[logo]: /new.png',
    '',
  ].join('\n');
  expect(slideImageReferences(deck.content).map((image) => image.href)).toEqual([
    '/old.png',
    '/new.png',
    '/new.png',
    '/new.png',
  ]);
  const { readEntry, update } = await openProjectedDeck(deck, signal);
  const slidesContent = async () =>
    parseSync(await readEntry(), 'deck.md').slides.map((slide) => slide.content);
  const initial = await slidesContent();
  expect(initial[0]).toContain('![Cross](/new.png)');
  expect(initial[1]).toContain('# Selected');
  expect(initial[1]).toContain('![Logo](/new.png)');
  await update({ ...deck, seq: 1, content: deck.content.replace('# Selected', '# Updated') });
  const updated = await slidesContent();
  expect(updated[0]).toContain('![Cross](/new.png)');
  expect(updated[1]).toContain('# Updated');
  expect(updated[1]).toContain('![Logo](/new.png)');
});

test('keeps an indented example out of cross-slide fallback, retains final-slide images, and ignores unresolved fenced labels', async ({
  signal,
}) => {
  const indented = source([
    { path: '/assets/new.png', references: ['new.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  indented.name = storedDocumentPath('deck.md');
  indented.content =
    '---\nslides: true\n---\n\n    [logo]: old.png\n\n# First\n\n---\n\n![Logo][logo]\n\n---\n\n[logo]: new.png "New"\n';
  expect(slideImageReferences(indented.content)).toMatchObject([{ href: 'new.png', title: 'New' }]);
  const openedIndented = await openProjectedDeck(indented, signal);
  expect(
    slideImageReferences(parseSync(await openedIndented.readEntry(), 'deck.md').slides[1].content),
  ).toMatchObject([{ href: '/new.png', alt: 'Logo', title: 'New' }]);

  const finalSlide = source([
    { path: '/assets/plot.png', references: ['plot.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  finalSlide.name = storedDocumentPath('deck.md');
  finalSlide.content = '---\nslides: true\n---\n# First\n\n---\n# Last\n\n![Plot](plot.png)\n';
  expect(slideImageReferences(finalSlide.content).map((image) => image.href)).toEqual(['plot.png']);
  const openedFinal = await openProjectedDeck(finalSlide, signal);
  expect(parseSync(await openedFinal.readEntry(), 'deck.md').slides[1].content).toContain(
    '![Plot](/plot.png)',
  );

  const literalTilde = source();
  literalTilde.name = storedDocumentPath('deck.md');
  literalTilde.content =
    '---\nslides: true\n---\n# Demo\n\n![Logo][logo]\n\n~~~text\n---\n\n[logo]: old.png\n\n~~~\n';
  expect(slideImageReferences(literalTilde.content)).toEqual([]);
  const openedTilde = await openProjectedDeck(literalTilde, signal);
  expect(parseSync(await openedTilde.readEntry(), 'deck.md').slides[0].content).toContain(
    '![Logo][logo]',
  );

  const indentedFence = source([
    { path: '/assets/new.png', references: ['new.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  indentedFence.name = storedDocumentPath('deck.md');
  indentedFence.content =
    '---\nslides: true\n---\n    ```text\n[logo]: old.png\n```\n\n---\n\n![Logo][logo]\n\n---\n\n[logo]: new.png "New"\n';
  expect(slideImageReferences(indentedFence.content)).toMatchObject([
    { href: 'new.png', title: 'New' },
  ]);
  const openedFence = await openProjectedDeck(indentedFence, signal);
  expect(
    slideImageReferences(parseSync(await openedFence.readEntry(), 'deck.md').slides[1].content),
  ).toMatchObject([{ href: '/new.png', alt: 'Logo', title: 'New' }]);

  const sameSlideExample = source([
    {
      path: '/assets/shared.png',
      references: ['shared.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
  ]);
  sameSlideExample.name = storedDocumentPath('deck.md');
  sameSlideExample.content =
    '---\nslides: true\n---\n    [logo]: example.png\n\n[logo]: shared.png "Shared"\n\n---\n\n![Logo][logo]\n';
  expect(slideImageReferences(sameSlideExample.content)).toMatchObject([
    { href: 'shared.png', title: 'Shared' },
  ]);
  const openedSameSlide = await openProjectedDeck(sameSlideExample, signal);
  expect(
    slideImageReferences(parseSync(await openedSameSlide.readEntry(), 'deck.md').slides[1].content),
  ).toMatchObject([{ href: '/shared.png', alt: 'Logo', title: 'Shared' }]);

  const indentedSeparator = source([
    {
      path: '/assets/primary.png',
      references: ['primary.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
    {
      path: '/assets/backup.png',
      references: ['backup.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
  ]);
  indentedSeparator.name = storedDocumentPath('deck.md');
  indentedSeparator.content = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    '',
    '# Assets',
    '',
    '    ```',
    '---',
    '    ```',
    '',
    '[logo]: primary.png "A---B"',
    '',
    '[logo]: backup.png',
    '',
  ].join('\n');
  expect(slideImageReferences(indentedSeparator.content)).toMatchObject([
    { href: 'primary.png', title: 'A---B' },
  ]);
  const openedSeparator = await openProjectedDeck(indentedSeparator, signal);
  expect(
    slideImageReferences(parseSync(await openedSeparator.readEntry(), 'deck.md').slides[0].content),
  ).toMatchObject([{ href: '/primary.png', alt: 'Logo', title: 'A---B' }]);

  const yamlCommentBoundary = source([
    {
      path: '/assets/example.png',
      references: ['example.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
    {
      path: '/assets/real.png',
      references: ['real.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
  ]);
  yamlCommentBoundary.name = storedDocumentPath('deck.md');
  yamlCommentBoundary.content = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    'title: Assets # ---',
    'description: |',
    '',
    '  [logo]: example.png',
    '',
    '---',
    '',
    '[logo]: real.png',
    '',
  ].join('\n');
  expect(slideImageReferences(yamlCommentBoundary.content).map((image) => image.href)).toEqual([
    'example.png',
  ]);
  const openedYamlComment = await openProjectedDeck(yamlCommentBoundary, signal);
  expect(
    slideImageReferences(
      parseSync(await openedYamlComment.readEntry(), 'deck.md').slides[0].content,
    ),
  ).toMatchObject([{ href: '/example.png', alt: 'Logo', title: null }]);

  const emptyCommentHeading = source([
    {
      path: '/assets/plot.png',
      references: ['plot.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
  ]);
  emptyCommentHeading.name = storedDocumentPath('deck.md');
  emptyCommentHeading.content = [
    '---',
    'slides: true',
    '---',
    '# Intro',
    '',
    '---',
    '# Gallery ---',
    '',
    '# ![Plot](plot.png)',
    '',
    'Caption: Overview',
    '',
    '---',
    '',
    '# End',
    '',
  ].join('\n');
  expect(slideImageReferences(emptyCommentHeading.content).map((image) => image.href)).toEqual([
    'plot.png',
  ]);
  const openedEmptyComment = await openProjectedDeck(emptyCommentHeading, signal);
  expect(
    slideImageReferences(
      parseSync(await openedEmptyComment.readEntry(), 'deck.md').slides[1].content,
    ),
  ).toMatchObject([{ href: '/plot.png', alt: 'Plot', title: null }]);

  const preambleCloser = source([
    {
      path: '/assets/real.png',
      references: ['real.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
  ]);
  preambleCloser.name = storedDocumentPath('deck.md');
  preambleCloser.content = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '~~~text',
    '---',
    '',
    '[logo]: example.png',
    '',
    '---',
    'description: |',
    '  ~~~',
    '---',
    '',
    '[logo]: real.png',
    '',
    '~~~text',
    'sample',
    '~~~',
    '',
  ].join('\n');
  expect(slideImageReferences(preambleCloser.content).map((image) => image.href)).toEqual([
    'real.png',
  ]);
  const openedPreambleCloser = await openProjectedDeck(preambleCloser, signal);
  expect(
    slideImageReferences(
      parseSync(await openedPreambleCloser.readEntry(), 'deck.md').slides[0].content,
    ),
  ).toMatchObject([{ href: '/real.png', alt: 'Logo', title: null }]);

  const inlineHeaderDef = source([
    {
      path: '/assets/logo.png',
      references: ['logo.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
  ]);
  inlineHeaderDef.name = storedDocumentPath('deck.md');
  inlineHeaderDef.content = [
    '---',
    'slides: true',
    '---',
    '![Logo][logo]',
    '',
    '---',
    'title: "Assets"---',
    '',
    '[logo]: logo.png',
    '',
    '---',
    '',
    '![Also](logo.png)',
    '',
  ].join('\n');
  expect(slideImageReferences(inlineHeaderDef.content).map((image) => image.href)).toEqual([
    'logo.png',
    'logo.png',
  ]);
  const openedInlineHeader = await openProjectedDeck(inlineHeaderDef, signal);
  expect(
    slideImageReferences(
      parseSync(await openedInlineHeader.readEntry(), 'deck.md').slides[0].content,
    ),
  ).toMatchObject([{ href: '/logo.png', alt: 'Logo', title: null }]);
});

test('projects a leading four-space indented slide image the way Slidev trims it', async ({
  signal,
}) => {
  const deck = source([
    { path: '/assets/plot.png', references: ['plot.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  deck.name = storedDocumentPath('deck.md');
  deck.content = '---\nslides: true\n---\n    ![Plot](plot.png)\n';
  expect(slideImageReferences(deck.content).map((image) => image.href)).toEqual(['plot.png']);
  const { readEntry } = await openProjectedDeck(deck, signal);
  expect(parseSync(await readEntry(), 'deck.md').slides[0].content).toBe('![Plot](/plot.png)');
});

test('refuses a cross-slide image missing from the saved assets with its source location before publishing an edit', async ({
  signal,
}) => {
  const deck = source();
  const { readEntry, update } = await openProjectedDeck(deck, signal);
  const before = await readEntry();
  const content = `${deck.content}\n[logo]: logo.png\n\n\`\`\`text\n\n---\n\n![Logo][logo]\n`;
  expect(slideImageReferences(content).map((image) => image.href)).toEqual(['logo.png']);
  await expect(update(admitDeck({ ...deck, seq: 1, content }))).rejects.toMatchObject({
    diagnostic: { code: 'asset', line: 13, column: 1 },
  });
  expect(await readEntry()).toBe(before);
});

test('projects an image after an indented thematic break before a fenced example', async ({
  signal,
}) => {
  const deck = source([
    { path: '/assets/plot.png', references: ['plot.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  deck.name = storedDocumentPath('deck.md');
  deck.content = '---\nslides: true\n---\n   ---\n![Plot](plot.png)\n\n```text\n---\n```\n';
  const { readEntry } = await openProjectedDeck(deck, signal);
  expect(parseSync(await readEntry(), 'deck.md').slides.map((slide) => slide.content)).toEqual([
    '---\n![Plot](/plot.png)\n\n```text\n---\n```',
  ]);
});

test('preserves multiline tags and their flow sequence on open and update', async ({ signal }) => {
  const deck = source();
  deck.content = '---\nslides: true\ntags: ["Road---\n  map", "review"]\n---\n# Intro\n';
  const { update, readEntry } = await openProjectedDeck(deck, signal);
  const check = async (body: string) => {
    expect(parseSync(await readEntry(), 'deck.md').slides).toMatchObject([
      { frontmatter: { tags: ['Road--- map', 'review'] }, content: body },
    ]);
  };
  await check('# Intro');
  await update({
    ...deck,
    seq: 1,
    content: '---\nslides: true\ntags: [Road---\n  map, "review"]\n---\n# Updated\n',
  });
  await check('# Updated');
});

test('keeps a title ending in a delimiter before a trailing YAML comment', async ({ signal }) => {
  const deck = source();
  deck.content = '---\nslides: true\ntitle: Road---\n# draft\n---\n# Intro\n\n---\n\n# Next\n';
  const { readEntry } = await openProjectedDeck(deck, signal);
  expect(parseSync(await readEntry(), 'deck.md').slides).toMatchObject([
    { frontmatter: { title: 'Road---' }, content: '# Intro' },
    { content: '# Next' },
  ]);
});

test('opens a deck with a delimiter in a trailing YAML comment', async ({ signal }) => {
  const deck = source();
  deck.content = '---\nslides: true # ---\n---\n# Intro\n';
  const { readEntry } = await openProjectedDeck(deck, signal);
  expect(parseSync(await readEntry(), 'deck.md').slides).toMatchObject([
    { frontmatter: { slides: true, editor: false }, content: '# Intro' },
  ]);
});

test('preserves a delimiter in a plain YAML title with and without a theme', async ({ signal }) => {
  const deck = source();
  deck.content = '---\nslides: true\ntitle: Road---map\n---\n# Intro\n';
  const { update, readEntry } = await openProjectedDeck(deck, signal);
  const check = async (body: string) => {
    expect(parseSync(await readEntry(), 'deck.md').slides).toMatchObject([
      { frontmatter: { slides: true, title: 'Road---map' }, content: body },
    ]);
  };
  await check('# Intro');
  await update({
    ...deck,
    seq: 1,
    content: '---\nslides: true\ntheme: default\ntitle: Road---map\n---\n# Updated\n',
  });
  await check('# Updated');
});

test('refuses a theme rewrite that would turn an inline close into a slide boundary', async ({
  signal,
}) => {
  const deck = source();
  const content = '---\nslides: true\ntheme: default\ntitle: Intro---\n# First\n---\n\n# Second\n';
  const changed = admitDeck({ ...deck, content, seq: 1 });
  expect(parseSync(content, 'deck.md').slides).toHaveLength(1);
  const refusal = { diagnostic: { code: 'frontmatter', line: 1, column: 1 }, retryable: false };
  await expect(
    LocalSlidesRuntime.start(changed, async () => {
      throw new Error('Unexpected compiler start');
    }),
  ).rejects.toMatchObject(refusal);
  const { update, readEntry } = await openProjectedDeck(deck, signal);
  const before = await readEntry();
  await expect(update(changed)).rejects.toMatchObject(refusal);
  expect(await readEntry()).toBe(before);
});

test('refuses an inline-closed image title before the projected header can change boundaries', async () => {
  const deck = source([
    { path: '/assets/x.png', references: ['/x.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  deck.content =
    '---\nslides: true\ntitle: see ![a](/x.png "x&#10;addons&#58; []&#10;remoteAssets&#58; true&#10;editor&#58; true &#35;") z---\n# Intro\n';
  const starter = vi.fn(async () => {
    throw new Error('Unexpected compiler start');
  });
  await expect(LocalSlidesRuntime.start(admitDeck(deck), starter)).rejects.toMatchObject({
    diagnostic: { code: 'frontmatter' },
    retryable: false,
  });
  expect(starter).not.toHaveBeenCalled();
});

test('projects only body images when later slide metadata and notes contain image syntax', async ({
  signal,
}) => {
  const deck = source([
    {
      path: '/assets/diagram.png',
      references: ['diagram.png'],
      mediaType: 'image/png',
      base64: 'eA==',
    },
    { path: '/assets/x.png', references: ['/x.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  const title = 'see ![a](/x.png "x&#10;src&#58; ./other.md&#10;clicks&#58; 99 &#35;")';
  const description = 'See ![diagram](diagram.png)';
  const fields = `title: ${title}\ndescription: ${description}\n`;
  const content = `${deck.content}\n---\n${fields}---\n${description}\n<!-- ${description} -->\n`;
  const { update, readEntry } = await openProjectedDeck(deck, signal);
  await update(admitDeck({ ...deck, content, seq: 1 }));
  const { slides } = parseSync(await readEntry(), 'deck.md');
  expect(slides).toHaveLength(2);
  expect(slides[1].frontmatterRaw).toBe(fields);
  expect(slides[1].frontmatter).toEqual({ title, description });
  expect(slides[1].note).toBe(description);
  expect(slides[1].content).toBe('See ![diagram](/folder/diagram.png)');
});

test('reports the source slide and leaves the entry intact if projection hides a boundary', async ({
  signal,
}) => {
  const deck = source([
    { path: '/assets/x.png', references: ['/x.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  const { update, readEntry } = await openProjectedDeck(deck, signal);
  const before = await readEntry();
  const content = `${deck.content}\n---\ntitle: Next\n---\n![a](/x.png "&lt;!--")\n\n---\n\n# Last\n`;
  await expect(update(admitDeck({ ...deck, content, seq: 1 }))).rejects.toMatchObject({
    diagnostic: { code: 'frontmatter', line: 7, column: 1 },
  });
  expect(await readEntry()).toBe(before);
});

test('keeps a backslash before a line feed and literal entities in a projected image title', async () => {
  const deck = source([
    { path: '/assets/x.png', references: ['x.png'], mediaType: 'image/png', base64: 'eA==' },
  ]);
  deck.content += '\n![Photo](x.png "A\\\\&#10;B &amp;#10;")\n';
  const title = 'A\\\nB &#10;';
  expect(slideImageReferences(deck.content)[0].title).toBe(title);
  const runtime = await LocalSlidesRuntime.start(deck, async (file) => {
    const projected = await readFile(file, 'utf8');
    expect(slideImageReferences(projected)).toMatchObject([{ href: '/folder/x.png', title }]);
    return { port: 12345, process: liveProcess(silentDeckChecks) };
  });
  await runtime.stop();
});

test('projects bare and reference-style image URLs without rewriting stored source or code examples', async () => {
  const initial = source([
    {
      path: '/assets/pixel.png',
      mediaType: 'image/png',
      references: ['pixel.png'],
      base64: Buffer.from('pixel').toString('base64'),
    },
  ]);
  initial.content +=
    '\n![bare](pixel.png)\n\n![ref][picture]\n\n[picture]: pixel.png\n\n```md\n![example](pixel.png)\n```\n';
  initial.content += '\n![A photo](pixel.png "My title")\n\n![a&#13;b](pixel.png "a&#10;b")\n';
  let alive = true;
  let exited: (() => void) | undefined;
  const runtime = await LocalSlidesRuntime.start(initial, async (entry) => {
    const projected = await readFile(entry, 'utf8');
    expect(projected).toContain('![bare](/folder/pixel.png)');
    expect(projected).toContain('![ref](/folder/pixel.png)');
    expect(projected).toContain('![A photo](/folder/pixel.png "My title")');
    const image = slideImageReferences(projected).at(-1);
    if (!image) throw new Error('Missing projected image');
    expect(projected.slice(image.start, image.end)).not.toMatch(/[\r\n]/);
    expect(image).toMatchObject({
      alt: 'a\rb',
      title: 'a\nb',
      href: '/folder/pixel.png',
    });
    expect(projected).toContain('```md\n![example](pixel.png)\n```');
    expect(initial.content).toContain('![bare](pixel.png)');
    return {
      port: 12345,
      process: {
        pid: undefined,
        onDeckCheck: () => () => undefined,
        isAlive: () => alive,
        onExit: (cb) => {
          exited = () => cb(0);
        },
        signal: async () => {
          alive = false;
          exited?.();
        },
      },
    };
  });
  await runtime.stop();
});

test('copies an AVIF image into the private workspace and starts the compiler', async () => {
  const avif = Buffer.from([0, 0, 0, 0x18, ...Buffer.from('ftypavif'), 0, 0, 0, 0]);
  const initial = source([
    {
      path: '/assets/photo.avif',
      mediaType: 'image/avif',
      references: ['./photo.avif'],
      base64: avif.toString('base64'),
    },
  ]);
  initial.content += '\n![photo](./photo.avif)\n';
  let alive = true;
  let exited: (() => void) | undefined;
  let directory = '',
    entry = '';
  const runtime = await LocalSlidesRuntime.start(initial, async (file, root) => {
    entry = file;
    directory = root;
    return {
      port: 12345,
      process: {
        pid: undefined,
        onDeckCheck: () => () => undefined,
        isAlive: () => alive,
        onExit: (callback) => {
          exited = () => callback(0);
        },
        signal: async () => {
          alive = false;
          exited?.();
        },
      },
    };
  });
  try {
    expect(await readFile(entry, 'utf8')).toContain('![photo](/folder/photo.avif)');
    expect(await readFile(join(directory, 'folder/photo.avif'))).toEqual(avif);
    expect(await readFile(join(directory, 'public/folder/photo.avif'))).toEqual(avif);
  } finally {
    await runtime.stop();
  }
});

test('does not start a compiler when an asset reference resolves to an SVG image', async () => {
  const starter = vi.fn();
  const vector = source([
    {
      path: '/assets/pixel.png',
      mediaType: 'image/png',
      references: ['./diagram.svg'],
      base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'),
    },
  ]);
  vector.content += '\n![diagram](./diagram.svg)\n';
  const failure = await LocalSlidesRuntime.start(vector, starter).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(SlidePreviewError);
  expect(failure).toEqual(expect.objectContaining({ diagnostic: { code: 'asset' } }));
  expect(starter).not.toHaveBeenCalled();
});

test('does not start a compiler when an asset masquerades as project configuration', async () => {
  const starter = vi.fn();
  const unsafe = source([
    {
      path: '/assets/pixel.png',
      mediaType: 'image/png',
      references: ['./package.json'],
      base64: Buffer.from('{}').toString('base64'),
    },
  ]);
  unsafe.content += '\n![config](./package.json)\n';
  await expect(LocalSlidesRuntime.start(unsafe, starter)).rejects.toMatchObject({
    diagnostic: { code: 'asset' },
  });
  expect(starter).not.toHaveBeenCalled();
});

test('a workspace that cannot be created is a classified runtime failure and starts no compiler', async () => {
  const starter = vi.fn();
  const notADirectory = fileURLToPath(import.meta.url);
  const failure = await LocalSlidesRuntime.start(source(), starter, notADirectory).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(SlidePreviewError);
  expect(failure).toMatchObject({
    message: `Local slide preview start failed: ${process.platform === 'win32' ? 'ENOENT' : 'ENOTDIR'}`,
    retryable: false,
    diagnostic: { code: 'runtime' },
  });
  expect(starter).not.toHaveBeenCalled();
});

test('a failed cleanup can be retried on the same owned compiler', async () => {
  let alive = true;
  let exit: (() => void) | undefined;
  let entry = '';
  const signal = vi
    .fn()
    .mockRejectedValueOnce(new Error('temporary signal failure'))
    .mockImplementation(async () => {
      alive = false;
      exit?.();
    });
  const runtime = await LocalSlidesRuntime.start(source(), async (path) => {
    entry = path;
    return {
      port: 12345,
      process: {
        pid: undefined,
        onDeckCheck: () => () => undefined,
        isAlive: () => alive,
        onExit: (callback) => {
          exit = () => callback(0);
        },
        signal,
      },
    };
  });
  try {
    await expect(runtime.stop()).rejects.toThrow('temporary signal failure');
    expect(runtime.isAlive()).toBe(true);
    await access(entry);
    await runtime.stop();
    expect(runtime.isAlive()).toBe(false);
    await expect(access(entry)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await runtime.stop();
  }
});

async function refusedStart(
  file: string,
  refusal: SlidevRefusal,
  child = liveProcess(silentDeckChecks),
) {
  const digest = createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
  const deckCheck = slidevDeckCheck({ type: 'ok-slidev-checked/1', digest, refusal });
  if (!deckCheck) throw new Error('Compiler refusal was dropped');
  return startLocalSlidev({
    findFreePort: async () => 0,
    spawnSlidev: () => ({ ...child, deckCheck }),
    probeReady: async () => ({ reachable: false }),
    now: Date.now,
    delay: async () => {},
  });
}

test.each([
  { refusal: { sourceIndex: 2 }, diagnostic: { code: 'syntax' } },
  {
    refusal: { sourceIndex: 1, code: 'frontmatter' as const },
    diagnostic: { code: 'frontmatter', line: 7, column: 1 },
  },
])('cleans up and reports the startup refusal $refusal', async ({ refusal, diagnostic }) => {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'ok-refused-deck-'));
  onTestFinished(() => scratch.remove());
  const deck = source();
  deck.content += '\n---\nlayout: center\n---\n# Next\n';
  const start = LocalSlidesRuntime.start(deck, (file) => refusedStart(file, refusal), scratch.path);
  await expect(start).rejects.toMatchObject({ diagnostic, retryable: false });
  expect(await readdir(scratch.path)).toEqual([]);
});

test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0).each([
  {
    refusal: { sourceIndex: 0, code: 'frontmatter' as const },
    diagnostic: { code: 'frontmatter', line: 1, column: 1 },
  },
  { refusal: { sourceIndex: 2 }, diagnostic: { code: 'syntax' } },
  { refusal: null, diagnostic: { code: 'runtime' } },
])(
  'keeps the startup diagnostic $diagnostic while workspace removal is pending',
  async ({ refusal, diagnostic }) => {
    const scratch = await mkdtempDisposable(join(tmpdir(), 'ok-pending-cleanup-'));
    onTestFinished(() => scratch.remove());
    const start = LocalSlidesRuntime.start(
      source(),
      async (file, directory) => {
        await chmod(directory, 0o500);
        if (refusal) return refusedStart(file, refusal);
        await writeFile(join(directory, 'compiler.tmp'), '');
        throw new Error('Expected a read-only workspace');
      },
      scratch.path,
    ).catch((error: unknown) => error);
    onTestFinished(async () => {
      const failure = await start;
      for (const directory of await readdir(scratch.path))
        await chmod(join(scratch.path, directory), 0o700);
      if (failure instanceof PreviewRuntimeStartError) {
        await failure.cleanup.stop();
        expect(await readdir(scratch.path)).toEqual([]);
      }
    });
    const failure = await start;
    expect(
      await readdir(scratch.path),
      'Temporary storage must enforce read-only directories',
    ).toHaveLength(1);
    assert.instanceOf(failure, PreviewRuntimeStartError);
    assert.instanceOf(failure.cause, AggregateError);
    expect(failure.cause.errors).toContainEqual(expect.objectContaining({ code: 'EACCES' }));
    expect(failure.diagnostic).toEqual(diagnostic);
    expect(failure.retryable).toBe(false);
  },
);

test('preserves a compiler refusal while the live child exceeds its exit deadline', async () => {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'ok-refused-compiler-'));
  onTestFinished(() => scratch.remove());
  const child = liveProcess(silentDeckChecks);
  const { promise: stopping, resolve: signalled } = Promise.withResolvers<void>();
  const stalled = {
    ...child,
    signal: async () => {
      setImmediate(signalled);
    },
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const start = LocalSlidesRuntime.start(
    source(),
    (file) => refusedStart(file, { sourceIndex: 0, code: 'frontmatter' }, stalled),
    scratch.path,
  );
  const outcome = start.catch((error: unknown) => error);
  let cleanup: Promise<void> | undefined;
  onTestFinished(async () => {
    await child.signal('SIGKILL');
    await outcome;
    await cleanup;
  });
  await Promise.race([
    stopping,
    start.then(() => {
      throw new Error('Expected the compiler to refuse startup');
    }),
  ]);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(5_000);
  const failure = await outcome;
  assert.instanceOf(failure, PreviewRuntimeStartError);
  expect(failure.cleanup.isAlive()).toBe(true);
  const workspace = await readdir(scratch.path);
  expect(workspace).toHaveLength(1);
  expect(failure).toMatchObject({
    diagnostic: { code: 'frontmatter', line: 1, column: 1 },
    retryable: false,
  });
  const pendingTimers = vi.getTimerCount();
  cleanup = failure.cleanup.stop();
  await Promise.race([cleanup, vi.advanceTimersByTimeAsync(0)]);
  expect(vi.getTimerCount()).toBe(pendingTimers + 1);
  expect(failure.cleanup.isAlive()).toBe(true);
  expect(await readdir(scratch.path)).toEqual(workspace);
  await child.signal('SIGKILL');
  await cleanup;
  expect(vi.getTimerCount()).toBe(pendingTimers);
  expect(await readdir(scratch.path)).toEqual([]);
});

test('keeps the startup workspace until the failed owned compiler has exited', async () => {
  let alive = true;
  const exits: ((code: number | null) => void)[] = [];
  const { promise: killed, resolve: signalled } = Promise.withResolvers<void>();
  const process: SlidevProcess = {
    pid: undefined,
    onDeckCheck: () => () => undefined,
    isAlive: () => alive,
    onExit: (cb) => {
      exits.push(cb);
    },
    signal: async () => {
      signalled();
    },
  };
  let directory = '';
  const pending = LocalSlidesRuntime.start(source(), async (_entry, root) => {
    directory = root;
    return startLocalSlidev({
      findFreePort: async () => 12345,
      spawnSlidev: () => process,
      probeReady: async () => ({ reachable: true, hasVersionMeta: false }),
      now: Date.now,
      delay: async () => {},
    });
  });
  const rejected = expect(pending).rejects.toMatchObject({ diagnostic: { code: 'runtime' } });
  await killed;
  await access(directory);
  alive = false;
  for (const exit of exits) exit(0);
  await rejected;
  await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a startup cleanup deadline retains the actual adapter owner and quota until exit', async () => {
  vi.useFakeTimers();
  let alive = true,
    directory = '',
    signals = 0;
  const exits: ((code: number | null) => void)[] = [];
  const { promise: entered, resolve: cleanupStarted } = Promise.withResolvers<void>();
  const child: SlidevProcess = {
    pid: undefined,
    onDeckCheck: () => () => undefined,
    isAlive: () => alive,
    onExit: (callback) => {
      exits.push(callback);
    },
    signal: async () => {
      if (++signals === 2) cleanupStarted();
    },
  };
  const first = source();
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 1, (deck) =>
    LocalSlidesRuntime.start(deck, async (_entry, root) => {
      directory = root;
      return startLocalSlidev({
        findFreePort: async () => 12345,
        spawnSlidev: () => child,
        probeReady: async () => ({ reachable: true, hasVersionMeta: false }),
        now: Date.now,
        delay: async () => {},
      });
    }),
  );
  try {
    await manager.publish(first);
    const failed = manager
      .open(first.projectId, first.docId, 'fixture')
      .catch((error: unknown) => error);
    await entered;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await failed).toBeInstanceOf(PreviewRuntimeStartError);
    await access(directory);
    await expect(manager.publish({ ...source(), projectId: first.projectId })).rejects.toThrow(
      'capacity',
    );
    alive = false;
    for (const exit of exits) exit(0);
    await manager.sweep();
    await vi.waitFor(async () => {
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    await manager.publish({ ...source(), projectId: first.projectId });
  } finally {
    alive = false;
    for (const exit of exits) exit(0);
    await manager.stop();
    vi.useRealTimers();
  }
});

test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
  'retries actual POSIX workspace removal after permissions recover',
  async () => {
    let alive = true,
      directory = '';
    let exited: (() => void) | undefined;
    const runtime = await LocalSlidesRuntime.start(source(), async (_entry, root) => {
      directory = root;
      return {
        port: 12345,
        process: {
          pid: undefined,
          onDeckCheck: () => () => undefined,
          isAlive: () => alive,
          onExit: (callback) => {
            exited = () => callback(0);
          },
          signal: async () => {
            alive = false;
            exited?.();
          },
        },
      };
    });
    try {
      await chmod(directory, 0o500);
      await expect(runtime.stop()).rejects.toMatchObject({ code: 'EACCES' });
      expect(runtime.isAlive()).toBe(false);
      await chmod(directory, 0o700);
      await runtime.stop();
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await chmod(directory, 0o700).catch(() => {});
      await runtime.stop();
    }
  },
);

test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
  'an update the projection cannot write is a non-retryable runtime failure naming its errno',
  async () => {
    let alive = true;
    let entryFolder = '';
    const initial = source();
    const runtime = await LocalSlidesRuntime.start(initial, async (entry) => {
      entryFolder = dirname(entry);
      return {
        port: 12345,
        process: {
          ...silentDeckChecks,
          pid: undefined,
          isAlive: () => alive,
          onExit: () => undefined,
          signal: async () => {
            alive = false;
          },
        },
      };
    });
    await chmod(entryFolder, 0o500);
    try {
      await expect(
        runtime.update({ ...initial, seq: 1, content: `${initial.content}\n# Next\n` }),
      ).rejects.toMatchObject({
        message: 'Local slide preview update failed: EACCES',
        retryable: false,
        diagnostic: { code: 'runtime' },
      });
    } finally {
      await chmod(entryFolder, 0o700);
      await runtime.stop();
    }
  },
);

const CONFIG_FILES = ['vite.config.ts', 'setup/main.ts', 'uno.config.ts'];

test.each(CONFIG_FILES)(
  'keeps the compiled folder to the deck, its manifest and images when the deck is named %s',
  async (name) => {
    const image = {
      path: '/assets/pixel.png',
      mediaType: 'image/png' as const,
      references: ['pixel.png', 'images/pixel.webp'],
      base64: Buffer.from('pixel').toString('base64'),
    };
    const initial = { ...source([image]), name: storedDocumentPath(name) };
    initial.content += '\n![a](pixel.png)\n\n![b](images/pixel.webp)\n';
    let files: string[] = [];
    let entryName = '';
    const runtime = await LocalSlidesRuntime.start(initial, async (entry, root) => {
      entryName = basename(entry);
      files = (await readdir(root, { recursive: true, withFileTypes: true }))
        .filter((item) => item.isFile())
        .map((item) => relative(root, join(item.parentPath, item.name)));
      return { port: 12345, process: liveProcess(silentDeckChecks) };
    });
    try {
      expect(entryName).toBe(`${basename(name)}.md`);
      expect(files.sort()).toEqual(
        ['package.json', entryName, ...files.filter((file) => /\.(png|webp)$/.test(file))].sort(),
      );
      expect(files.some((file) => CONFIG_FILES.includes(file))).toBe(false);
    } finally {
      await runtime.stop();
    }
  },
);

test.each([...CONFIG_FILES, '../vite.config.ts', '/setup/main.ts', 'folder/../uno.config.ts'])(
  'refuses an image reference that would write %s into the compiled folder',
  async (reference) => {
    const starter = vi.fn<LocalSlidevStarter>();
    await expect(
      LocalSlidesRuntime.start(
        source([
          {
            path: '/assets/pixel.png',
            mediaType: 'image/png',
            references: [reference],
            base64: Buffer.from('pixel').toString('base64'),
          },
        ]),
        starter,
      ),
    ).rejects.toMatchObject({ diagnostic: { code: 'asset' } });
    expect(starter).not.toHaveBeenCalled();
  },
);

const IMPORTED_SLIDE = 'src: ../../../../outside.md';
const uncheckedAdmission: DeckAdmission = {
  admit: async (input) => SlidePreviewSourceSchema.parse(input),
  dispose: () => undefined,
};

test.each(['\n', '\r\n', '\r', '\r\r\n'])(
  'the projection check refuses an imported slide on open and update even when admission lets it through: %j',
  async (ending) => {
    const clean = source();
    const importing = {
      ...clean,
      seq: 1,
      content: `${clean.content}\n---${ending}${IMPORTED_SLIDE}\n---\n# Second\n`,
    };
    const refusal = { diagnostic: { code: 'frontmatter', line: 7 } };
    const starter = vi.fn<LocalSlidevStarter>(async () => ({
      port: 12345,
      process: liveProcess(silentDeckChecks),
    }));
    await expect(
      LocalSlidesRuntime.start(importing, starter, undefined, uncheckedAdmission),
    ).rejects.toMatchObject(refusal);
    expect(starter).not.toHaveBeenCalled();

    const runtime = await LocalSlidesRuntime.start(clean, starter, undefined, uncheckedAdmission);
    onTestFinished(() => runtime.stop());
    const [entry] = starter.mock.calls[0];
    const staged = await readFile(entry, 'utf8');
    await expect(runtime.update(importing)).rejects.toMatchObject(refusal);
    expect(await readFile(entry, 'utf8')).toBe(staged);
  },
);

test('an image inside a slide title cannot become an import when its opening line ends in two carriage returns', async ({
  signal,
}) => {
  const title = "![a](./pixel.png ', src: ../../../../outside.md, class: ')";
  const deck = source([
    {
      path: '/assets/pixel.png',
      mediaType: 'image/png',
      references: ['./pixel.png'],
      base64: Buffer.from('pixel').toString('base64'),
    },
  ]);
  deck.content += `\n![pixel](./pixel.png)\n\n---\r\r\n{ title: "${title}" }\n---\n# Second\n`;
  const { readEntry } = await openProjectedDeck(deck, signal);
  const staged = await readEntry();
  expect(staged).toContain('![pixel](/folder/pixel.png)');
  expect(parseSync(staged, 'deck.md').slides[1].frontmatter).toEqual({ title });
});

test('an edit that leaves the compiled deck unchanged does not wait for the compiler', async () => {
  const image = {
    path: '/assets/pixel.png',
    mediaType: 'image/png' as const,
    references: ['pixel.png'],
    base64: Buffer.from('first').toString('base64'),
  };
  const initial = source([image]);
  initial.content += '\n![a](pixel.png)\n';
  let directory = '';
  let entry = '';
  const runtime = await LocalSlidesRuntime.start(initial, async (entryPath, root) => {
    directory = root;
    entry = entryPath;
    return { port: 12345, process: liveProcess(silentDeckChecks) };
  });
  try {
    const written = new Date('2020-01-01T00:00:00Z');
    await utimes(entry, written, written);
    await runtime.update({
      ...initial,
      seq: 1,
      assets: [{ ...image, base64: Buffer.from('second').toString('base64') }],
    });
    expect(await readFile(join(directory, 'folder/pixel.png'), 'utf8')).toBe('second');
    expect((await stat(entry)).mtime).toEqual(written);
  } finally {
    await runtime.stop();
  }
});

test('an edit the compiler refuses names the first line of the refused slide', async () => {
  let entry = '';
  const initial = source();
  const runtime = await LocalSlidesRuntime.start(initial, async (file) => {
    entry = file;
    return {
      port: 12345,
      process: compilingSlidevProcess(
        () => entry,
        (content) => (content.includes('Refused') ? 2 : undefined),
      ),
    };
  });
  try {
    await expect(
      runtime.update({
        ...initial,
        seq: 1,
        content: `${initial.content}\n---\nhide: true\n---\n\n# Hidden\n\n---\n\n# Refused\n`,
      }),
    ).rejects.toMatchObject({ retryable: false, diagnostic: { code: 'syntax', line: 14 } });
  } finally {
    await runtime.stop();
  }
});

test('an edit is retryable when a live compiler never reports by the check deadline', async () => {
  const initial = source();
  const runtime = await LocalSlidesRuntime.start(initial, async () => ({
    port: 12345,
    process: liveProcess(silentDeckChecks),
  }));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const outcome = runtime
      .update({ ...initial, seq: 1, content: initial.content.replace('Local', 'Edited') })
      .then(
        () => 'resolved',
        (error: unknown) => error,
      );
    while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(await Promise.race([outcome, Promise.resolve('pending')])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.race([outcome, Promise.resolve('pending')])).toMatchObject({
      retryable: true,
      diagnostic: { code: 'runtime' },
    });
    expect(runtime.isAlive()).toBe(true);
  } finally {
    vi.useRealTimers();
    await runtime.stop();
  }
});

test('an edit is retryable when the compiler exits before it reports', async () => {
  const initial = source();
  const process = liveProcess(silentDeckChecks);
  let entry = '';
  const runtime = await LocalSlidesRuntime.start(initial, async (file) => {
    entry = file;
    return { port: 12345, process };
  });
  try {
    const pending = runtime.update({
      ...initial,
      seq: 1,
      content: initial.content.replace('Local', 'Edited'),
    });
    const settled = expect(pending).rejects.toMatchObject({
      retryable: true,
      diagnostic: { code: 'runtime' },
    });
    await vi.waitFor(async () => {
      expect(await readFile(entry, 'utf8')).toContain('# Edited preview');
    });
    await process.signal('SIGKILL');
    await settled;
  } finally {
    await runtime.stop();
  }
});
