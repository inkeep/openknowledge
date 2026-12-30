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

async function drawnLink(kind: string, task: string, link: string) {
  renderWithI18n(<MermaidView chart={`${kind}\n  ${task}\n  click draft href ${link}`} />);
  const label = page.getByText('Review', { exact: true });
  await expect.element(label).toBeVisible();
  return label.element().closest('a');
}

test.each([
  ['gantt', 'Review :draft, 2027-01-04, 2d'],
  ['flowchart LR', 'draft[Review]'],
  ['agentflow LR', 'draft[Review]'],
])('%s links keep the reader’s page open', async (kind, task) => {
  const link = await drawnLink(kind, task, '"https://example.org/notes"');

  expect(link).toHaveAttribute('href', 'https://example.org/notes');
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
});

test('a link that names its target keeps it', async () => {
  const link = await drawnLink('flowchart LR', 'draft[Review]', '"https://example.org/" _self');

  expect(link).toHaveAttribute('target', '_self');
});

test.each(['mailto:una@example.org', 'notes/plan.pdf', '#plan'])(
  'a diagram link to %s opens the way it did',
  async (address) => {
    const link = await drawnLink('flowchart LR', 'draft[Review]', `"${address}"`);

    expect(link).toHaveAttribute('href', address);
    expect(link).not.toHaveAttribute('target');
  },
);

async function drawing(chart: string, commitChart = vi.fn((next: string) => next)) {
  const { container } = renderWithI18n(
    <MermaidView chart={chart} editBinding={{ canEdit: true, commitChart }} />,
  );
  await expect
    .poll(() => container.querySelector('.mermaid-ready svg'), { timeout: 10_000 })
    .toBeTruthy();
  const svg = container.querySelector('.mermaid-ready svg');
  if (!svg) throw new Error('The diagram did not draw');
  return svg;
}

test.each([
  'classDef skip display:none\nclass B skip',
  'classDef skip fill:orange,visibility: hidden\nclass B skip',
  'classDef skip display:none\nclassDef bold font-weight:bold\nclass B bold\nclass B skip',
  'style B visibility:hidden',
  'classDef skip,faded display:none\nclass B faded',
  'classDef café display:none\nclass B café',
  'classDef skip display:none\nclass B skip\nstyle B visibility:visible',
  'classDef shown visibility:visible\nclassDef default,skip visibility:hidden\nclassDef other visibility:visible\nclass B shown\nclass B skip\nclass A,C other',
])('the middle box stays out of the drawing with %s', async (rule) => {
  const svg = await drawing(`flowchart LR
  A[Start] -->|send| B[Draft] --> C[Finish]
  ${rule}`);
  expect(svg.querySelectorAll('g.node')).toHaveLength(2);
  expect(svg.outerHTML).not.toContain('Draft');
  expect(svg.textContent).toContain('send');
  expect(svg.querySelectorAll('g.edge')).toHaveLength(2);
});

test.each([
  'classDef default visibility:hidden\n  classDef shown visibility:visible\n  class A,B,C shown',
  'classDef skip display:none\n  class B skip\n  style B display:block',
  'style B display:block\n  classDef skip display:none\n  class B skip',
  'classDef draft fill:#ffd %% display:none hides the drafts\n  class B draft',
])('the middle box is drawn with %s', async (rule) => {
  const svg = await drawing(`flowchart LR
  A[Start] --> B[Draft] --> C[Finish]
  ${rule}`);
  expect(Array.from(svg.querySelectorAll('g.node'), (node) => node.textContent)).toEqual([
    'Start',
    'Draft',
    'Finish',
  ]);
});

test('a hidden shape takes its link along and leaves a title that names it', async () => {
  const commit = vi.fn((next: string) => next);
  const svg = await drawing(
    `---
title: From Draft to Finish
---
flowchart LR
  A[Start\u00a0now] --> Draft:::skip --> C[Finish]
  classDef skip display:none
  click Draft "https://example.com" "Draft"`,
    commit,
  );
  expect(Array.from(svg.querySelectorAll('g.node'), (node) => node.textContent)).toEqual([
    'Start\u00a0now',
    'Finish',
  ]);
  expect(svg.querySelector('a')).toBeNull();
  expect(svg.textContent).toContain('From Draft to Finish');
  expect(commit).not.toHaveBeenCalled();
});

test.each([
  'flowchart LR\n  subgraph Studio[Mix room]\n    Cut --> Blend\n  end\n  classDef skip display:none\n  class Studio skip',
  'stateDiagram-v2\n  state "Mix room" as Studio {\n    Cut --> Blend\n  }\n  style Studio visibility:hidden',
])('hiding a group leaves both shapes inside it: %s', async (chart) => {
  const svg = await drawing(chart);
  expect(svg.textContent).not.toContain('Mix room');
  expect(svg.querySelector('g.cluster, g.statediagram-cluster')).toBeNull();
  expect(svg.textContent).toContain('Cut');
  expect(svg.textContent).toContain('Blend');
});

test('a hidden shape leaves the one with the same name in an embedded diagram', async () => {
  const svg = await drawing(`flowchart LR
  A[Outside] --> B[Finish]
  mermaid inner {
    flowchart LR
      A[Inside] --> C[Done]
  }
  style A display:none`);
  expect(svg.textContent).not.toContain('Outside');
  expect(svg.textContent).toContain('Inside');
});

test.each([
  ['classDef skip display:none\nclass A,B skip', ['Finish']],
  ['classDef default visibility:hidden', []],
])('one rule can hide multiple boxes with %s', async (rule, visible) => {
  const svg = await drawing(`flowchart LR
  A[Start] --> B[Draft] --> C[Finish]
  ${rule}`);
  expect(Array.from(svg.querySelectorAll('g.node'), (node) => node.textContent)).toEqual(visible);
});

test.each([
  'stateDiagram-v2\nStart --> Draft\nclassDef skip visibility:hidden\nclass Draft skip',
  'stateDiagram-v2\nStart --> Draft\nclassdef skip visibility:hidden\nclass Draft skip',
  'flowchart LR\nsubgraph Studio\nStart --> Draft\nstyle Draft visibility:visible\nend\nstyle Draft visibility:hidden',
  'classDiagram\nStart --> Draft\nstyle Draft display:none',
  'erDiagram\nStart ||--o{ Draft : has\nstyle Draft visibility:hidden',
  'erDiagram\nStart ||--o{ Draft : has\nstyle Other , Draft display:none',
  'block-beta\nStart Draft\nclassDef skip display:none\nclass Draft skip',
])('a hidden shape stays out of %s', async (chart) => {
  const svg = await drawing(chart);
  expect(svg.textContent).not.toContain('Draft');
  expect(svg.textContent).toContain('Start');
});
