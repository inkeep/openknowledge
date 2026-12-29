import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { browserPoint, tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { MermaidLightbox, MermaidView } from './Mermaid';

function EmbeddedDiagram() {
  const [open, setOpen] = useState(false);
  const chart = 'flowchart LR\n A[Draft] --> B[Review] --> C[Publish]';
  return (
    <div data-testid="reader" style={{ overflowY: 'auto', height: 440 }}>
      <div style={{ height: 340 }}>
        <MermaidView chart={chart} onExpand={() => setOpen(true)} />
      </div>
      <div style={{ height: 160 }} />
      <MermaidLightbox chart={chart} open={open} onOpenChange={setOpen} />
    </div>
  );
}

const finger = (x: number, y: number, id = 0) => ({ ...browserPoint(x, y), id });
type Fingers = ReturnType<typeof finger>[];
type TouchType = 'touchStart' | 'touchMove' | 'touchEnd';
const touch = (type: TouchType, ...touchPoints: Fingers) =>
  cdp().send('Input.dispatchTouchEvent', { type, touchPoints });
const touchAt = (timestamp: number, type: TouchType, ...touchPoints: Fingers) =>
  cdp().send('Input.dispatchTouchEvent', { type, touchPoints, timestamp });

test('panning over sequence messages in an editable drawing never reorders them', async () => {
  await page.viewport(390, 740);
  const chart = 'sequenceDiagram\n Alice->>Bob: First\n Bob->>Alice: Second\n Alice->>Bob: Third';
  const commitChart = vi.fn((next: string) => next);
  const { container } = render(
    <div style={{ height: 620 }}>
      <MermaidView chart={chart} editBinding={{ canEdit: true, commitChart }} />
    </div>,
  );
  const first = page.getByText('First', { exact: true });
  await expect.element(first).toBeVisible();
  const top = () => container.querySelector('.mw-svg-host > svg')?.getBoundingClientRect().top;
  await expect
    .poll(() => container.querySelector<SVGSVGElement>('.mw-svg-host > svg')?.style.transform)
    .toBeTruthy();
  await document.fonts.ready;
  const box = first.element().getBoundingClientRect();
  const from = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const start = top();
  if (start === undefined) throw new Error('Missing diagram');
  await touch('touchStart', finger(from, y));
  await touch('touchMove', finger(from, y + 160));
  await touch('touchEnd');
  await expect.poll(top).toBeCloseTo(start + 160, 0);
  expect(commitChart).not.toHaveBeenCalled();
});

afterEach(cleanup);

test('swipe reads the page, tap expands the drawing, pinch and drag explore it, Done returns', async () => {
  await page.viewport(390, 740);
  render(<EmbeddedDiagram />);
  const reader = screen.getByTestId('reader');
  const expand = page.getByRole('button', { name: 'Expand diagram' });
  await expect.element(expand).toBeEnabled();
  const rect = reader.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + 205;
  const scrolled = new Promise<void>((resolve) =>
    reader.addEventListener('scrollend', () => resolve(), { once: true }),
  );
  const swipedAt = Date.now() / 1000;
  await touchAt(swipedAt, 'touchStart', finger(x, y));
  await touchAt(swipedAt + 0.016, 'touchMove', finger(x, y - 40));
  await touchAt(swipedAt + 0.032, 'touchMove', finger(x, y - 80));
  await touchAt(swipedAt + 0.048, 'touchEnd');
  await scrolled;
  expect(reader.scrollTop).toBeGreaterThan(0);
  expect(screen.queryByRole('dialog')).toBeNull();
  const offset = reader.scrollTop;
  await touch('touchStart', finger(x, y - offset));
  await touch('touchEnd');
  const dialog = await screen.findByRole('dialog');
  await settleAnimations();
  const drawing = () => {
    const svg = dialog.querySelector<SVGSVGElement>('.ok-mermaid-svg svg');
    if (!svg?.style.transform) throw new Error('Waiting for the expanded drawing');
    return svg.getBoundingClientRect();
  };
  await expect
    .poll(() => dialog.querySelector<SVGSVGElement>('.ok-mermaid-svg svg')?.style.transform)
    .toBeTruthy();
  const before = drawing();
  await touch('touchStart', finger(130, 310), finger(250, 310, 1));
  await touch('touchMove', finger(90, 330), finger(290, 330, 1));
  await touch('touchEnd');
  await expect.poll(() => drawing().width / before.width).toBeCloseTo(200 / 120, 3);
  const zoomed = drawing();
  expect((190 - zoomed.x) / zoomed.width).toBeCloseTo((190 - before.x) / before.width, 3);
  expect((330 - zoomed.y) / zoomed.height).toBeCloseTo((310 - before.y) / before.height, 3);
  await touch('touchStart', finger(240, 320));
  await touch('touchMove', finger(165, 380));
  await touch('touchEnd');
  await waitFor(() => expect(drawing().x).toBeCloseTo(zoomed.x - 75, 0));
  const map = within(dialog).getByRole('button', { name: 'Diagram overview' });
  await tapElementCenter(map);
  await waitFor(() => {
    const centered = drawing();
    expect(centered.left + centered.width / 2).toBeCloseTo(innerWidth / 2, 0);
  });
  await tapElementCenter(within(dialog).getByRole('button', { name: 'Find' }));
  const search = page.getByRole('dialog').getByRole('textbox', { name: 'Find', exact: true });
  await expect.element(search).toHaveFocus();
  await search.fill('Review');
  await expect
    .element(page.getByRole('dialog').getByTestId('find-replace-bar').getByRole('status'))
    .toMatchTextContent(/1 \/ 1/);
  await tapElementCenter(within(dialog).getByRole('button', { name: 'Close find' }));
  await expect
    .element(page.getByRole('dialog').getByRole('button', { name: 'Find' }))
    .toHaveFocus();
  await tapElementCenter(within(dialog).getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(reader.scrollTop).toBe(offset);
  await expect.element(expand).toBeVisible();
});
