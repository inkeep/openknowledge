import { cleanup, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import {
  __resetMentionDirectoryForTests,
  loadMentionNamingList,
} from '@/editor/mentions/mention-discovery';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { readResource } from '@/lib/data/resource';
import { workspaceMentionIds } from '@/lib/data/resources/mention-people';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  CommentEmojiButton,
  CommentMentionInput,
  type CommentMentionInputHandle,
} from './CommentMentionInput';
import { setCommentsAvailable } from './provider';

vi.mock('@/components/emoji-picker', async () => {
  const { Button } = await import('@/components/ui/base-button');
  const { Input } = await import('@/components/ui/input');
  return {
    FrimousseEmojiPicker: ({ onSelect }: { onSelect: (emoji: string) => void }) => (
      <div className="flex h-[326px] w-[320px] flex-col gap-2 p-2">
        <Input placeholder="Search emoji" />
        <Button
          type="button"
          variant="ghost"
          aria-label="Party popper"
          onClick={() => onSelect('🎉')}
        >
          🎉
        </Button>
      </div>
    ),
  };
});

const defaultMentionPages = [
  { documentPath: 'notes/plan.md', title: 'Plan', kind: 'page' },
  { documentPath: 'notes', title: 'Notes', kind: 'folder' },
] as const;
const mentionPages = vi.hoisted(() => ({
  current: null as readonly { documentPath: string; title: string; kind: string }[] | null,
}));

vi.mock('../editor/mentions/mention-discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/mentions/mention-discovery')>()),
  loadMentionPages: async () => mentionPages.current ?? defaultMentionPages,
}));

afterEach(() => {
  cleanup();
});

function FloatingCard() {
  const inputRef = useRef<CommentMentionInputHandle>(null);
  return (
    <div className="fixed inset-x-0 top-0 z-[60] h-[600px] w-88 bg-popover p-3">
      <CommentMentionInput
        inputRef={inputRef}
        value=""
        mentions={[]}
        onChange={() => {}}
        onSubmit={() => {}}
        ariaLabel="Comment"
        placeholder="Comment"
      />
      <CommentEmojiButton inputRef={inputRef} />
    </div>
  );
}

function renderInFloatingCard() {
  return renderWithI18n(<FloatingCard />);
}

async function openEmojiPicker() {
  await userEvent.click(screen.getByRole('button', { name: 'Emoji' }));
  return screen.findByRole('dialog', { name: 'Emoji picker' });
}

test('the emoji picker opens above the floating comment card', async () => {
  renderInFloatingCard();

  const picker = await openEmojiPicker();

  const box = picker.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  expect(hit !== null && picker.contains(hit)).toBe(true);
});

test('opening the emoji picker puts focus in its search field', async () => {
  renderInFloatingCard();

  await openEmojiPicker();

  const search = screen.getByPlaceholderText('Search emoji');
  await waitFor(() => expect(document.activeElement).toBe(search));
});

test('Escape closes the emoji picker and returns focus to the comment', async () => {
  renderInFloatingCard();
  await openEmojiPicker();

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).toBeNull());
  const comment = screen.getByRole('textbox', { name: 'Comment' });
  await waitFor(() => expect(comment.contains(document.activeElement)).toBe(true));
});

test('choosing an emoji puts it in the comment and returns focus there', async () => {
  renderInFloatingCard();
  await openEmojiPicker();

  await userEvent.click(screen.getByRole('button', { name: 'Party popper' }));

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).toBeNull());
  const comment = screen.getByRole('textbox', { name: 'Comment' });
  expect(comment.textContent).toContain('🎉');
  await waitFor(() => expect(comment.contains(document.activeElement)).toBe(true));
});

