import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import {
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { setPresentedBrainAccess } from '@/cloud-web/file-access';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from '@/comments/provider';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { DOCUMENT_SCROLL_HOST_CLASS } from '../document-scrollports';
import { findRenderedNodeText } from '../find-replace/find-node-text';
import { findLiteralMatchesInDoc } from '../find-replace/literal-matcher';
import {
  __resetMentionDirectoryForTests,
  loadMentionPeople,
  MENTION_PEOPLE_REVALIDATE_MS,
} from '../mentions/mention-discovery';
import { sharedExtensions } from './shared';

interface Person {
  readonly userId: string;
  readonly displayName: string;
  readonly email?: string;
  readonly removed?: boolean;
}

const ALEX: Person = {
  userId: 'usr_7km2xp9qa4ls',
  displayName: 'Alex Rivera',
  email: 'ar@example.com',
};
const SAM: Person = { userId: 'usr_9hn4yr2tb6mw', displayName: 'Sam Roe' };
const ANA: Person = { userId: 'usr_2km2xp9qa4ls', displayName: 'Ana Núñez' };
const BO: Person = { userId: 'usr_3km2xp9qa4ls', displayName: 'Bo Nunez' };
const NOBODY: Person = { userId: 'usr_0km2xp9qa4ls', displayName: 'nobody listed' };

const mention = ({ userId }: Person) => `<@${userId}>`;

function listed(...people: readonly Person[]) {
  return {
    candidates: people
      .filter((person) => person.removed !== true)
      .map((person) => ({
        userId: person.userId,
        displayName: person.displayName,
        email: person.email ?? null,
        mentionToken: mention(person),
      })),
    people: people.map(({ userId, displayName, removed = false }) => ({
      userId,
      displayName,
      removed,
    })),
    peopleComplete: true,
  };
}

function answerPeople(answer: () => Response | Promise<Response>) {
  const asked = vi.fn(answer);
  stubApiRoutes({ '/v1/local/comments/mention-candidates': async () => asked() });
  return asked;
}

const offerPeople = (...people: readonly Person[]) =>
  answerPeople(() => Response.json(listed(...people)));

function holdPeople() {
  const answer = Promise.withResolvers<Response>();
  return {
    asked: answerPeople(() => answer.promise),
    release: (...people: readonly Person[]) => answer.resolve(Response.json(listed(...people))),
  };
}

const openEditors: Editor[] = [];

beforeEach(() => {
  setBrowserBrainId('project-a');
  setCommentsAvailable(true);
});

afterEach(() => {
  for (const editor of openEditors.splice(0)) editor.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  localStorage.clear();
});

async function openPage(markdown: string, { editable = true } = {}): Promise<Editor> {
  const ready = Promise.withResolvers<Editor>();
  function Page() {
    const editor = useEditor({
      extensions: sharedExtensions,
      immediatelyRender: true,
      editable,
      content: new MarkdownManager({ extensions: sharedExtensions }).parse(markdown),
      onCreate: ({ editor: created }) => ready.resolve(created),
    });
    return <EditorContent editor={editor} />;
  }
  const view = renderWithI18n(<Page />);
  onTestFinished(() => view.unmount());
  const editor = await ready.promise;
  openEditors.push(editor);
  return editor;
}

function chips(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-user-mention]'));
}

const names = () => chips().map((chip) => chip.textContent);

function mentioned(editor: Editor): string[] {
  const ids: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'userMention') ids.push(node.attrs.userId);
  });
  return ids;
}

const search = page.getByRole('combobox', { name: 'Search people' });
const unknown = page.getByRole('button', { name: /^Unknown user/ });

test('a to-do checkbox reads a mention by its name and a formula once', async () => {
  offerPeople(ALEX);
  await openPage(`- [ ] Ask ${mention(ALEX)} for $\\frac{1}{2}$`);
  await expect.poll(names).toEqual(['Alex Rivera']);
  await expect.element(page.getByRole('math')).toHaveLength(1);
  await expect
    .element(page.getByRole('checkbox'))
    .toHaveAccessibleName('Ask Alex Rivera for \\frac{1}{2}');
});

