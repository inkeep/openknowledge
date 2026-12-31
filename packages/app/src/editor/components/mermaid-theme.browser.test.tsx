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
const RELEASES = 'gitGraph\n  commit\n  commit tag: "v1.0"';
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

async function drawColors(chart: string) {
  applyTheme({ id: 'default', kind: 'light' });
  const { container } = renderWithI18n(<MermaidView chart={chart} />);
  await expect
    .poll(() => container.querySelector('.mermaid-ready svg'), { timeout: 10_000 })
    .toBeTruthy();
  return (selector: string) => {
    const shape = container.querySelector(`.mermaid-ready ${selector}`);
    if (!shape) throw new Error(`Missing ${selector}`);
    return hex(getComputedStyle(shape).fill);
  };
}

test.each([
  ['flowchart', 'flowchart LR\n  Box --> Shelf', 'g.node text', 'g.node rect'],
  ['sequence', SEQUENCE, 'text.actor', 'rect.actor'],
  ['class', 'classDiagram\n  class Order {\n    +int id\n  }', 'text.member', 'rect.outer-path'],
  ['state', 'stateDiagram-v2\n  Open --> Closed', 'g.node text', 'g.node rect'],
  ['entity', 'erDiagram\n  STORE ||--o{ ITEM : holds', 'text.name', 'rect.outer-path'],
  ['Git branch', RELEASES, 'text.branch-label0', 'rect.branchLabelBkg'],
  ['Git tag', RELEASES, 'text.tag-label', 'polygon.tag-label-bkg'],
])(
  '%s labels read on the usual boxes when the diagram asks for white letters',
  async (_, chart, word, box) => {
    const plain = await drawColors(chart);
    for (const header of [
      '%%{init: {"themeVariables":{"primaryTextColor":"#fff"}}}%%',
      '%%{init: {"themeVariables":{"primaryTextColor":"rgb(255, 255, 255)"}}}%%',
      '---\nconfig:\n  themeVariables:\n    primaryColor: "#164e63"\n    primaryTextColor: "#ffffff"\n---',
    ]) {
      const colors = await drawColors(`${header}\n${chart}`);
      expect(colors(box)).toBe(plain(box));
      expect(contrastRatio(colors(word), colors(box))).toBeGreaterThanOrEqual(4.5);
    }
    const [kind, ...rest] = chart.split('\n');
    const below = '%%{init: {"themeVariables":{"primaryTextColor":"#fff"}}}%%';
    const colors = await drawColors([kind, below, ...rest].join('\n'));
    expect(contrastRatio(colors(word), colors(box))).toBeGreaterThanOrEqual(4.5);
  },
);

test.each([
  '"primaryTextColor":"#ff0000"',
  '"primaryTextColor":"#fff","primaryTextColor":"#ff0000"',
])('readable red lettering keeps its color with %s', async (settings) => {
  const colors = await drawColors(`%%{init: {"themeVariables":{${settings}}}}%%\n${FLOWCHART}`);
  expect(colors('g.node text')).toBe('#ff0000');
});

test('a purple box keeps its white title and the name below a stick figure', async () => {
  const colors =
    await drawColors(`%%{init: {"themeVariables":{"primaryTextColor":"#fff","primaryColor":"#164e63"}}}%%
sequenceDiagram
  box Purple Staff
    actor Guide
    participant Desk
  end
  Guide->>Desk: Call`);
  expect(colors('text.actor-man')).toBe('#ffffff');
  expect(colors('.box text')).toBe('#ffffff');
});

test.each([false, ' false '])(
  'a release tag on the color of the diagram keeps its white letters when gitNodeColors is %j',
  async (gitNodeColors) => {
    const themeVariables = { primaryTextColor: '#fff', primaryColor: '#164e63', gitNodeColors };
    const colors = await drawColors(
      `%%{init: ${JSON.stringify({ themeVariables })}}%%\n${RELEASES}`,
    );
    expect(colors('.tag-label')).toBe('#ffffff');
    expect(contrastRatio('#ffffff', colors('.tag-label-bkg'))).toBeGreaterThanOrEqual(4.5);
  },
);

test.each([
  [
    'a release tag',
    'the usual look is spelled out',
    RELEASES,
    true,
    '.tag-label',
    '.tag-label-bkg',
  ],
  [
    'a release tag',
    'a commit is named "fill: gaps"',
    `${RELEASES}\n  commit id: "fill: gaps"`,
    undefined,
    '.tag-label',
    '.tag-label-bkg',
  ],
  ['a participant', 'a Git setting stands beside', SEQUENCE, false, 'text.actor', 'rect.actor'],
])(
  '%s reads although white letters are asked for when %s',
  async (_word, _when, chart, gitNodeColors, word, box) => {
    const settings = { themeVariables: { primaryTextColor: '#fff', gitNodeColors } };
    const colors = await drawColors(`%%{init: ${JSON.stringify(settings)}}%%\n${chart}`);
    expect(contrastRatio(colors(word), colors(box))).toBeGreaterThanOrEqual(4.5);
  },
);

test('a dark group keeps its white title', async () => {
  const colors =
    await drawColors(`%%{init: {"themeVariables":{"primaryTextColor":"#fff","primaryColor":"#164e63"}}}%%
flowchart LR
  subgraph Kitchen
    Cook --> Serve
  end
  style Kitchen fill:#1b5e20`);
  expect(colors('.cluster-label')).toBe('#ffffff');
});

const TASKS = `gantt
  section Prep
  Sort :done, a, 2026-01-01, 3d
  Pack :b, after a, 3d
  Ship :active, c, after b, 3d`;

test('open and completed tasks stand apart on a light Gantt chart, and a linked name reads on its bar', async () => {
  const colors = await drawColors(`${TASKS}\n  click b href "https://example.com/pack"`);
  expect(contrastRatio(colors('rect.done0'), colors('rect.task0'))).toBeGreaterThan(1.3);
  expect(contrastRatio(colors('a text'), colors('rect.task0'))).toBeGreaterThanOrEqual(4.5);
});

test.each(['mainBkg', 'gradientStart'])(
  'a Gantt chart that sets %s keeps its open task fill',
  async (key) => {
    const colors = await drawColors(`%%{init: {"themeVariables":{"${key}":"#fff"}}}%%\n${TASKS}`);
    expect(colors('rect.task0')).toBe('#cccccc');
  },
);