test('formats Markdown, links and code blocks in the comment composer', async () => {
  renderWithI18n(
    <CommentMentionInput
      value={'**Review** https://example.com\n\n- ✅ Ready\n\n```ts\nconst timeoutMs = 5000;\n```'}
      mentions={[]}
      onChange={() => {}}
      onSubmit={() => {}}
      ariaLabel="Markdown comment"
      placeholder="Comment"
    />,
  );
  const field = await screen.findByRole('textbox', { name: 'Markdown comment' });
  expect(field.querySelector('strong')?.textContent).toBe('Review');
  expect(field.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
  expect(field.querySelector('li')?.textContent).toBe('✅ Ready');
  expect(field.querySelector('pre > code')?.textContent).toBe('const timeoutMs = 5000;');
});

function UnsharedComment({
  initialBody = '',
  audience = 'private',
  focusAt = 'end',
}: {
  initialBody?: string;
  audience?: string;
  focusAt?: 'start' | 'end';
}) {
  const [body, setBody] = useState(initialBody);
  return (
    <CommentMentionInput
      value={body}
      mentions={[]}
      onChange={(next) => setBody(next.body)}
      onSubmit={() => {}}
      audience={audience}
      focusOnMount={focusAt}
      ariaLabel="Unshared comment"
      placeholder="Comment"
    />
  );
}

test.each([
  ['typed key by key', () => userEvent.keyboard('A *word*'), 'A *word'],
  [
    'handed over in one piece',
    async () => {
      await userEvent.keyboard('A ');
      await cdp().send('Input.insertText', { text: '*word*' });
    },
    'A ',
  ],
])('one Undo after a word in italics %s keeps the text before it', async (_how, enter, kept) => {
  renderWithI18n(<UnsharedComment />);
  const field = await screen.findByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(document.activeElement).toBe(field));

  await enter();
  expect(field.querySelector('em')?.textContent).toBe('word');

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');

  expect(field.querySelector('em')).toBeNull();
  expect(field.textContent).toBe(kept);
});

const LOAD_FAILED = "Couldn't load every mention. Type @ again to retry.";
const PRIVATE_HINT = /People can only be mentioned in comments visible to Everyone\./;

test('shared comments keep known mentions while workspace access loads and after it fails', async () => {
  const cloudPage = markPageAsCloudWeb();
  setBrowserBrainId('0a0b0c0d-0000-4000-8000-000000000001');
  setCommentsAvailable(true);
  onTestFinished(() => {
    __resetMentionDirectoryForTests();
    setCommentsAvailable(false);
    setBrowserBrainId(null);
    cloudPage.remove();
    vi.unstubAllGlobals();
  });
  const editor = { userId: 'usr_ivy000000001', displayName: 'Ivy' };
  const owner = { userId: 'usr_olu000000001', displayName: 'Olu' };
  const viewer = { userId: 'usr_vera00000001', displayName: 'Vera' };
  const workspace = Promise.withResolvers<Response>();
  const readWorkspace = vi
    .fn(async () => Response.json(brainMemberPage([viewer])))
    .mockReturnValueOnce(workspace.promise);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.searchParams.get('accessFrom') === 'workspace') return readWorkspace();
    return Response.json(
      brainMemberPage([editor, { ...owner, role: 'owner' }, { ...viewer, role: 'viewer' }]),
    );
  });
  await loadMentionNamingList();
  const onChange = vi.fn();
  const onSubmit = vi.fn();
  renderWithI18n(
    <CommentMentionInput
      value=""
      mentions={[]}
      onChange={onChange}
      onSubmit={onSubmit}
      ariaLabel="Comment"
      placeholder="Comment"
    />,
  );
  const field = page.getByRole('textbox', { name: 'Comment' });
  await field.click();
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', `<@${editor.userId}>`);
  field.element().dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }));
  expect(onChange).toHaveBeenLastCalledWith({
    body: 'Ivy',
    mentions: [{ userId: editor.userId, start: 0, end: 3 }],
  });

  await userEvent.keyboard(' and @');
  await expect.element(page.getByText('Loading...')).toBeVisible();
  const ownerOption = page.getByRole('option', { name: /^Olu/ });
  const viewerOption = page.getByRole('option', { name: /^Vera/ });
  await expect.element(ownerOption).toBeVisible();
  await expect.element(viewerOption).not.toBeInTheDocument();
  workspace.resolve(publicApiError(403, 'FORBIDDEN', 'Access denied'));
  await expect.element(page.getByText(LOAD_FAILED)).toBeVisible();
  await expect.element(viewerOption).not.toBeInTheDocument();
  await userEvent.keyboard('Ol');
  await expect.element(ownerOption).toBeVisible();
  await userEvent.keyboard('{Enter}');
  expect(onSubmit).not.toHaveBeenCalled();
  expect(onChange).toHaveBeenLastCalledWith({
    body: 'Ivy and Olu',
    mentions: [
      { userId: editor.userId, start: 0, end: 3 },
      { userId: owner.userId, start: 8, end: 11 },
    ],
  });

  await userEvent.keyboard(' @Ver');
  await expect.element(viewerOption).toBeVisible();
  await expect.element(page.getByText(LOAD_FAILED)).not.toBeInTheDocument();
});

