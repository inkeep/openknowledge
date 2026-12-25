import { waitFor } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { ActivityPanelDiffView } from '@/components/ActivityPanelDiffView';
import { pierreShadow } from '@/test-utils/pierre-shadow';
import { sourceDiffFixture } from '@/test-utils/source-diff-worker.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { collectChangeAnchors, watchPierreShadowRoots } from './diff-change-nav';

test('a change inside a watched diff is heard once, however often the watch is renewed, until it stops', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  onTestFinished(() => container.remove());
  const host = document.createElement('diffs-container');
  container.append(host);
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  let heard = 0;
  const watcher = watchPierreShadowRoots(container, () => {
    heard += 1;
  });
  watcher.sync();
  watcher.sync();

  shadow.append(document.createElement('span'));
  await waitFor(() => expect(heard).toBe(1));

  watcher.disconnect();
  shadow.append(document.createElement('span'));
  await Promise.resolve();
  expect(heard).toBe(1);
});

test('each run of changed rows is one stop, whether lines were changed, removed or added', async () => {
  const { container } = renderWithI18n(
    <ActivityPanelDiffView
      onRenderFailure={() => expect.unreachable('Diff rendering failed')}
      diff={sourceDiffFixture(
        'line 1\noriginal A\noriginal B\nline 4\nremoved\nline 6\nline 7\n',
        'line 1\nchanged A\nchanged B\nline 4\nline 6\nadded\nline 7\n',
      )}
    />,
  );
  await pierreShadow(container);

  expect(collectChangeAnchors(container).map(({ textContent }) => textContent?.trim())).toEqual([
    'original A',
    'removed',
    'added',
  ]);
});
