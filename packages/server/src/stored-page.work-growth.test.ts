import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../test-support/work-growth.vitest.test-helper.ts';
import { mdManager } from './md-manager.ts';
import { takesFromPage } from './stored-page.ts';

const NOTE = '> [!NOTE]\n';

test.each<[string, (count: number) => string[]]>([
  ['many callouts that are the same', (count) => Array(count).fill(`${NOTE}> one\n`)],
  [
    'many callouts that differ',
    (count) => Array.from({ length: count }, (_, at) => `${NOTE}> ${at}\n`),
  ],
  ['a callout of many lines that are the same', (count) => [NOTE.repeat(count)]],
])('a page with %s is weighed in proportion to its length', async (_what, calloutsOf) => {
  const measureWork = await startWorkProfiler(Session, (url) =>
    /\/src\/(stored-page|component-places)\.ts/.test(url),
  );
  const measure = async (count: number) => {
    const callouts = calloutsOf(count);
    const between = 'Say it\n';
    const text = callouts.map((callout) => callout + between).join('');
    const content = callouts.map((callout) => ({
      type: 'jsxComponent',
      attrs: { sourceDirty: false, sourceRaw: callout.trimEnd() },
      content: [],
    }));
    const { result, work } = await measureWork(() => {
      const accepts = takesFromPage(
        mdManager,
        {
          textInStep: text,
          hands: '1'.repeat(text.length + 1),
          holdsWholePast: true,
          wasReadAsItStands: () => false,
          wasChangedOnPage: () => false,
        },
        { type: 'doc', content },
        text,
        {
          withMisreadCells: () => undefined,
          wereMisread: () => false,
          wereChangedOnPage: () => false,
        },
      );
      let at = 0;
      return text.split(/(?<=\n)/).map((line, index) => {
        const place = [index, index + 1] as const;
        at += line.length;
        return accepts(at - line.length, line, `${line.trimEnd()} now\n`, {
          inText: place,
          ofPage: place,
        });
      });
    });
    expect(result).toEqual(text.split(/(?<=\n)/).map((line) => line === between));
    return work;
  };
  const counts = { small: 64, large: 512 };
  await measure(counts.small);
  const small = await measure(counts.small);
  const large = await measure(counts.large);

  expect(large).toBeGreaterThan(small);
  expect(large / small, `${small} to ${large}`).toBeLessThanOrEqual(
    (counts.large / counts.small) ** 1.5,
  );
});
