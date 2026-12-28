import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { cpuTimeGrowth } from '../../../test-support/work-growth.vitest.test-helper.ts';
import { schema } from './md-manager.ts';
import { blocksInLog } from './misread-lines.ts';

const FIRST_SIGN = 0xf0000;

test('a page with many of the characters that can number its blocks is weighed in proportion to its length', () => {
  const pageOf = (count: number) => {
    const words = Array.from({ length: count }, (_, at) =>
      String.fromCodePoint(FIRST_SIGN + at),
    ).join('');
    const fragment = new Y.Doc().getXmlFragment('default');
    const paragraph = new Y.XmlElement('paragraph');
    fragment.insert(0, [paragraph]);
    paragraph.insert(0, [new Y.XmlText(words)]);
    const read = (text: string) => ({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    });
    return () =>
      blocksInLog(
        {
          textInStep: words,
          hands: '',
          holdsWholePast: true,
          wasReadAsItStands: () => true,
          wasChangedOnPage: () => false,
        },
        fragment,
        schema,
        words,
        ({ content = [] }) => content[0].content?.[0].text ?? '',
        () => read('otherwise'),
      ).wereMisread({ ofPage: [0, 1], inText: [0, 1] }, words, words);
  };
  const counts = { small: 512, large: 32_768 };
  const [small, large] = [pageOf(counts.small), pageOf(counts.large)];
  expect([small(), large()]).toEqual([true, true]);

  const step = counts.large / counts.small;
  const growth = cpuTimeGrowth(small, large, step);
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});
