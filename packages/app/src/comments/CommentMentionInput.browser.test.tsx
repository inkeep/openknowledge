import { cleanup, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { Input } from '@/components/ui/input';
import {
  dispatchClipboardEvent,
  mountClipboardEditor,
} from '@/editor/clipboard/clipboard-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME } from '@/editor/clipboard/comment-scrub';
import { textPosition } from '@/editor/editor-rig.test-helper';
import {
  __resetMentionDirectoryForTests,
  loadMentionNamingList,
} from '@/editor/mentions/mention-discovery';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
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
        <Button type="button" onClick={() => onSelect('🎉')}>
          Party popper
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

test('the emoji picker opens above the floating comment card with its search focused, and Escape or a chosen emoji, which goes into the comment, returns focus there', async () => {
  renderWithI18n(<FloatingCard />);
  await userEvent.click(screen.getByRole('button', { name: 'Emoji' }));
  const picker = await screen.findByRole('dialog', { name: 'Emoji picker' });

  const box = picker.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  expect(hit !== null && picker.contains(hit), 'the picker is above the card').toBe(true);
  const search = screen.getByPlaceholderText('Search emoji');
  await waitFor(() => expect(document.activeElement).toBe(search));

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).toBeNull());
  const comment = screen.getByRole('textbox', { name: 'Comment' });
  await waitFor(() => expect(comment.contains(document.activeElement)).toBe(true));

  await userEvent.click(screen.getByRole('button', { name: 'Emoji' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Party popper' }));

  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Emoji picker' })).toBeNull());
  expect(comment.textContent).toContain('🎉');
  await waitFor(() => expect(comment.contains(document.activeElement)).toBe(true));
});

test('the emoji picker leaves typing in the field clicked while it closes', async () => {
  renderWithI18n(
    <>
      <FloatingCard />
      <Input aria-label="Find" className="fixed top-0 right-0 z-70 w-32" />
    </>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Emoji' }));
  const picker = await screen.findByRole('dialog', { name: 'Emoji picker' });
  await waitFor(() => expect(screen.getByPlaceholderText('Search emoji')).toHaveFocus());
  const exit = picker.animate({ opacity: [1, 0] }, 1000);
  exit.pause();
  onTestFinished(() => exit.cancel());
  await userEvent.keyboard('{Escape}');
  const find = screen.getByRole('textbox', { name: 'Find' });
  await userEvent.click(find);
  expect(find).toHaveFocus();
  expect(picker).toBeInTheDocument();
  exit.finish();
  await waitFor(() => expect(picker).not.toBeInTheDocument());
  await userEvent.keyboard('jade');
  expect(find).toHaveValue('jade');
});

test('formats Markdown, line breaks, links and code blocks in the comment composer', async () => {
  renderWithI18n(
    <CommentMentionInput
      value={
        'First line<br />**Review** *soon* ~~never~~ https://example.com\n\n- ✅ Ready\n\n> Quoted\n\n```ts\nconst timeoutMs = 5000;\n```'
      }
      mentions={[]}
      onChange={() => {}}
      onSubmit={() => {}}
      ariaLabel="Markdown comment"
      placeholder="Comment"
    />,
  );
  const field = await screen.findByRole('textbox', { name: 'Markdown comment' });
  expect(field.querySelector('strong')?.textContent).toBe('Review');
  expect(field.querySelector('em')?.textContent).toBe('soon');
  expect(field.querySelector('s')?.textContent).toBe('never');
  expect(field.querySelector('p > br:not(.ProseMirror-trailingBreak)')).not.toBeNull();
  expect(field.querySelector('blockquote')?.textContent).toBe('Quoted');
  expect(field.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
  expect(field.querySelector('li')?.textContent).toBe('✅ Ready');
  expect(field.querySelector('pre > code')?.textContent).toBe('const timeoutMs = 5000;');
});

function UnsharedComment({
  initialBody = '',
  audience = 'private',
  focusAt = 'end',
  onBody,
}: {
  initialBody?: string;
  onBody?: (body: string) => void;
  audience?: string;
  focusAt?: 'start' | 'end';
}) {
  const [body, setBody] = useState(initialBody);
  return (
    <CommentMentionInput
      value={body}
      mentions={[]}
      onChange={(next) => {
        setBody(next.body);
        onBody?.(next.body);
      }}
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

test('a long comment opens at its end, and shows its caret again when the emoji picker is closed', async () => {
  const inputRef: { current: CommentMentionInputHandle | null } = { current: null };
  renderWithI18n(
    <>
      <CommentMentionInput
        inputRef={inputRef}
        value={'One more line.\n\n'.repeat(30)}
        mentions={[]}
        onChange={() => {}}
        onSubmit={() => {}}
        focusOnMount="end"
        ariaLabel="Long comment"
        placeholder="Comment"
      />
      <CommentEmojiButton inputRef={inputRef} />
    </>,
  );
  const field = await screen.findByRole('textbox', { name: 'Long comment' });
  await waitFor(() => expect(document.activeElement).toBe(field));
  await waitFor(() => expect(field.scrollTop).toBeGreaterThan(0));

  await userEvent.click(screen.getByRole('button', { name: 'Emoji' }));
  const search = await screen.findByPlaceholderText('Search emoji');
  await waitFor(() => expect(document.activeElement).toBe(search));
  field.scrollTop = 0;
  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(document.activeElement).toBe(field));
  await waitFor(() => expect(field.scrollTop).toBeGreaterThan(0));
});

function pasteText(text: string): void {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
  document.activeElement?.dispatchEvent(paste);
}

test.each([
  ['literal punctuation', 'Open \\_\\_init\\_\\_.py', 'Open __init__.py'],
  ['the indent of a literal line', 'Open\n&#x9;\\_\\_init\\_\\_.py', 'Open\n\t__init__.py'],
  ['a written-out space', 'Open&#32;\\_\\_init\\_\\_.py', 'Open __init__.py'],
  ['a written-out letter', '&#x41; \\_\\_init\\_\\_.py', '&#x41; __init__.py'],
  ['nothing of a note copied on its own', '%%hidden%%', ''],
  ['the words around a hidden note', 'Ask %%hidden%%today.', 'Ask today.'],
  [
    'only the words between two dividers',
    '---\n\nAsk %%hidden%%today.\n\n---',
    '---\n\nAsk today.\n\n---\n',
  ],
  ['every visible word beside a hidden note', 'a %%**one**%% y %%two%% z', 'a %%one%% y  z'],
])('a comment keeps %s copied from a page', async (_what, source, expected) => {
  const editor = await mountClipboardEditor(source);
  editor.view.focus();
  editor.commands.selectAll();
  const clipboardData = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboardData);
  renderWithI18n(<UnsharedComment />);
  const field = page.getByRole('textbox', { name: 'Unshared comment' });
  await expect.element(field).toHaveFocus();
  field.element().dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }));

  expect(field.element().textContent).toBe(expected);
});

test.each<[string, string, () => unknown, string]>([
  [
    'typed behind a link stay out of it',
    'See the [plan](https://example.com)',
    () => userEvent.keyboard(' now'),
    'See the [plan](https://example.com) now',
  ],
  [
    'typed over the words of a link keep it',
    'See the [plan](https://example.com)',
    () => userEvent.keyboard(`{Shift>}${'{ArrowLeft}'.repeat(4)}{/Shift}new list`),
    'See the [new list](https://example.com)',
  ],
  [
    'typed after Redo of a Backspace stay out of the link',
    'See the [plan](https://example.com)',
    () =>
      userEvent.keyboard(
        '{Backspace}{ControlOrMeta>}z{/ControlOrMeta}{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}s',
      ),
    'See the [pla](https://example.com)s',
  ],
  [
    'typed after Undo of a Delete in front of a link stay out of it',
    'See the [plan](https://example.com)',
    () =>
      userEvent.keyboard(`${'{ArrowLeft}'.repeat(4)}{Delete}{ControlOrMeta>}z{/ControlOrMeta}my `),
    'See the my [plan](https://example.com)',
  ],
  [
    'typed after an address was pasted over others stay out of the link',
    'See the plan',
    async () => {
      await userEvent.keyboard(`{Shift>}${'{ArrowLeft}'.repeat(4)}{/Shift}`);
      pasteText('https://example.com');
      await userEvent.keyboard(' now');
    },
    'See the [plan](https://example.com) now',
  ],
  [
    'typed without a space after a pasted address stay outside it',
    '',
    async () => {
      pasteText('https://maps.example');
      await userEvent.keyboard('地図');
    },
    '<https://maps.example>地図',
  ],
  [
    'typed behind an address that became a link by itself join it',
    '',
    () => userEvent.keyboard('https://example.com {ArrowLeft}/docs'),
    'https://example.com/docs',
  ],
  [
    'typed over the middle of such an address change where it leads',
    '',
    async () => {
      await userEvent.keyboard('https://example.com ');
      await userEvent.keyboard(`{ArrowLeft}{Shift>}${'{ArrowLeft}'.repeat(3)}{/Shift}org`);
    },
    'https://example.org',
  ],
  [
    'typed over the whole of such an address change where it leads',
    '',
    async () => {
      await userEvent.keyboard('https://example.com ');
      await userEvent.keyboard('{ArrowLeft}{Shift>}{Home}{/Shift}https://other.org');
    },
    '<https://other.org>',
  ],
  [
    'typed into such an address in a second go change where it leads',
    '',
    async () => {
      await userEvent.keyboard('https://example.com/docs ');
      await userEvent.keyboard('{ArrowLeft}'.repeat('/docs '.length));
      const host = '{ArrowLeft}'.repeat('example.com'.length);
      await userEvent.keyboard(`{Shift>}${host}{/Shift}{Backspace}`);
      await userEvent.keyboard('{ArrowLeft}{ArrowRight}other.org');
    },
    '<https://other.org/docs>',
  ],
  [
    'typed for the first letter of a mail address in a posted comment change whom it reaches',
    '[teal@example.org](mailto:teal@example.org)',
    () => userEvent.keyboard('{Home}{Delete}r'),
    'real@example.org',
  ],
  [
    'typed as a label in place of the first letter of a mail address leave its recipient alone',
    '[xteal@example.org](mailto:xteal@example.org)',
    () => userEvent.keyboard('{Home}{Delete}Email: '),
    'Email: teal@example.org',
  ],
  [
    'split by a space in such an address lead to the whole again without it',
    '',
    async () => {
      await userEvent.keyboard('https://example.com/docs ');
      await userEvent.keyboard('{ArrowLeft}'.repeat('docs '.length));
      await userEvent.keyboard(' {Backspace}');
    },
    '[https://example.com/docs](https://example.com/docs)',
  ],
  [
    'behind an address and a space stay out of it when the space goes',
    'https://docs.org/ help',
    () => userEvent.keyboard(`${'{ArrowLeft}'.repeat('help'.length)}{Backspace}`),
    '<https://docs.org/>help',
  ],
  [
    'typed over such an address stay a link',
    '',
    async () => {
      await userEvent.keyboard('https://example.com ');
      await userEvent.keyboard('{ArrowLeft}{Shift>}{Home}{/Shift}our site');
    },
    '[our site](https://example.com)',
  ],
  [
    'typed between backticks stay one piece of code with an address in them',
    '',
    () => userEvent.keyboard('`curl https://example.com/map -o map.pdf`'),
    '`curl https://example.com/map -o map.pdf`',
  ],
])('words %s', async (_what, initialBody, enter, sent) => {
  const onBody = vi.fn<(body: string) => void>();
  renderWithI18n(<UnsharedComment initialBody={initialBody} onBody={onBody} />);
  const field = await screen.findByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(document.activeElement).toBe(field));

  await enter();

  expect(onBody).toHaveBeenLastCalledWith(sent);
});