test('a pasted mention of someone who can only view stays a mention', async () => {
  const cloudPage = markPageAsCloudWeb();
  setBrowserBrainId('0a0b0c0d-0000-4000-8000-000000000003');
  setCommentsAvailable(true);
  onTestFinished(() => {
    __resetMentionDirectoryForTests();
    setCommentsAvailable(false);
    setBrowserBrainId(null);
    cloudPage.remove();
    vi.unstubAllGlobals();
  });
  const viewer = { userId: 'usr_vera00000001', displayName: 'Vera' };
  vi.stubGlobal('fetch', async () =>
    Response.json(brainMemberPage([{ ...viewer, role: 'viewer' }])),
  );
  const onChange = vi.fn();
  renderWithI18n(
    <CommentMentionInput
      value=""
      mentions={[]}
      onChange={onChange}
      onSubmit={() => {}}
      ariaLabel="Comment"
      placeholder="Comment"
    />,
  );
  const field = page.getByRole('textbox', { name: 'Comment' });
  await field.click();
  await expect.poll(() => readResource(workspaceMentionIds)).toEqual([viewer.userId]);

  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', `<@${viewer.userId}>`);
  field.element().dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }));
  expect(onChange).toHaveBeenLastCalledWith({
    body: 'Vera',
    mentions: [{ userId: viewer.userId, start: 0, end: 4 }],
  });
});

test('typing @ in a private Cloud comment offers files and explains the people restriction', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(<UnsharedComment />);
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await userEvent.type(field, 'Hi @');

  expect(await screen.findByText(PRIVATE_HINT)).toBeVisible();
  expect(await screen.findByRole('option', { name: /^Plan.*notes\/plan\.md/ })).toBeTruthy();
  expect(screen.getAllByRole('option')).toHaveLength(1);
});

test('pressing the mention list outside its options keeps the mention being typed in the middle of a comment', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(<UnsharedComment initialBody="end" focusAt="start" />);
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  await userEvent.keyboard('Hi @');
  await waitFor(() => expect(field.textContent).toBe('Hi @end'));
  const option = await screen.findByRole('option', { name: /^Plan.*notes\/plan\.md/ });
  const list = option.closest<HTMLElement>('[data-suggestion-popup="comment-mention"]');
  if (list === null) throw new Error('the mention option is not in its list');

  await page.elementLocator(list).click({ position: { x: 2, y: 2 } });

  expect(screen.getByRole('option', { name: /^Plan.*notes\/plan\.md/ })).toBeTruthy();
  expect(field.textContent).toBe('Hi @end');
  expect(field.contains(document.activeElement)).toBe(true);
});

test('typing @ in a Cloud comment whose audience this build does not know offers files without saying only you can see it', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(<UnsharedComment audience="workspace" />);
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await userEvent.type(field, 'Hi @');

  expect(await screen.findByRole('option', { name: /^Plan.*notes\/plan\.md/ })).toBeTruthy();
  expect(screen.getAllByRole('option')).toHaveLength(1);
  expect(screen.queryByText(PRIVATE_HINT)).toBeNull();
});

function typedMention(field: HTMLElement): Element {
  const typed = field.querySelector('.suggestion');
  if (typed?.textContent !== '@') throw new Error('no mention is being typed');
  return typed;
}

test('the mention list opens just under the @ being typed, not under the whole field', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(
    <div className="w-[36rem]">
      <UnsharedComment initialBody={'First line\n\nSecond line'} />
    </div>,
  );
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  await document.fonts.ready;
  await userEvent.keyboard('{ArrowUp}{End} @');

  const list = (await screen.findByRole('listbox')).closest<HTMLElement>(
    '[data-suggestion-popup="comment-mention"]',
  );
  if (list === null) throw new Error('the mention list has no popup');
  const atBox = typedMention(field).getBoundingClientRect();
  const listBox = list.getBoundingClientRect();
  const fieldBox = field.getBoundingClientRect();

  expect(listBox.top).toBeGreaterThanOrEqual(atBox.bottom);
  expect(listBox.top - atBox.bottom).toBeLessThan(12);
  expect(listBox.top).toBeLessThan(fieldBox.bottom);
  expect(Math.abs(listBox.left - atBox.left)).toBeLessThan(2);
});

test('in a right-to-left page the mention list opens under the @ and extends the way the text runs', async () => {
  const cloudPage = markPageAsCloudWeb();
  document.documentElement.dir = 'rtl';
  onTestFinished(() => {
    document.documentElement.removeAttribute('dir');
    cloudPage.remove();
  });
  renderWithI18n(
    <div className="w-[36rem]">
      <UnsharedComment initialBody={'سطر أول\n\nسطر ثان'} />
    </div>,
  );
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  await document.fonts.ready;
  await userEvent.keyboard('{ArrowUp}{End} @');

  const list = (await screen.findByRole('listbox')).closest<HTMLElement>(
    '[data-suggestion-popup="comment-mention"]',
  );
  if (list === null) throw new Error('the mention list has no popup');
  const atBox = typedMention(field).getBoundingClientRect();
  const listBox = list.getBoundingClientRect();

  expect(listBox.top).toBeGreaterThanOrEqual(atBox.bottom);
  expect(listBox.top - atBox.bottom).toBeLessThan(12);
  expect(Math.abs(listBox.right - atBox.right)).toBeLessThan(2);
});

