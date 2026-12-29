import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getCollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { MermaidView } from './components/Mermaid';
import { EditorLifecycleFlush } from './EditorLifecycleFlush';

vi.mock('./DocumentContext', () => ({ useDocumentContext: () => ({ providerPool: null }) }));

test.each([
  ['closes', () => window.dispatchEvent(new PageTransitionEvent('pagehide'))],
  ['is frozen', () => document.dispatchEvent(new Event('freeze'))],
])(
  'a diagram label still being typed is saved before a browser tab that %s stops sharing',
  async (_, leave) => {
    const heard: string[] = [];
    const lifecycle = getCollaborationLifecycle();
    const unregister = lifecycle.register({
      prepareSuspend: () => {
        heard.push('sharing stops');
        return true;
      },
      suspend: () => {},
      resume: () => {},
    });
    lifecycle.setEnabled(true);
    const commitChart = (next: string) => {
      heard.push(next);
      return next;
    };
    const app = renderWithI18n(
      <>
        <EditorLifecycleFlush />
        <MermaidView
          chart={'flowchart LR\nA[Harbor] --> B[Road]'}
          editBinding={{ canEdit: true, commitChart }}
        />
      </>,
    );
    onTestFinished(() => {
      vi.useRealTimers();
      app.unmount();
      unregister();
      lifecycle.setEnabled(false);
    });
    const label = page.getByText('Harbor', { exact: true });
    await expect.element(label).toBeVisible();
    await label.dblClick();
    await expect
      .poll(() => document.activeElement?.closest('.ok-mermaid-svg [contenteditable="true"]'))
      .toBeTruthy();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await userEvent.keyboard('Pier');

    leave();
    expect(heard).toEqual(['flowchart LR\nA[Pier] --> B[Road]', 'sharing stops']);
  },
);
