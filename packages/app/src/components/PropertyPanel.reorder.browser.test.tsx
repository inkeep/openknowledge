import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { recordStatusMessages } from '../../tests/foundation/status-messages.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  announced,
  button,
  dragProperty,
  grip,
  liftWithKeyboard,
  moveLiftedOver,
  newName,
  openProperties,
  shownProperties,
  startPropertyInside,
} from './property-panel.test-helper';
import { SkillProperties } from './SkillProperties';

withAppStylesheet();

const PAGE = '---\ntitle: Initial\nstatus: draft\ncluster: research\n---\n\n# Body\n';
const REFUSAL = 'This move would change the value of a property';

const moveMenu = (key: string) => page.getByRole('menu', { name: `Move ${key}`, exact: true });
const moveUp = page.getByRole('menuitem', { name: 'Move up', exact: true });
const moveDown = page.getByRole('menuitem', { name: 'Move down', exact: true });

describe('putting properties in another order', () => {
  test('renaming a property keeps the keyboard when the move menu finishes closing', async () => {
    openProperties(PAGE);
    await grip('cluster').click();
    const menu = moveMenu('cluster');
    await expect.element(menu).toBeVisible();
    const exit = menu.element().animate({ opacity: [1, 0] }, 1000);
    exit.pause();
    onTestFinished(() => exit.cancel());
    await userEvent.keyboard('{Escape}');
    await expect.element(menu).toHaveAttribute('data-closed');
    await button(page, 'title').click();
    const rename = page.getByRole('textbox', { name: 'Rename title' });
    await expect.element(rename).toHaveFocus();
    expect(menu.element()).toBeInTheDocument();
    exit.finish();
    await expect.element(menu).not.toBeInTheDocument();
    expect(rename.element()).toHaveFocus();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}subject');
    await expect.element(rename).toHaveValue('subject');
  });

  test('a renamed property keeps its place', async () => {
    const { source } = openProperties(PAGE);
    expect(shownProperties()).toEqual(['title', 'status', 'cluster']);

    await page.getByRole('button', { name: 'title', exact: true }).click();
    await page.getByRole('textbox', { name: 'Rename title', exact: true }).fill('titles');
    await userEvent.keyboard('{Enter}');

    await expect.poll(shownProperties).toEqual(['titles', 'status', 'cluster']);
    expect(source()).toBe(PAGE.replace('title:', 'titles:'));
  });

  test('a property dragged with the mouse takes the place it is dropped on', async () => {
    const { source } = openProperties(PAGE);

    await dragProperty('title', 'status');

    await expect.poll(shownProperties).toEqual(['status', 'title', 'cluster']);
    expect(source()).toBe('---\nstatus: draft\ntitle: Initial\ncluster: research\n---\n\n# Body\n');
  });

  test('Space, an arrow key and Space move a property inside another, and its grip keeps the focus', async () => {
    const { source } = openProperties(
      '---\nmetadata:\n  version: 1.0.0\n  author: Alex\n  license: MIT\n---\n\n# Body\n',
    );
    expect(shownProperties()).toEqual(['metadata', 'version', 'author', 'license']);

    await expect.element(grip('license')).toHaveAccessibleDescription(/Space.*arrow keys.*Escape/);
    await liftWithKeyboard(grip('license'));
    await moveLiftedOver('ArrowUp', 'author');
    await userEvent.keyboard('[Space]');

    await expect.poll(shownProperties).toEqual(['metadata', 'version', 'license', 'author']);
    await expect.element(grip('license')).toHaveFocus();
    await expect
      .element(page.getByRole('status').filter({ hasText: 'Moved license to position 2 of 3' }))
      .toBeInTheDocument();
    expect(source()).toBe(
      '---\nmetadata:\n  version: 1.0.0\n  license: MIT\n  author: Alex\n---\n\n# Body\n',
    );
  });

  test('a grip takes a click, an arrow key and Space: a menu to move up or down, or a lift, and it keeps the focus', async () => {
    const { source } = openProperties(PAGE);
    const statusFirst = '---\nstatus: draft\ntitle: Initial\ncluster: research\n---\n\n# Body\n';

    await grip('title').click();
    await expect.element(moveMenu('title')).toBeVisible();
    await expect.element(moveUp).toHaveAttribute('aria-disabled', 'true');
    await moveDown.click();
    await expect.poll(shownProperties).toEqual(['status', 'title', 'cluster']);
    await expect.element(moveMenu('title')).not.toBeInTheDocument();
    await expect.element(grip('title')).toHaveFocus();
    expect(source()).toBe(statusFirst);

    await userEvent.keyboard('{ArrowDown}');
    await expect.element(moveUp).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.poll(shownProperties).toEqual(['title', 'status', 'cluster']);
    await expect.element(moveMenu('title')).not.toBeInTheDocument();
    await expect.element(grip('title')).toHaveFocus();
    expect(source()).toBe(PAGE);

    await liftWithKeyboard(grip('title'));
    await moveLiftedOver('ArrowDown', 'status');
    expect(page.getByRole('menu').query()).toBeNull();
    await userEvent.keyboard('[Space]');
    await expect.poll(shownProperties).toEqual(['status', 'title', 'cluster']);
    await expect.element(grip('title')).toHaveFocus();
    expect(page.getByRole('menu').query()).toBeNull();
    expect(source()).toBe(statusFirst);

    await userEvent.keyboard('{ArrowUp}');
    await expect.element(moveDown).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.poll(shownProperties).toEqual(['status', 'cluster', 'title']);
  });
});

