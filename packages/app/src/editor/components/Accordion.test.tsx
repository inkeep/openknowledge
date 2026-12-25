import { renderToString } from 'react-dom/server';
import { expect, test } from 'vitest';
import { Accordion } from './Accordion.tsx';

test('an accordion shows the icon its author chose', () => {
  const shows = (icon?: string) =>
    renderToString(
      <Accordion title="Hello" icon={icon}>
        body
      </Accordion>,
    ).includes('accordion-icon');

  expect(shows('lucide:Bug')).toBe(true);
  expect(shows()).toBe(false);
});
