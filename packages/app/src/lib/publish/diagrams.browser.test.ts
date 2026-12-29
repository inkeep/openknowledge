import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { contrastRatio } from '@inkeep/openknowledge-core/theme/base16';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { Editor } from '@tiptap/core';
import { expect, test } from 'vitest';
import { sharedExtensions } from '@/editor/extensions/shared';
import { cssColorToHex } from '@/lib/css-color-to-hex';
import { drawDiagrams } from './diagrams';

test('publish draws both themes with one host renderer and omits only invalid diagrams', async ({
  onTestFinished,
}) => {
  const charts = ['sankey-beta\nRiver,Coast,2', 'flowchart LR\nA[West] --> B[East]'];
  const fence = (code: string) => ['```mermaid', code, '```'].join('\n');
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  function open(markdown: string) {
    const editor = new Editor({ extensions: sharedExtensions, content: manager.parse(markdown) });
    onTestFinished(() => editor.destroy());
    return editor;
  }
  const loads: HTMLScriptElement[] = [];
  const observer = new MutationObserver((rows) => {
    for (const row of rows) {
      for (const el of row.addedNodes) {
        if (el instanceof HTMLScriptElement && el.integrity.startsWith('sha384-')) loads.push(el);
      }
    }
  });
  observer.observe(document.head, { childList: true });
  onTestFinished(() => observer.disconnect());
  expect(await drawDiagrams(open('Survey notes'))).toEqual([]);
  expect(loads).toHaveLength(0);
  const mixed = open(['flowchart LR\nA[', ...charts, charts[0]].map(fence).join('\n\n'));
  const [variants, other] = await Promise.all([
    drawDiagrams(mixed),
    drawDiagrams(open(fence(charts[1]))),
  ]);
  expect(variants.map((item) => item.sourceHash)).toEqual(
    await Promise.all(charts.map((chart) => sha256Hex(new TextEncoder().encode(chart)))),
  );
  expect(other).toHaveLength(1);
  for (const [i, variant] of variants.entries()) {
    for (const svg of [variant.light, variant.dark]) {
      const drawing = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
      expect(drawing.localName).toBe('svg');
      expect(drawing.textContent).toContain(i === 0 ? 'River' : 'West');
    }
    expect(variant.dark).not.toEqual(variant.light);
  }
  expect(loads).toHaveLength(1);
});

test('overlapping publishes draw the light picture of a chart in light colors', async ({
  onTestFinished,
}) => {
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const open = () => {
    const editor = new Editor({
      extensions: sharedExtensions,
      content: manager.parse('```mermaid\npie\n"North" : 5\n"South" : 3\n"East" : 2\n```'),
    });
    onTestFinished(() => editor.destroy());
    return editor;
  };
  const fillsOf = (svg: string | undefined) => {
    const drawing = document.createElement('div');
    drawing.innerHTML = svg ?? '';
    document.body.append(drawing);
    onTestFinished(() => drawing.remove());
    return Array.from(
      drawing.querySelectorAll('.pieCircle'),
      (slice) => getComputedStyle(slice).fill,
    );
  };
  const [alone] = await drawDiagrams(open());
  const light = fillsOf(alone?.light);
  expect(light).toHaveLength(3);
  expect(fillsOf(alone?.dark)).not.toEqual(light);

  const overlapping = await Promise.all([1, 2, 3].map(() => drawDiagrams(open())));

  expect(overlapping.map(([drawn]) => fillsOf(drawn?.light))).toEqual([light, light, light]);
});

test('published shapes stand out from the light and dark page whatever theme the author uses', async ({
  onTestFinished,
}) => {
  const root = document.documentElement;
  root.style.setProperty('--background', '#b3123a');
  onTestFinished(() => {
    root.style.removeProperty('--background');
  });
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const editor = new Editor({
    extensions: sharedExtensions,
    content: manager.parse('```mermaid\nflowchart LR\nA[West] --> B[East]\n```'),
  });
  onTestFinished(() => editor.destroy());

  const [diagram] = await drawDiagrams(editor);

  for (const [svg, page] of [
    [diagram.light, '#ffffff'],
    [diagram.dark, '#181818'],
  ]) {
    const drawing = document.createElement('div');
    drawing.innerHTML = svg;
    document.body.append(drawing);
    onTestFinished(() => drawing.remove());
    const outlines = Array.from(drawing.querySelectorAll('g.node rect'), (node) =>
      cssColorToHex(getComputedStyle(node).stroke),
    );
    expect(outlines).toHaveLength(2);
    for (const outline of outlines)
      expect(contrastRatio(outline ?? page, page)).toBeGreaterThanOrEqual(3);
  }
});
