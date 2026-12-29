import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pierreShadow } from '@/test-utils/pierre-shadow';
import { sourceDiffFixture } from '@/test-utils/source-diff-worker.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ActivityPanelDiffView } from './ActivityPanelDiffView';
import { ConflictFilePreview } from './ConflictFilePreview';
import { ConflictView } from './ConflictView';
import {
  BRAIN_URL,
  installBridge,
  op,
  REVISION,
  uninstallBridge,
} from './cloud/CloudFolderReviewDialog.test-helper';
import { CloudFolderReviewItem } from './cloud/CloudFolderReviewItem';

const before = 'Seed\n\nWater\nHarvest\n\nStore\n';
const after = 'Seed\nWater\n\n\nHarvest\n\nStore\n';
const unified = 'Seed\n\nWater\n\n\nHarvest\n\nStore';

async function select(container: HTMLElement, selector = '[data-content]') {
  const root = await pierreShadow(container);
  const content = root.querySelector(selector);
  const selection = document.getSelection();
  if (!content || !selection) throw new Error('Cannot select the comparison');
  selection.selectAllChildren(content);
  onTestFinished(() => selection.removeAllRanges());
}

function written({ clipboardData }: ClipboardEvent) {
  return Object.fromEntries(
    Array.from(clipboardData?.types ?? [], (type) => [type, clipboardData?.getData(type)]),
  );
}

async function copy() {
  const copied = Promise.withResolvers<{ leftToBrowser: boolean; written: object }>();
  const take = (event: ClipboardEvent) =>
    copied.resolve({ leftToBrowser: !event.defaultPrevented, written: written(event) });
  window.addEventListener('copy', take, { once: true });
  onTestFinished(() => window.removeEventListener('copy', take));
  await userEvent.copy();
  return copied.promise;
}

function renderTimelineSource() {
  return renderWithI18n(
    <ActivityPanelDiffView
      diff={sourceDiffFixture(before, after)}
      onRenderFailure={() => expect.unreachable()}
    />,
  );
}

test('Timeline Source copies added, removed and unchanged blank lines without the gutter', async () => {
  const { container } = renderTimelineSource();
  await select(container);
  expect(await copy()).toEqual({ leftToBrowser: false, written: { 'text/plain': unified } });
});

test('Select All copies the same lines where the browser sends the event to the page', async () => {
  const { container } = renderTimelineSource();
  document.getSelection()?.selectAllChildren(await pierreShadow(container));
  onTestFinished(() => document.getSelection()?.removeAllRanges());
  const event = new ClipboardEvent('copy', {
    bubbles: true,
    cancelable: true,
    clipboardData: new DataTransfer(),
  });
  document.body.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(written(event)).toEqual({ 'text/plain': unified });
});

async function lineText(container: HTMLElement, line: string) {
  const root = await pierreShadow(container);
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    if (texts.currentNode.textContent?.trim() === line) return texts.currentNode;
  }
  throw new Error(`No line reads ${line}`);
}

test('part of the lines is copied from where it begins to where it ends', async () => {
  const { container } = renderTimelineSource();
  const [start, end] = [await lineText(container, 'Water'), await lineText(container, 'Harvest')];
  document.getSelection()?.setBaseAndExtent(start, 2, end, 3);
  onTestFinished(() => document.getSelection()?.removeAllRanges());
  expect(await copy()).toEqual({
    leftToBrowser: false,
    written: { 'text/plain': 'ter\n\n\nHar' },
  });
});

test.each(['above', 'below'])(
  'a selection that goes on %s the comparison is left to the browser to copy',
  async (side) => {
    const { container } = renderTimelineSource();
    const line = await lineText(container, 'Harvest');
    const outside = document.createElement('p');
    outside.textContent = 'Kitchen';
    container[side === 'above' ? 'prepend' : 'append'](outside);
    document.getSelection()?.setBaseAndExtent(line, 3, outside, side === 'above' ? 0 : 1);
    onTestFinished(() => document.getSelection()?.removeAllRanges());
    expect(await copy()).toEqual({ leftToBrowser: true, written: {} });
  },
);

test.each([
  {
    browser: 'has no call for places in a shadow root',
    selection: { getComposedRanges: undefined },
  },
  {
    browser: 'wants the shadow roots one by one, as Safari 17 does',
    selection: {
      getComposedRanges: (...roots: unknown[]) => {
        if (roots.some((root) => !(root instanceof ShadowRoot))) throw new TypeError('No root');
        return [];
      },
    },
  },
  { browser: 'selects in several places, as Firefox does', selection: { rangeCount: 2 } },
])('a browser that $browser copies the lines itself, without an error', async ({ selection }) => {
  const { container } = renderTimelineSource();
  await select(container);
  const live = document.getSelection();
  if (!live) throw new Error('Nothing is selected');
  for (const [key, value] of Object.entries(selection)) {
    Object.defineProperty(live, key, { configurable: true, value });
    onTestFinished(() => void Reflect.deleteProperty(live, key));
  }
  const onError = vi.fn((event: ErrorEvent) => event.preventDefault());
  window.addEventListener('error', onError);
  onTestFinished(() => window.removeEventListener('error', onError));

  expect(await copy()).toEqual({ leftToBrowser: true, written: {} });
  expect(onError).not.toHaveBeenCalled();
});

test('a single line is left to the browser to copy', async () => {
  const { container } = renderTimelineSource();
  await select(container, '[data-content] > [data-line]');
  expect(await copy()).toEqual({ leftToBrowser: true, written: {} });
});

test('a file preview in a conflict keeps blank lines in the selection', async () => {
  const { container } = renderWithI18n(
    <ConflictFilePreview filename="garden.txt" content={after} />,
  );
  await select(container);
  expect(await copy()).toEqual({ leftToBrowser: false, written: { 'text/plain': after } });
});

test('selecting text in a conflict keeps blank lines', async () => {
  const { container } = renderWithI18n(
    <ConflictView
      fileName="garden.txt"
      ours={`${after}Today\n`}
      base={`${after}Monday\n`}
      theirs={`${after}Tomorrow\n`}
      onResolve={() => expect.unreachable()}
    />,
  );
  await select(container);
  expect(await copy()).toEqual({
    leftToBrowser: false,
    written: { 'text/plain': expect.stringContaining(after) },
  });
});

test('a synced folder review keeps blank lines in the selection', async () => {
  installBridge({
    item: () => ({
      ok: true,
      local: { kind: 'document', text: after },
      cloud: { kind: 'document', text: before },
    }),
  });
  onTestFinished(uninstallBridge);
  const { container } = renderWithI18n(
    <CloudFolderReviewItem
      entry={op('edit', 'update', 'garden.txt')}
      target={{
        projectUrl: BRAIN_URL,
        bindingId: 'binding-1',
        generation: 7,
        reviewId: 'review-1',
        revision: REVISION,
      }}
    />,
  );
  await select(container);
  expect(await copy()).toEqual({ leftToBrowser: false, written: { 'text/plain': unified } });
});