test('a to-do checkbox follows the description of its picture', async () => {
  const editor = await openPage('- [ ] Paint');
  const resolvedSrc =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  editor.commands.insertContentAt(editor.state.doc.content.size - 3, {
    type: 'wikiLinkEmbed',
    attrs: { target: 'gate.png', alias: ' Red gate', anchor: null, resolvedSrc },
  });
  const box = page.getByRole('checkbox');
  await expect.element(box).toHaveAccessibleName('Paint Red gate');
  await expect.element(page.getByRole('img', { name: 'Red gate' })).toHaveStyle({ opacity: '1' });
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'wikiLinkEmbed') return;
    editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'alias', ' Blue gate %%old%%'));
  });
  await expect.element(box).toHaveAccessibleName('Paint Blue gate');
});

test('a mention is loading until the brain can be asked and has answered', async () => {
  __resetCommentsAvailabilityForTests();
  const { asked, release } = holdPeople();
  await openPage(`Ask ${mention(ALEX)}`);
  const loading = page.getByTitle('Loading name…');
  await expect.element(loading).toHaveTextContent('…Loading name…');
  await expect.element(loading).toHaveAttribute('aria-busy', 'true');
  expect(asked).not.toHaveBeenCalled();

  setCommentsAvailable(true);
  await expect.poll(() => asked.mock.calls).toHaveLength(1);
  await expect.element(loading).toBeVisible();

  release(ALEX);
  await expect.poll(names).toEqual(['Alex Rivera']);
  expect(chips()[0]?.hasAttribute('aria-busy')).toBe(false);
});

test('somebody invited to one page reads "Team member" at once, and nobody is asked', async () => {
  __resetCommentsAvailabilityForTests();
  const brainPath = '/acme/minutes';
  switchBrainScope({ brainPath });
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  setPresentedBrainAccess(brainPath, {
    kind: 'file',
    principalId: 'usr_4pq8vn2wt6pd',
    workspaceId: '33333333-2222-4333-8444-555555555555',
    brainId: '11111111-2222-4333-8444-555555555555',
    documentId: '22222222-2222-4333-8444-555555555555',
    path: storedDocumentPath('minutes.md'),
    documentPath: 'minutes.md',
    docExt: '.md',
    capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
      .capabilities,
  });
  const asked = offerPeople(ALEX);

  await openPage(`Budget ${mention(ALEX)}`, { editable: false });

  expect(names()).toEqual(['Team member']);
  expect(chips()[0]?.hasAttribute('aria-busy')).toBe(false);
  expect(asked).not.toHaveBeenCalled();
});

const LEFT = { ...SAM, removed: true };
const { candidates } = listed(ALEX);

test.each<{
  brain: string;
  answer: () => Response;
  shows: readonly string[];
  offersChange?: boolean;
  editable?: boolean;
}>([
  {
    brain: 'lists everyone',
    answer: () => Response.json(listed(ALEX, LEFT)),
    shows: ['Alex Rivera', 'Sam Roe Deactivated', 'Unknown user'],
    offersChange: true,
  },
  {
    brain: 'lists everyone, on a page that cannot be edited',
    answer: () => Response.json(listed(ALEX, LEFT)),
    shows: ['Alex Rivera', 'Sam Roe Deactivated', 'Unknown user'],
    editable: false,
  },
  {
    brain: 'cuts its list short',
    answer: () => Response.json({ ...listed(ALEX, LEFT), peopleComplete: false }),
    shows: ['Alex Rivera', 'Sam Roe Deactivated', 'Unknown user'],
  },
  {
    brain: 'is from before it named people who left',
    answer: () => Response.json({ candidates }),
    shows: ['Alex Rivera', 'Unknown user', 'Unknown user'],
  },
  {
    brain: 'cannot read its list',
    answer: () => Response.json({}, { status: 500 }),
    shows: ['Unknown user', 'Unknown user', 'Unknown user'],
  },
])(
  'a brain that $brain shows $shows, and a change of the last is offered only if nobody can have been missed',
  async ({ answer, shows, offersChange = false, editable }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    answerPeople(answer);
    const people = [ALEX, SAM, NOBODY];
    const editor = await openPage(people.map(mention).join(' and '), { editable });

    await expect.poll(names).toEqual(shows);
    await expect.poll(() => unknown.elements()).toHaveLength(offersChange ? 1 : 0);
    const last = chips().at(-1) ?? expect.unreachable('three people are mentioned');
    expect(last.title).toBe(offersChange ? 'Choose who this mention is for' : '');
    await userEvent.click(last);
    if (offersChange) await expect.element(search).toBeVisible();
    else await expect.element(search).not.toBeInTheDocument();
    expect(mentioned(editor)).toEqual(people.map(({ userId }) => userId));
  },
);

