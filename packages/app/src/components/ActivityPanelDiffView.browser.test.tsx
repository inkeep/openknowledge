import axe from 'axe-core';
import { describe, expect, test } from 'vitest';
import { pierreShadow } from '@/test-utils/pierre-shadow';
import { sourceDiffFixture } from '@/test-utils/source-diff-worker.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { ActivityPanelDiffView } = await import('./ActivityPanelDiffView');

const SIMPLE_BEFORE = 'line one\nline two\noriginal line\nline four\nline five\n';
const SIMPLE_AFTER = 'line one\nline two\nchanged line\nline four\nline five\n';

const FILL = 'lorem ipsum dolor sit amet consectetur '.repeat(36);
const LONG_LINE_BEFORE = `${FILL}originalword${FILL}\n`;
const LONG_LINE_AFTER = `${FILL}changedword${FILL}\n`;

describe('ActivityPanelDiffView — No changes branches', () => {
  test('renders the No changes placeholder when before equals after', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture('same content\n', 'same content\n')}
      />,
    );
    expect(container.textContent).toContain('No changes');
    expect(container.querySelector('diffs-container')).toBeNull();
  });

  test('renders the No changes placeholder for empty strings', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture('', '')}
      />,
    );
    expect(container.textContent).toContain('No changes');
    expect(container.querySelector('diffs-container')).toBeNull();
  });

  test('keeps the activity-panel-diff wrapper on the placeholder', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture('x\n', 'x\n')}
      />,
    );
    expect(container.querySelector('.activity-panel-diff')).not.toBeNull();
  });
});

describe('ActivityPanelDiffView — shadow root contract', () => {
  test('mounts the shadow root inside the activity panel wrapper', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture(SIMPLE_BEFORE, SIMPLE_AFTER)}
      />,
    );
    const shadow = await pierreShadow(container);
    expect(shadow).not.toBeNull();
    expect(shadow.host).toBe(container.querySelector('diffs-container'));
    expect(container.querySelector('.activity-panel-diff')).not.toBeNull();
  });

  test('mounts Pierre without error on unusual string content', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture('---\n!!!\n@@@\n', 'different content\n')}
      />,
    );
    const shadow = await pierreShadow(container);
    expect(shadow.textContent).toContain('!!!');
    expect(shadow.textContent).toContain('@@@');
    expect(shadow.textContent).toContain('different content');
  });
});
describe('ActivityPanelDiffView — whole-file context (no hunk separator)', () => {
  test('parseDiffOptions.context renders all lines without a separator for a multi-line document', async () => {
    const head = 'changed line\n';
    const middle = Array.from({ length: 18 }, (_, i) => `context line ${i + 1}\n`).join('');
    const tail = 'another changed\n';
    const before = `${head}${middle}unchanged tail\n`;
    const after = `${head.replace('changed', 'modified')}${middle}${tail}`;
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture(before, after)}
      />,
    );
    const shadow = await pierreShadow(container);
    expect(shadow.textContent).toContain('context line 18');
    expect(shadow.textContent).not.toContain('unmodified lines');
  });
});

describe('ActivityPanelDiffView — whole-line change highlighting', () => {
  test('a modified line is marked as a changed row without word-level emphasis', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture(SIMPLE_BEFORE, SIMPLE_AFTER)}
      />,
    );
    const shadow = await pierreShadow(container);
    expect(shadow.querySelector('[data-line-type="change-addition"]')).not.toBeNull();
    expect(shadow.querySelector('[data-line-type="change-deletion"]')).not.toBeNull();
    expect(
      shadow.querySelector('[data-content] [data-line-type="change-deletion"]')?.textContent,
    ).toContain('original line');
    expect(
      shadow.querySelector('[data-content] [data-line-type="change-addition"]')?.textContent,
    ).toContain('changed line');
    expect(shadow.querySelectorAll('[data-content] [data-diff-span]')).toHaveLength(0);
  });
});

describe('ActivityPanelDiffView — bounded line rendering', () => {
  test('long modified lines render as changed rows', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture(LONG_LINE_BEFORE, LONG_LINE_AFTER)}
      />,
    );
    const shadow = await pierreShadow(container);
    expect(
      shadow.querySelector('[data-content] [data-line-type="change-addition"]'),
    ).not.toBeNull();
    expect(shadow.textContent).toContain('changedword');
  });
});

describe('ActivityPanelDiffView — axe accessibility', () => {
  test('mounted Pierre pane has no WCAG violations in Chromium', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture(SIMPLE_BEFORE, SIMPLE_AFTER)}
      />,
    );
    await pierreShadow(container);
    const results = await axe.run(container, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    });
    expect(results.violations).toEqual([]);
  });
});

describe('ActivityPanelDiffView — Pierre option contract', () => {
  test('wraps lines in one column with classic indicators and no file header', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture(SIMPLE_BEFORE, SIMPLE_AFTER)}
      />,
    );
    const root = await pierreShadow(container);
    expect(root.querySelector('pre[data-indicators="classic"]')).not.toBeNull();
    expect(root.querySelector('[data-diffs-header]')).toBeNull();
    expect(root.querySelector('pre[data-diff-type="single"]')).not.toBeNull();
    expect(root.querySelector('pre[data-overflow="wrap"]')).not.toBeNull();
  });

  test('applies the OK theme — shadow :host maps Pierre tokens onto app tokens', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture(SIMPLE_BEFORE, SIMPLE_AFTER)}
      />,
    );
    const shadow = await pierreShadow(container);
    const css = Array.from(shadow.querySelectorAll('style'))
      .map((el) => el.textContent ?? '')
      .join('\n');
    expect(css).toContain('--diffs-fg:var(--foreground)');
    expect(css).toContain('--diffs-bg:var(--background)');
  });
});

describe('ActivityPanelDiffView — gutter aria-hidden injection', () => {
  test('hides gutter rows from screen readers and applies the glyph override', async () => {
    const { container } = renderWithI18n(
      <ActivityPanelDiffView
        onRenderFailure={() => expect.unreachable('Diff rendering failed')}
        diff={sourceDiffFixture(SIMPLE_BEFORE, SIMPLE_AFTER)}
      />,
    );
    const shadow = await pierreShadow(container);
    const allLineTypeEls = Array.from(shadow.querySelectorAll('[data-line-type]'));
    const gutterRows = allLineTypeEls.filter((el) => !el.closest('[data-content]'));
    expect(gutterRows.length).toBeGreaterThan(0);
    for (const row of gutterRows) {
      expect(row.getAttribute('aria-hidden')).toBe('true');
    }
    expect(shadow.querySelector('[data-ok-glyph-override]')).not.toBeNull();
  });
});
