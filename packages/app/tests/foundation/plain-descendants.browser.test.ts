import { expect, test } from 'vitest';
import { commands } from 'vitest/browser';

test('the app ships the styles for what a highlighted menu row holds in the form a browser can skip', async () => {
  const stylesheet = await commands.buildAppStylesheet();
  const row = String.raw`.data-highlighted\:\*\*\:text-accent-foreground[data-highlighted]`;
  expect(stylesheet).toContain(`${row} *`);
  expect(stylesheet).not.toContain(`:is(${row} *)`);
});
