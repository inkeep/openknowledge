import { expect, test } from 'vitest';
import { cpuTimeGrowth } from '../../../test-support/work-growth.vitest.test-helper.ts';
import { newFormsFor } from './changed-lines.ts';

test.each([
  ['hidden notes that never end', '<!--', 0],
  ['backticks that never end', '`', 1],
])('a line with many %s is weighed in proportion to its length', (_what, sign, forms) => {
  const weigh = (count: number) => {
    const text = `** one** ${sign.repeat(count)}\n`;
    return newFormsFor(text, text, text.replace(' one', '&#x20;one'), () => true);
  };
  const counts = { small: 512, large: 32_768 };
  for (const count of Object.values(counts)) expect(weigh(count)?.forms).toHaveLength(forms);

  const step = counts.large / counts.small;
  const growth = cpuTimeGrowth(
    () => weigh(counts.small),
    () => weigh(counts.large),
    step,
  );
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});