test.each([
  ['inline code', '`install`', 'planinstall'],
  ['plain text', 'install', 'plan'],
])('%s pasted behind a link in inline code stays what it is', async (_what, pasted, inCode) => {
  renderWithI18n(<UnsharedComment initialBody="[`plan`](https://example.com)" />);
  const field = await screen.findByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(document.activeElement).toBe(field));

  pasteText(pasted);

  expect(field.textContent).toBe('planinstall');
  const code = [...field.querySelectorAll('code')].map(({ textContent }) => textContent);
  expect(code.join('')).toBe(inCode);
});

test.each([
  ['git status', 'the same browser'],
  ['git status', 'another browser'],
  ['cp *.ts src/*.js', 'another browser'],
])(
  'the command %s with the blank before it, copied in a page of %s, stays code in a comment',
  async (command, browser) => {
    const editor = await mountClipboardEditor(`Run \`${command}\` first.`);
    editor.view.focus();
    const from = textPosition(editor, command);
    editor.commands.setTextSelection({ from: from - 1, to: from + command.length });
    const clipboardData = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboardData);
    if (browser === 'another browser') clipboardData.clearData(OK_INTERNAL_CLIPBOARD_MIME);
    const onBody = vi.fn();
    renderWithI18n(<UnsharedComment onBody={onBody} />);
    const field = await screen.findByRole('textbox', { name: 'Unshared comment' });
    await waitFor(() => expect(document.activeElement).toBe(field));
    await userEvent.keyboard('Run');

    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }));

    expect(onBody).toHaveBeenLastCalledWith(`Run \`${command}\``);
    expect(field.querySelector('code')?.textContent).toBe(command);
  },
);

