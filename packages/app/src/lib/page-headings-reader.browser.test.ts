import { readHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import type { PageHeadingsRead } from '@/editor/source-heading-lines';
import gfmExamples from '../../../core/src/markdown/fixtures/gfm/examples.json';
import builtIns from '../../../core/src/markdown/fixtures/mdx/built-ins.json';
import crashTaxonomy from '../../../core/src/markdown/fixtures/mdx/crash-taxonomy.json';
import indentedJsx from '../../../core/src/markdown/fixtures/mdx/indented-jsx.json';
import largeEmbeds from '../../../core/src/markdown/fixtures/mdx/large-embed.json';
import longPage from '../../../core/src/markdown/fixtures/perf/large-realistic.md?raw';
import { createPageHeadingsReader } from './page-headings-reader';

const CORPUS = [
  ...gfmExamples.map(({ markdown }) => markdown),
  ...builtIns.map(({ blockForm }) => blockForm),
  ...crashTaxonomy.map(({ input }) => input),
  ...indentedJsx.map(({ source }) => source),
  ...largeEmbeds.map(({ source }) => source),
];

const inAPage = (markdown: string) =>
  `# Before &amp; &copy; &ClockwiseContourIntegral;\n\n${markdown}\n\n## After [\`code\`](x) &hearts;\n`;

const readHere = (source: string): PageHeadingsRead => ({ source, ...readHeadings(source) });

function startReading() {
  const answers: PageHeadingsRead[] = [];
  let arrived = Promise.withResolvers<void>();
  const reader = createPageHeadingsReader((read) => {
    answers.push(read);
    arrived.resolve();
    arrived = Promise.withResolvers();
  });
  onTestFinished(() => reader.stop());
  const answered = async (count: number) => {
    while (answers.length < count) await arrived.promise;
  };
  return { reader, answers, answered };
}

test('the outline read in the background is the one read here, for every page of the Markdown corpora', async () => {
  const pages = [...CORPUS, ...CORPUS.map(inAPage), longPage];
  const warned = vi.spyOn(console, 'warn');
  onTestFinished(() => warned.mockRestore());
  const { reader, answers, answered } = startReading();

  for (const [index, page] of pages.entries()) {
    reader.read(page);
    await answered(index + 1);
  }

  expect(warned, 'no page made the worker fail').not.toHaveBeenCalled();
  expect(answers).toEqual(pages.map(readHere));
  expect(answers.at(-1)?.headings.length).toBeGreaterThan(10);
});

test('text that arrives while a page is read is read next, and only its latest version', async () => {
  const { reader, answers, answered } = startReading();

  for (const source of ['# One', '# Two', '# Three']) reader.read(source);
  await answered(2);

  expect(answers).toEqual([readHere('# One'), readHere('# Three')]);
});

test('an answer that was already on its way when the reader stopped is not delivered', () => {
  const asked = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(() => {});
  onTestFinished(() => asked.mockRestore());
  const { reader, answers } = startReading();
  reader.read('# Stopped');
  const worker = asked.mock.contexts[0];
  assert(worker instanceof Worker);
  const answer = new MessageEvent('message', { data: readHeadings('# Stopped') });

  reader.stop();
  worker.dispatchEvent(answer);

  expect(answers).toEqual([]);
});

function stubWorker(worker: typeof Worker) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('Worker', worker);
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
}

test('where the browser starts no worker, the outline is read here', () => {
  stubWorker(
    class extends EventTarget {
      constructor() {
        super();
        throw new Error('blocked');
      }
    } as unknown as typeof Worker,
  );
  const { reader, answers } = startReading();

  reader.read('# One');
  reader.read('# Two');

  expect(answers).toEqual([readHere('# One'), readHere('# Two')]);
});

test('a worker whose script does not load leaves the latest text to be read here, and all that follows', async () => {
  const LoadedWorker = Worker;
  stubWorker(
    class extends LoadedWorker {
      constructor() {
        super('/no-such-worker.js', { type: 'module' });
      }
    },
  );
  const { reader, answers, answered } = startReading();

  reader.read('# One');
  reader.read('# Two');
  expect(answers).toEqual([]);
  await answered(1);
  reader.read('# Three');

  expect(answers).toEqual([readHere('# Two'), readHere('# Three')]);
});
