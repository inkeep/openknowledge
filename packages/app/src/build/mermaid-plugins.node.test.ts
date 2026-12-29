import mermaid from 'mermaid';
import { expect, test } from 'vitest';
import { registerMermaidPlugins } from './mermaid-plugins';

test('an icon whose set could not be loaded stays in the label as written', async () => {
  await registerMermaidPlugins(mermaid);
  mermaid.registerIconPacks([{ name: 'fa', loader: () => Promise.reject(new Error('offline')) }]);

  const { svg } = await mermaid.render('floor-plan', 'flowchart LR\n  A[fa:fa-house]');

  expect(svg).toContain('fa:fa-house');
});