test('with Caps Lock on and nothing to redo, Redo keeps what was typed', async () => {
  renderWithI18n(<UnsharedComment />);
  const field = await screen.findByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(document.activeElement).toBe(field));
  await userEvent.keyboard('Trim the hedge');

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');

  expect(field.textContent).toBe('Trim the hedge');
});

test.each([
  ['{ArrowRight}', '- [ ] Buy pears\n- [ ] Call Ann!'],
  ['{ArrowLeft}', '- [ ] !Buy pears\n- [ ] Call Ann'],
])('after Select all, %s goes back into a comment made of to-dos', async (key, body) => {
  const onBody = vi.fn();
  renderWithI18n(
    <UnsharedComment initialBody={'- [ ] Buy pears\n- [ ] Call Ann'} onBody={onBody} />,
  );
  const field = await screen.findByRole('textbox', { name: 'Unshared comment' });
  await waitFor(() => expect(document.activeElement).toBe(field));

  await userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${key}!`);

  expect(onBody).toHaveBeenLastCalledWith(body);
});

const LOAD_FAILED = "Couldn't load every mention. Type @ again to retry.";
const PRIVATE_HINT = /People can only be mentioned in comments visible to Everyone\./;

test('shared comments keep known mentions while workspace access loads and after it fails, and take in everyone once it is known', async () => {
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
  const pasteMention = (userId: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', `<@${userId}>`);
    field.element().dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }));
  };
  pasteMention(editor.userId);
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
  await userEvent.keyboard('{Enter}, ');
  pasteMention(viewer.userId);
  expect(
    onChange,
    'a pasted mention of someone who can only view the brain',
  ).toHaveBeenLastCalledWith({
    body: 'Ivy and Olu Vera, Vera',
    mentions: [
      { userId: editor.userId, start: 0, end: 3 },
      { userId: owner.userId, start: 8, end: 11 },
      { userId: viewer.userId, start: 12, end: 16 },
      { userId: viewer.userId, start: 18, end: 22 },
    ],
  });
});

test('typing @ after formatted text in a private Cloud comment offers files and explains the people restriction', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(<UnsharedComment initialBody="**Hi**" />);
  const field = screen.getByRole('textbox', { name: 'Unshared comment' });
  await userEvent.type(field, ' @');

  expect(await screen.findByText(PRIVATE_HINT)).toBeVisible();
  expect(await screen.findByRole('option', { name: /^Plan.*notes\/plan\.md/ })).toBeTruthy();
  expect(screen.getAllByRole('option')).toHaveLength(1);
});

test('pressing the mention list outside its options keeps the mention being typed in the middle of a comment, and pressing another control closes the list', async () => {
  const cloudPage = markPageAsCloudWeb();
  onTestFinished(() => cloudPage.remove());
  renderWithI18n(
    <div className="w-[36rem]">
      <button type="button">Reply</button>
      <UnsharedComment initialBody="end" focusAt="start" />
    </div>,
  );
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

  await userEvent.click(screen.getByRole('button', { name: 'Reply' }));

  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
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

test('the mention list opens just under the @ being typed, not under the whole field, and stays there when the field scrolls', async () => {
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
  await userEvent.keyboard('{ArrowUp}{End} @');
  const list = (await screen.findByRole('listbox')).closest<HTMLElement>(
    '[data-suggestion-popup="comment-mention"]',
  );
  if (list === null) throw new Error('the mention list has no popup');
  const atBox = () => typedMention(field).getBoundingClientRect();
  const gap = () => list.getBoundingClientRect().top - atBox().bottom;
  expect(gap()).toBeGreaterThanOrEqual(0);
  expect(gap()).toBeLessThan(12);
  expect(list.getBoundingClientRect().top).toBeLessThan(field.getBoundingClientRect().bottom);
  expect(Math.abs(list.getBoundingClientRect().left - atBox().left)).toBeLessThan(2);

  expect(field.scrollTop).toBeGreaterThan(0);
  const before = atBox().bottom;
  field.scrollTop -= 30;
  await waitFor(() => expect(atBox().bottom - before).toBeGreaterThan(20));

  await waitFor(() => {
    expect(gap()).toBeGreaterThanOrEqual(0);
    expect(gap()).toBeLessThan(12);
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