test('a property back over its own row says where it is, not that it was picked up again', async () => {
  openProperties(PAGE);
  await liftWithKeyboard(grip('title'));
  await announced(/^Picked up title from Properties\. 1 of 3$/);
  await moveLiftedOver('ArrowDown', 'status');
  await moveLiftedOver('ArrowUp', 'title');
  await userEvent.keyboard('{Escape}');
  await announced(/^Cancelled moving title\.$/);
});

describe('a move that would change the value of a property', () => {
  const ALIASED =
    '---\nbase: &level reviewed\nother: &level draft\nmeta:\n  status: *level\ngroup:\n  first: &mark one\n  second: &mark two\n  inner:\n    tag: *mark\n  label: plain\n---\n\n# Body\n';

  test('is refused from the menu, and the row says why', async () => {
    const { source } = openProperties(ALIASED);

    await grip('meta').click();
    await moveUp.click();

    await expect.element(page.getPropertyRow('meta').getByText(REFUSAL)).toBeVisible();
    expect(source()).toBe(ALIASED);
  });

  test('is refused on each drop, is read out again each time, and keeps an unsaved property in the row', async () => {
    const { source } = openProperties(ALIASED);
    const draftIn = (key: string) => newName(page.getPropertyRow(key));
    const heard: string[] = [];
    const listener = new MutationObserver((changes) => {
      for (const { target, addedNodes } of changes) {
        if (!(target instanceof Element)) continue;
        if (target.closest('[data-slot="property-move-announcer"][role="status"]') === null)
          continue;
        for (const node of addedNodes) heard.push(node.textContent ?? '');
      }
    });
    listener.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => listener.disconnect());

    await button(page, 'Add property to meta').click();
    await draftIn('meta').fill('note');
    await startPropertyInside(page.getPropertyRow('inner'), 'inner', 'draft');
    await dragProperty('meta', 'other');
    await expect.element(page.getPropertyRow('meta').getByText(REFUSAL)).toBeVisible();
    await expect.element(draftIn('meta')).toHaveValue('note');
    expect(heard).toEqual([]);
    await dragProperty('meta', 'other');
    await expect.poll(() => heard).toEqual([REFUSAL]);
    await dragProperty('meta', 'other');
    await expect.poll(() => heard).toEqual([REFUSAL, REFUSAL]);

    await dragProperty('inner', 'second');
    await expect.element(page.getPropertyRow('inner').getByText(REFUSAL)).toBeVisible();
    await expect.element(draftIn('inner')).toHaveValue('draft');
    await dragProperty('inner', 'second');
    await expect.poll(() => heard).toEqual([REFUSAL, REFUSAL, REFUSAL]);
    expect(source()).toBe(ALIASED);

    await dragProperty('label', 'first');
    await dragProperty('base', 'meta');
    await expect
      .poll(shownProperties)
      .toEqual([
        'other',
        'meta',
        'status',
        'base',
        'group',
        'label',
        'first',
        'second',
        'inner',
        'tag',
      ]);
    await expect
      .poll(() =>
        [...document.querySelectorAll('[data-slot="property-move-announcer"]')].map(
          (announcer) => announcer.textContent,
        ),
      )
      .not.toContain(REFUSAL);
  });
});

