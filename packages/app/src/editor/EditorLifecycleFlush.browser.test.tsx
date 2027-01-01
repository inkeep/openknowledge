import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getCollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { MermaidView } from './components/Mermaid';
import { EditorLifecycleFlush } from './EditorLifecycleFlush';
import { openMarkdownPage } from './open-markdown-page.test-helper';

interface Pool {
  readonly flushOnHide: () => void;
  readonly openPaths: () => string[];
}
const { context } = vi.hoisted(() => ({ context: { providerPool: null as Pool | null } }));
vi.mock('./DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./DocumentContext')>()),
  useDocumentContext: () => context,
}));

const closeTab = () => window.dispatchEvent(new PageTransitionEvent('pagehide'));
const freezeTab = () => document.dispatchEvent(new Event('freeze'));

function hideTab() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  visibility.mockRestore();
}

test.each([
  { way: 'closes', leave: closeTab, states: ['sharing stops', 'copy is kept'] },
  { way: 'is frozen', leave: freezeTab, states: ['sharing stops'] },
  { way: 'is hidden', leave: hideTab, states: ['copy is kept'] },
])(
  'a title still being typed is on the page before a browser tab that $way stops sharing or keeps its copy',
  async ({ leave, states }) => {
    const markdown = '> [!NOTE] Old tip\n> Tip body.\n\nAfter.\n';
    const heard: [state: string, page: string][] = [];
    let saved = () => '';
    context.providerPool = {
      flushOnHide: () => heard.push(['copy is kept', saved()]),
      openPaths: () => [],
    };
    const lifecycle = getCollaborationLifecycle();
    const unregister = lifecycle.register({
      prepareSuspend: () => {
        heard.push(['sharing stops', saved()]);
        return true;
      },
      suspend: () => {},
      resume: () => {},
    });
    lifecycle.setEnabled(true);
    const app = renderWithI18n(<EditorLifecycleFlush />);
    onTestFinished(() => {
      app.unmount();
      unregister();
      lifecycle.setEnabled(false);
      context.providerPool = null;
    });
    ({ saved } = openMarkdownPage(markdown));
    const title = page.getByRole('textbox', { name: 'Title' });
    await title.click();
    await userEvent.keyboard('{End} and more');
    await expect.element(title).toHaveTextContent('Old tip and more');
    expect(saved()).toBe(markdown);

    leave();

    const withTitle = markdown.replace('Old tip', 'Old tip and more');
    expect(heard).toEqual(states.map((state) => [state, withTitle]));
  },
);

test.each([
  ['closes', closeTab],
  ['is frozen', freezeTab],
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
