import { expect, test } from 'vitest';
import { cpuTimeGrowth } from '../../../test-support/work-growth.vitest.test-helper.ts';
import { componentPropWarnings } from './component-prop-advice.ts';
import { BUILT_IN_COMPONENTS } from './component-reference.ts';

const advise = (props: readonly string[]) => {
  const page = `<Callout ${props.join(' ')}>\n\nBody\n\n</Callout>\n`;
  return () => componentPropWarnings(page, BUILT_IN_COMPONENTS);
};

test('advice on unknown props takes work in proportion to the page', () => {
  expect(advise(['zeta', 'title', 'alpha', 'zeta'])()).toEqual([
    {
      kind: 'component_prop_invalid',
      component: 'Callout',
      problems: [
        { line: 1, prop: 'zeta' },
        { line: 1, prop: 'alpha' },
        { line: 1, prop: 'zeta' },
      ],
      props: expect.arrayContaining([expect.any(String)]),
    },
  ]);

  const counts = { small: 2_000, large: 32_000 };
  const unknown = (count: number) => advise(Array.from({ length: count }, () => 'a'));
  for (const count of Object.values(counts))
    expect(unknown(count)()[0]?.problems).toHaveLength(count);
  const step = counts.large / counts.small;
  const growth = cpuTimeGrowth(unknown(counts.small), unknown(counts.large), step);
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});