test('the mention list stays under the @ when the comment field scrolls', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  const lines = Array.from({ length: 14 }, (_, index) => `Line ${index + 1}`);
  renderWithI18n(
    <div className="w-[36rem]">
      <UnsharedComment initialBody={lines.join('\n\n')} />
    </div>,
  );
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  await document.fonts.ready;
  await userEvent.keyboard('{End} @');
  const list = (await screen.findByRole('listbox')).closest<HTMLElement>(
    '[data-suggestion-popup="comment-mention"]',
  );
  if (list === null) throw new Error('the mention list has no popup');
  const atBox = () => typedMention(field).getBoundingClientRect();
  expect(field.scrollTop).toBeGreaterThan(0);
  const before = atBox().bottom;

  field.scrollTop -= 30;
  await waitFor(() => expect(atBox().bottom - before).toBeGreaterThan(20));

  await waitFor(() => {
    const gap = list.getBoundingClientRect().top - atBox().bottom;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(12);
  });
});

test('beside the edge of the window the mention list slides back to stay on screen', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(
    <div className="fixed top-0 right-0 w-80">
      <UnsharedComment initialBody="What does the onboarding flow describe" />
    </div>,
  );
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  await document.fonts.ready;
  await userEvent.keyboard('{End} @');

  const list = (await screen.findByRole('listbox')).closest<HTMLElement>(
    '[data-suggestion-popup="comment-mention"]',
  );
  if (list === null) throw new Error('the mention list has no popup');
  const line = field.querySelector('p')?.firstChild;
  if (!line?.textContent) throw new Error('the comment has no text');
  const at = document.createRange();
  at.setStart(line, line.textContent.length - 1);
  at.setEnd(line, line.textContent.length);
  const atBox = at.getBoundingClientRect();
  expect(atBox.left + list.offsetWidth).toBeGreaterThan(window.innerWidth);

  await waitFor(() => {
    const listBox = list.getBoundingClientRect();
    expect(listBox.right).toBeLessThanOrEqual(window.innerWidth);
    expect(listBox.top).toBeGreaterThanOrEqual(atBox.bottom);
  });
});

test('pressing another control closes the mention list', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(
    <div className="w-[36rem]">
      <button type="button">Reply</button>
      <UnsharedComment />
    </div>,
  );
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  await userEvent.keyboard('@');
  await screen.findByRole('listbox');

  await userEvent.click(screen.getByRole('button', { name: 'Reply' }));

  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
});

test('arrowing through a long mention list keeps the selected option in view', async () => {
  const cloudPage = markPageAsCloudWeb();
  mentionPages.current = Array.from({ length: 20 }, (_, index) => ({
    documentPath: `notes/page-${index + 1}.md`,
    title: `Page ${index + 1}`,
    kind: 'page',
  }));
  onTestFinished(() => {
    mentionPages.current = null;
    cloudPage.remove();
  });
  renderWithI18n(
    <div className="w-[36rem]">
      <UnsharedComment />
    </div>,
  );
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(field.contains(document.activeElement)).toBe(true));
  await userEvent.keyboard('@Page');
  const scroller = (await screen.findByRole('listbox')).parentElement;
  if (!scroller) throw new Error('the mention list has no scroller');
  scroller.style.maxHeight = '120px';
  const last = screen.getAllByRole('option').length - 1;

  await userEvent.keyboard(`{ArrowDown>${last}/}`);

  const options = screen.getAllByRole('option');
  const selected = options.find((option) => option.getAttribute('aria-selected') === 'true');
  if (!selected) throw new Error('no option is selected');
  expect(options.indexOf(selected)).toBe(last);
  await waitFor(() => {
    const view = scroller.getBoundingClientRect();
    const option = selected.getBoundingClientRect();
    expect(option.top).toBeGreaterThanOrEqual(view.top - 0.5);
    expect(option.bottom).toBeLessThanOrEqual(view.bottom + 0.5);
  });
});

test('a private formatted Cloud comment derives the mention hint from the visible caret', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(<UnsharedComment initialBody="**Hi** @" />);

  expect(await screen.findByText(PRIVATE_HINT)).toBeVisible();
});