test('code keeps mention tokens even when a name is missing', async () => {
  offerPeople(ALEX);
  const line = `Ask ${mention(ALEX)} or ${mention(NOBODY)} about #work`;
  const editor = await openPage(line);
  await expect.element(unknown).toBeVisible();
  editor.commands.toggleCodeBlock();
  expect(editor.state.doc.child(0).textContent).toBe(line);
});

test('a brain that keeps no people is not asked, and offers no change', async () => {
  setCommentsAvailable(false);
  const asked = offerPeople(ALEX);
  await openPage(`Ask ${mention(ALEX)}`);
  await expect.poll(names).toEqual(['Unknown user']);
  await expect.element(unknown).not.toBeInTheDocument();
  expect(asked).not.toHaveBeenCalled();
});

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';

test('after a reload the kept names show at once, and then follow the list', async () => {
  setBrowserBrainId(null);
  setBrowserBrainId(LOCAL_BRAIN);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'ada'));
  const savedAt = Date.now() - 10 * 60_000;
  localStorage.setItem(
    `ok@local/${LOCAL_BRAIN}:cache-v1:mention-people:4`,
    JSON.stringify({
      savedAt,
      expiresAt: savedAt + 7 * 24 * 60 * 60_000,
      value: listed(ALEX, SAM),
    }),
  );
  const { asked, release } = holdPeople();
  const editor = await openPage(`${mention(ALEX)} and ${mention(SAM)}`);
  expect(names()).toEqual(['Alex Rivera', 'Sam Roe']);

  await expect.poll(() => asked.mock.calls).toHaveLength(1);
  release({ ...ALEX, displayName: 'Alexandra Rivera' });

  await expect.poll(names).toEqual(['Alexandra Rivera', 'Unknown user']);
  expect(asked).toHaveBeenCalledOnce();
  expect(mentioned(editor)).toEqual([ALEX.userId, SAM.userId]);
});

test('coming back to the window reads the list again once it is old, nothing shows as loading meanwhile, and Find goes by the name that shows', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const asked = offerPeople(ALEX);
  const editor = await openPage(`${mention(ALEX)} and ${mention(NOBODY)}`);
  await expect.poll(names).toEqual(['Alex Rivera', 'Unknown user']);
  const found = (query: string) =>
    findLiteralMatchesInDoc(
      editor.state.doc,
      query,
      { caseSensitive: false, wholeWord: false },
      findRenderedNodeText,
    ).map(({ target, text }) => ({ target, text }));
  expect(found('andra')).toEqual([]);
  const comeBackAfter = async (elapsed: number) => {
    clock.mockReturnValue(now + elapsed);
    window.dispatchEvent(new Event('focus'));
    await new Promise((resolve) => setTimeout(resolve));
  };
  await comeBackAfter(5_000);
  await comeBackAfter(MENTION_PEOPLE_REVALIDATE_MS - 1_000);
  expect(asked).toHaveBeenCalledOnce();

  const later = holdPeople();
  await comeBackAfter(MENTION_PEOPLE_REVALIDATE_MS);
  await expect.poll(() => later.asked.mock.calls).toHaveLength(1);
  expect(names()).toEqual(['Alex Rivera', 'Unknown user']);
  later.release({ ...ALEX, displayName: 'Alexandra Rivera' });
  await expect.poll(names).toEqual(['Alexandra Rivera', 'Unknown user']);
  expect(found('andra')).toEqual([{ target: 'atom', text: 'andra' }]);
  expect(found(ALEX.userId)).toEqual([]);
});

