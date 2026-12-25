import { renderToString } from 'react-dom/server';
import { expect, test } from 'vitest';
import { Tab } from './Tab.tsx';

test('a tab is named by its trimmed label, and "Tab" when it has none', () => {
  const nameOf = (label?: string) => {
    // @ts-expect-error -- Markdown can leave out the required label.
    const html = renderToString(<Tab label={label}>body</Tab>);
    return /data-tab-label="([^"]*)"/.exec(html)?.[1];
  };
  expect(nameOf('Quick start')).toBe('Quick start');
  expect(nameOf('  npm  ')).toBe('npm');
  expect(['', '   ', undefined].map(nameOf)).toEqual(['Tab', 'Tab', 'Tab']);
});