describe('a drag while the properties change', () => {
  test('is cancelled when someone else adds a property', async () => {
    const { source, someoneElseSaves } = openProperties(PAGE);
    await liftWithKeyboard(grip('title'));

    const edited = PAGE.replace('cluster: research\n', 'cluster: research\npriority: high\n');
    someoneElseSaves(edited);
    await expect.poll(shownProperties).toEqual(['title', 'status', 'cluster', 'priority']);
    await moveLiftedOver('ArrowDown', 'status');
    await userEvent.keyboard('[Space]');

    await announced(/^Cancelled moving title\.$/);
    await expect.element(grip('title')).not.toHaveAttribute('aria-pressed', 'true');
    expect(shownProperties()).toEqual(['title', 'status', 'cluster', 'priority']);
    expect(source()).toBe(edited);
  });

  test.each([
    {
      change: 'renames the property',
      before: PAGE,
      lifted: 'title',
      after: PAGE.replace('title:', 'heading:'),
      shown: ['heading', 'status', 'cluster'],
      message: /^Cancelled moving title\.$/,
    },
    {
      change: 'removes the property',
      before: PAGE,
      lifted: 'title',
      after: PAGE.replace('title: Initial\n', ''),
      shown: ['status', 'cluster'],
      message: /^Cancelled moving title\.$/,
    },
    {
      change: 'removes the property from the one it is inside',
      before: '---\nmetadata:\n  version: 1.0.0\n  author: Alex\n  license: MIT\n---\n',
      lifted: 'license',
      after: '---\nmetadata:\n  version: 1.0.0\n  author: Alex\n---\n',
      shown: ['metadata', 'version', 'author'],
      message: /^license was not moved\.$/,
    },
  ])('only says so, by its first name, when someone else $change', async (move) => {
    const { source, someoneElseSaves } = openProperties(move.before);
    await liftWithKeyboard(grip(move.lifted));
    const messages = recordStatusMessages(document.body);

    someoneElseSaves(move.after);
    await expect.poll(shownProperties).toEqual(move.shown);
    await userEvent.keyboard('[Space]');

    await announced(move.message);
    expect(messages).toContainEqual(expect.stringMatching(move.message));
    expect(messages).not.toContainEqual(expect.stringMatching(/ is over /));
    expect(source()).toBe(move.after);
  });

  const REPEATED = '---\nstatus: draft\nowner: Alex\nstatus: final\npriority: high\n---';

  test('is cancelled when someone else changes a property whose name is repeated', async () => {
    const { source, someoneElseSaves } = openProperties(REPEATED);
    await liftWithKeyboard(grip('status').first());

    const edited = REPEATED.replace('status: draft', 'status: review');
    someoneElseSaves(edited);
    await moveLiftedOver('ArrowDown', 'owner');
    await userEvent.keyboard('[Space]');

    await announced(/^Cancelled moving status\.$/);
    expect(source()).toBe(edited);
  });

  test('is cancelled when the property would pass another one with its name', async () => {
    const { source } = openProperties(REPEATED);
    await expect.element(page.getByTitle('Duplicate name "status"')).toHaveLength(2);
    await liftWithKeyboard(grip('status').first());

    for (const passed of ['owner', 'status', 'priority']) await moveLiftedOver('ArrowDown', passed);
    await userEvent.keyboard('[Space]');

    await announced(/^Cancelled moving status\.$/);
    expect(shownProperties()).toEqual(['status', 'owner', 'status', 'priority']);
    expect(source()).toBe(REPEATED);
  });

  test('still moves a property whose name is repeated when only the text below changes and the page syncs again', async () => {
    const { provider, source, someoneElseSaves } = openProperties(REPEATED);
    await liftWithKeyboard(grip('status').first());

    const edited = `${REPEATED}\n\nA paragraph added during the drag.\n`;
    someoneElseSaves(edited);
    emitProviderEvent(provider, 'synced', { state: true });
    await expect.element(grip('status').first()).toHaveAttribute('aria-pressed', 'true');
    await moveLiftedOver('ArrowDown', 'owner');
    await userEvent.keyboard('[Space]');

    await expect
      .element(page.getByRole('status').filter({ hasText: 'Moved status to position 2 of 4' }))
      .toBeInTheDocument();
    await expect
      .poll(source)
      .toBe(edited.replace('status: draft\nowner: Alex\n', 'owner: Alex\nstatus: draft\n'));
  });
});

test('on a skill page a moved property passes the name, and every entry of the file stays', async () => {
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    brainApiRoute(input) === 'skills'
      ? Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} })
      : beneath(input, init),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { source } = openProperties(
    '---\ndescription: Checks the order.\nname: ordered-skill\n42: keep\nlicense: MIT\nowner: Alex\n---\n\n# Ordered skill\n',
    (provider) => <SkillProperties provider={provider} scope="project" name="ordered-skill" />,
  );
  await expect.poll(shownProperties).toEqual(['description', 'license', 'owner']);

  await dragProperty('owner', 'license');
  await expect.poll(shownProperties).toEqual(['description', 'owner', 'license']);
  await liftWithKeyboard(grip('description'));
  await moveLiftedOver('ArrowDown', 'owner');
  await userEvent.keyboard('[Space]');
  await expect.poll(shownProperties).toEqual(['owner', 'description', 'license']);

  await expect.element(grip('description')).toHaveFocus();
  expect(source()).toBe(
    '---\nowner: Alex\nname: ordered-skill\n42: keep\ndescription: Checks the order.\nlicense: MIT\n---\n\n# Ordered skill\n',
  );
});