test('a name that arrives after a change of brain is not shown', async () => {
  const { asked, release } = holdPeople();
  await openPage(`Ask ${mention(ALEX)}`);
  await expect.poll(() => asked.mock.calls).toHaveLength(1);

  setBrowserBrainId('project-b');
  offerPeople();
  release(ALEX);

  await new Promise((resolve) => setTimeout(resolve));
  expect(names()).not.toContain('Alex Rivera');
});

test('an Unknown user mention can be changed once something else reads the whole people list', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  answerPeople(() => Response.json({}, { status: 500 }));
  await openPage(`Ask ${mention(NOBODY)}`);
  const chip = page.getByText('Unknown user');
  await expect.element(chip).toHaveAttribute('data-correctable', 'false');

  offerPeople(ALEX);
  await loadMentionPeople();

  await expect.element(chip).toHaveAttribute('data-correctable', 'true');
});

describe('changing who a mention is for', () => {
  test('typing a name or an address finds the person, a name nobody has stays in the field, and Enter chooses the one spelled as typed', async () => {
    offerPeople(ALEX, ANA, BO, SAM);
    const editor = await openPage(`Ask ${mention(NOBODY)}`);
    await unknown.click();
    await expect.element(search).toHaveFocus();
    const status = page.getByRole('dialog').getByRole('status', { includeHidden: true });
    await expect.element(status).toBeEmptyDOMElement();
    const announcer = status.element();

    await userEvent.keyboard('zoe');
    await expect.element(status).toHaveTextContent('No matches');
    expect(status.element()).toBe(announcer);
    await userEvent.keyboard('{Enter}');
    await expect.element(search).toHaveFocus();
    await expect.element(search).toHaveValue('zoe');

    await userEvent.fill(search, 'ar@');
    await expect.element(page.getByRole('option', { name: 'Sam Roe' })).not.toBeInTheDocument();
    await expect.element(page.getByRole('option', { name: /^Alex Rivera/ })).toBeVisible();

    await userEvent.fill(search, 'nunez');
    await expect.element(page.getByRole('option', { name: 'Ana Núñez' })).toBeVisible();
    await expect
      .element(page.getByRole('option', { name: 'Bo Nunez' }))
      .toHaveAttribute('data-highlighted');
    await userEvent.keyboard('{Enter}');

    await expect.poll(names).toEqual(['Bo Nunez']);
    expect(mentioned(editor)).toEqual([BO.userId]);
    await expect.element(search).not.toBeInTheDocument();
  });

  test('Enter and Space open the picker for a selected mention and change nothing in the list it is in, Escape closes it, and a click chooses', async () => {
    offerPeople(ALEX);
    const editor = await openPage(`- Ask ${mention(NOBODY)} today\n`);
    await expect.element(unknown).toBeVisible();
    const before = editor.getJSON();
    const position = editor.view.posAtDOM(unknown.element(), 0);
    editor.commands.focus();
    await expect.element(editor.view.dom).toHaveFocus();
    for (const key of ['{Enter}', ' ']) {
      editor.commands.setNodeSelection(position);
      await userEvent.keyboard(key);
      await expect.element(search).toHaveFocus();
      expect(editor.getJSON()).toEqual(before);
      await userEvent.keyboard('{Escape}');
      await expect.element(search).not.toBeInTheDocument();
      expect(editor.getJSON()).toEqual(before);
      await expect.element(editor.view.dom).toHaveFocus();
    }

    await unknown.click();
    await page.getByRole('option', { name: /^Alex Rivera/ }).click();
    await expect.poll(() => mentioned(editor)).toEqual([ALEX.userId]);
  });

  test('the picker counts as open above the page, gives the text the focus back on Shift+Tab or a press on it, and closes when the brain changes', async () => {
    offerPeople(ALEX);
    const editor = await openPage(`Ask ${mention(NOBODY)}`);
    for (const leave of [
      () => userEvent.keyboard('{Shift>}{Tab}{/Shift}'),
      () => page.getByText('Ask', { exact: false }).click({ position: { x: 4, y: 4 } }),
    ]) {
      await unknown.click();
      await expect.element(search).toHaveFocus();
      expect(isOverlayLayerOpen()).toBe(true);
      await leave();
      await expect.element(search).not.toBeInTheDocument();
      await expect.element(editor.view.dom).toHaveFocus();
      expect(isOverlayLayerOpen()).toBe(false);
    }

    await unknown.click();
    await expect.element(search).toBeVisible();
    switchBrainScope(getBrainScope());
    await expect.element(search).not.toBeInTheDocument();
    expect(mentioned(editor)).toEqual([NOBODY.userId]);
  });
});

