import { contrastRatio } from '@inkeep/openknowledge-core/theme/base16';
import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cssColorToHex } from '@/lib/css-color-to-hex';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../../tests/foundation/theme-cases.test-helper';
import { MermaidView } from './Mermaid';

const FLOWCHART = 'flowchart LR\n  A[Start] --> B[Finish]';
const SEQUENCE =
  'sequenceDiagram\n  autonumber\n  participant Ann\n  participant Bob\n  Ann->>Bob: Hello\n  Note right of Bob: Thinking';

withAppStylesheet();
afterEach(cleanup);

function hex(color: string): string {
  const value = cssColorToHex(color);
  if (value === null) throw new Error(`not a color: ${color}`);
  return value;
}

function canvasColor(): string {
  return hex(getComputedStyle(document.documentElement).getPropertyValue('--background'));
}

function outlines(container: HTMLElement, selector: string): string[] {
  return Array.from(container.querySelectorAll(`.mermaid-ready ${selector}`), (shape) =>
    hex(getComputedStyle(shape).stroke),
  );
}

async function drawn(container: HTMLElement, selector: string, count: number): Promise<string[]> {
  return vi.waitFor(
    () => {
      const found = outlines(container, selector);
      expect(found).toHaveLength(count);
      return found;
    },
    { timeout: 10_000 },
  );
}

function stepColors(container: HTMLElement) {
  const step = container.querySelector('.mermaid-ready .sequenceNumber');
  const dot = container.querySelector('.mermaid-ready .sequenceNumberCircle');
  if (!step || !dot) throw new Error('the step has no number');
  return { step: hex(getComputedStyle(step).fill), dot: hex(getComputedStyle(dot).fill) };
}

describe.each(THEME_CASES)('in the $id $kind theme', (theme) => {
  test('shape outlines stand out from the canvas and keep their shadow', async () => {
    applyTheme(theme);
    const { container } = renderWithI18n(<MermaidView chart={FLOWCHART} />);

    const nodes = await drawn(container, 'g.node rect', 2);

    for (const outline of nodes)
      expect(contrastRatio(outline, canvasColor())).toBeGreaterThanOrEqual(3);
    const node = container.querySelector('.mermaid-ready g.node rect');
    expect(node && getComputedStyle(node).filter).toMatch(/^drop-shadow\(/);
  });

  test('sequence outlines stand out, and note text and step numbers read on their fill', async () => {
    applyTheme(theme);
    const { container } = renderWithI18n(<MermaidView chart={SEQUENCE} />);

    const shapes = [
      ...(await drawn(container, 'rect.actor', 4)),
      ...outlines(container, 'rect.note'),
    ];

    expect(shapes).toHaveLength(5);
    for (const outline of shapes)
      expect(contrastRatio(outline, canvasColor())).toBeGreaterThanOrEqual(3);
    const note = container.querySelector('.mermaid-ready rect.note');
    const text = Array.from(container.querySelectorAll('.mermaid-ready text')).find((label) =>
      label.textContent?.includes('Thinking'),
    );
    if (!note || !text) throw new Error('the note did not draw');
    const ink = hex(getComputedStyle(text.querySelector('tspan') ?? text).fill);
    expect(contrastRatio(ink, hex(getComputedStyle(note).fill))).toBeGreaterThanOrEqual(4.5);
    const { step, dot } = stepColors(container);
    expect(contrastRatio(step, dot)).toBeGreaterThanOrEqual(4.5);
  });
});

test.each(['#666666', '#ffffff'])(
  'step numbers read on the line color %s that the diagram sets',
  async (color) => {
    applyTheme({ id: 'default', kind: 'dark' });
    const settings = `---\nconfig:\n  theme: forest\n  themeVariables:\n    signalColor: "${color}"\n---\n`;
    const { container } = renderWithI18n(<MermaidView chart={settings + SEQUENCE} />);

    await drawn(container, 'rect.actor', 4);

    const { step, dot } = stepColors(container);
    expect(dot).toBe(color);
    expect(contrastRatio(step, dot)).toBeGreaterThanOrEqual(4.5);
  },
);

test('an open diagram takes outlines for the new canvas when the color theme changes', async () => {
  applyTheme({ id: 'default', kind: 'dark' });
  const { container } = renderWithI18n(<MermaidView chart={FLOWCHART} />);
  const [before] = await drawn(container, 'g.node rect', 2);

  applyTheme({ id: 'catppuccin-frappe', kind: 'dark' });
  await expect.poll(() => outlines(container, 'g.node rect')[0]).not.toBe(before);

  expect(contrastRatio(before, canvasColor())).toBeLessThan(3);
  const [after] = await drawn(container, 'g.node rect', 2);
  expect(contrastRatio(after, canvasColor())).toBeGreaterThanOrEqual(3);
});

test.each([
  ['', ''],
  [' below a comment', '%% drawn by hand\n\n'],
])(
  'a light diagram that names its own Mermaid theme%s keeps the colors of that theme',
  async (_where, before) => {
    const { container } = renderWithI18n(
      <MermaidView chart={`${before}---\nconfig:\n  theme: forest\n---\n${FLOWCHART}`} />,
    );

    expect(await drawn(container, 'g.node rect', 2)).toEqual(['#13540c', '#13540c']);
  },
);

test('a message that mentions a theme keeps outlines that stand out', async () => {
  applyTheme({ id: 'default', kind: 'light' });
  const { container } = renderWithI18n(
    <MermaidView chart={'sequenceDiagram\n  Ann->>Bob: theme: dark'} />,
  );

  for (const outline of await drawn(container, 'rect.actor', 4))
    expect(contrastRatio(outline, canvasColor())).toBeGreaterThanOrEqual(3);
});
