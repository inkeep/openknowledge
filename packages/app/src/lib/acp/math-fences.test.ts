import { expect, test } from 'vitest';
import { settleMathFences } from './math-fences.ts';

test('leaves dollar signs alone in a code block that shows an indented block', () => {
  const message = '```md\n1. Step\n\n    ```sh\n    run\n    ```\n\n$$\n```';

  expect(settleMathFences(message)).toBe(message);
  expect(settleMathFences(`${message}\n\n$$`)).toBe(`${message}\n\n\\$\\$`);
});