describe('a mention in a line of text, under the styles of the app', () => {
  let appStylesheet = '';

  beforeAll(async () => {
    appStylesheet = await commands.buildAppStylesheet();
  });

  function applyAppStylesheet() {
    expect(appStylesheet, 'the app stylesheet was built').not.toBe('');
    const stylesheet = document.createElement('style');
    stylesheet.textContent = appStylesheet;
    document.head.append(stylesheet);
    onTestFinished(() => stylesheet.remove());
  }

  function boxOf(letter: string): DOMRect {
    const texts = document.createTreeWalker(
      document.querySelector('.ProseMirror') ?? document,
      NodeFilter.SHOW_TEXT,
    );
    for (let text = texts.nextNode(); text; text = texts.nextNode()) {
      const at = text.textContent?.indexOf(letter) ?? -1;
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + 1);
      return range.getBoundingClientRect();
    }
    return expect.unreachable(`${letter} is not on the page`);
  }

  test.each([
    {
      what: 'an Arabic name stays before the dash after it',
      displayName: 'سارة',
      around: ['Assigned to', '- مراجعة'],
      direction: 'ltr',
      first: 'س',
      next: '-',
    },
    {
      what: 'the period of a name stays after it in an Arabic app',
      displayName: 'Alex Jr.',
      around: ['Assigned to', 'today'],
      direction: 'rtl',
      first: 'J',
      next: '.',
    },
  ])('$what', async ({ displayName, around: [before, after], direction, first, next }) => {
    applyAppStylesheet();
    const root = document.documentElement;
    const previous = root.dir;
    root.dir = direction;
    onTestFinished(() => {
      root.dir = previous;
    });
    offerPeople({ ...ALEX, displayName });
    await openPage(`${before} ${mention(ALEX)} ${after}`);
    await expect.poll(names).toEqual([displayName]);

    const letter = boxOf(first);
    const mark = boxOf(next);
    expect(letter.top).toBeLessThan(mark.bottom);
    expect(letter.bottom).toBeGreaterThan(mark.top);
    expect(letter.right).toBeLessThanOrEqual(mark.left);
  });

  test('the picker for a wrapped Unknown user mention opens at the line that was clicked', async () => {
    applyAppStylesheet();

    offerPeople(ALEX);
    const instance = await openPage(`Ask the reviewer about ${mention(NOBODY)}`);
    const chip = page.getByRole('button', { name: /^Unknown user/ });
    await expect.element(chip).toBeVisible();
    await document.fonts.ready;
    const chipElement = chip.element();
    const name = chipElement.firstChild;
    assert(name instanceof Text, 'the mention name is rendered as text');
    const firstWord = document.createRange();
    firstWord.setStart(name, 0);
    firstWord.setEnd(name, 'Unknown'.length);
    const paragraph = chipElement.parentElement;
    assert(paragraph, 'the mention sits in a paragraph');
    const frame = instance.view.dom.parentElement;
    assert(frame, 'the editor is mounted in a frame');
    frame.style.width = 'max-content';
    const lineEnd = paragraph.getBoundingClientRect().right;
    const breakAt =
      (firstWord.getBoundingClientRect().right + chipElement.getBoundingClientRect().right) / 2;
    frame.style.width = `${frame.getBoundingClientRect().width - (lineEnd - breakAt)}px`;

    const fragments = Array.from(chipElement.getClientRects());
    expect(fragments, 'the mention wraps onto two lines').toHaveLength(2);
    const [first, second] = fragments;
    expect(first.left, 'the two lines do not overlap horizontally').toBeGreaterThan(second.right);
    const box = chipElement.getBoundingClientRect();
    const x = first.left + first.width / 2;
    const y = first.top + first.height / 2;
    expect(document.elementFromPoint(x, y)?.closest('[data-user-mention]')).toBe(chipElement);
    await userEvent.click(chip, { position: { x: x - box.left, y: y - box.top } });

    await expect.element(page.getByRole('combobox', { name: 'Search people' })).toBeVisible();
    const placed = () => page.getByRole('dialog').element().getBoundingClientRect();
    await expect
      .poll(() => placed().top, { message: 'the picker opens below the clicked line' })
      .toBeGreaterThanOrEqual(first.bottom);
    expect(placed().top, 'the picker does not drop below the next line').toBeLessThan(
      second.bottom,
    );

    const search = page.getByRole('combobox', { name: 'Search people' });
    await expect.element(search).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(search).not.toBeInTheDocument();
    const [, next] = Array.from(chipElement.getClientRects());
    assert(next, 'the mention still wraps onto two lines');
    const nextBox = chipElement.getBoundingClientRect();
    const nextX = next.left + next.width / 2;
    const nextY = next.top + next.height / 2;
    expect(document.elementFromPoint(nextX, nextY)?.closest('[data-user-mention]')).toBe(
      chipElement,
    );
    await userEvent.click(chip, { position: { x: nextX - nextBox.left, y: nextY - nextBox.top } });
    await expect.element(search).toBeVisible();
    await expect
      .poll(() => placed().top >= next.bottom || placed().bottom <= next.top, {
        message: 'the picker opens at the second line',
      })
      .toBe(true);
  });

  test.each([
    { pane: 'low on a page that scrolls', width: 480, before: 5 },
    { pane: 'in a pane narrower than it', width: 240, before: 0 },
  ])(
    'the picker $pane stays inside the pane, also once its mention scrolls away',
    async ({ width, before }) => {
      applyAppStylesheet();

      offerPeople(ALEX);
      const line = (text: string) => (count: number) => Array.from({ length: count }, () => text);
      const editor = await openPage(
        [...line('Before')(before), mention(NOBODY), ...line('After')(30)].join('\n\n'),
      );
      const pane = editor.view.dom.parentElement;
      assert(pane, 'the editor is mounted in a pane');
      pane.className = DOCUMENT_SCROLL_HOST_CLASS;
      pane.style.cssText = `position: fixed; inset: 80px auto auto 40px; width: ${width}px; height: 260px; overflow: auto`;
      await unknown.click();
      await expect.element(page.getByRole('option', { name: /^Alex Rivera/ })).toBeVisible();

      const picker = () => page.getByRole('dialog').element().getBoundingClientRect();
      const isInside = () => {
        const { top, right, bottom, left } = pane.getBoundingClientRect();
        const box = picker();
        return box.top >= top && box.right <= right && box.bottom <= bottom && box.left >= left;
      };
      await expect.poll(isInside).toBe(true);
      const openedAt = picker().top;
      pane.scrollTop = pane.scrollHeight;
      await expect.poll(() => picker().top).not.toBe(openedAt);
      await expect.poll(isInside).toBe(true);
    },
  );
});
