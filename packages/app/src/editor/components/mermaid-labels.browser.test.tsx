import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { MermaidView } from './Mermaid';

afterEach(cleanup);

async function drawnLabel(label: string) {
  const { container } = renderWithI18n(<MermaidView chart={`flowchart LR\n  A[${label}]`} />);
  const node = () => container.querySelector('.mermaid-ready g.node');
  await expect.poll(() => node()?.textContent, { timeout: 10_000 }).toBeTruthy();
  return {
    words: node()?.textContent?.trim(),
    pictures: node()?.querySelectorAll('path').length,
    drawing: container.querySelector('.mermaid-ready svg')?.outerHTML,
  };
}

test.each(['fa:fa-house', 'fa:fa-home', 'far:fa-bell', 'fab:fa-github'])(
  'the icon %s stands beside its words',
  async (icon) => {
    expect(await drawnLabel(`${icon} Home`)).toMatchObject({ words: 'Home', pictures: 1 });
  },
);

test('an icon that no set has leaves only the words of its label', async () => {
  expect(await drawnLabel('fa:fa-harbor-gate Harbor')).toMatchObject({
    words: 'Harbor',
    pictures: 0,
  });
});

test.each([
  'Order <!-- ask Ann --> tea',
  'Order<!-- ask Ann about <b>tea</b> --> tea',
  'Order <!-- ask Ann -->tea<!-- ask Ann again',
])('a comment in a label is not in the drawing: %s', async (label) => {
  const { words, drawing } = await drawnLabel(`"${label}"`);

  expect(words?.replace(/\s+/g, ' ')).toBe('Order tea');
  expect(drawing).not.toContain('ask Ann');
});

test('the words beside an icon can be changed on the drawing', async () => {
  const commitChart = vi.fn((next: string) => next);
  renderWithI18n(
    <MermaidView
      chart={'flowchart LR\n  A[fa:fa-house Home]'}
      editBinding={{ canEdit: true, commitChart }}
    />,
  );
  await userEvent.dblClick(page.getByText('Home', { exact: true }));
  await userEvent.keyboard('{End} office{Enter}');

  await expect
    .poll(() => commitChart.mock.lastCall?.[0], { timeout: 10_000 })
    .toBe('flowchart LR\n  A[fa:fa-house Home office]');
});
