import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  claimArrivalEditorFocus,
  forgetMovedArrivalPage,
  handFocusToMovedPage,
  isMovedTo,
  moveArrivalEditorFocus,
  nameArrivalPage,
  requestArrivalEditorFocus,
  withdrawArrivalEditorFocus,
} from './arrival-editor-focus';

afterEach(() => {
  withdrawArrivalEditorFocus('/acme/roadmap');
  withdrawArrivalEditorFocus('/acme/other');
});

describe('focus on the page a new brain lands on', () => {
  test('is claimed once, by that page in that brain only', () => {
    requestArrivalEditorFocus('/acme/roadmap', 'notes');

    expect(claimArrivalEditorFocus('/acme/other', 'notes')).toBeNull();
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();
    expect(claimArrivalEditorFocus('/acme/roadmap', 'notes')).toEqual({ selection: null });
    expect(claimArrivalEditorFocus('/acme/roadmap', 'notes')).toBeNull();
  });

  test('takes the name the page was created under, in the brain it was asked for', () => {
    requestArrivalEditorFocus('/acme/roadmap', null);
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();

    nameArrivalPage('/acme/other', 'untitled');
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();

    nameArrivalPage('/acme/roadmap', 'untitled-2');
    nameArrivalPage('/acme/roadmap', 'later');
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toEqual({ selection: null });
  });

  test('is withdrawn when the switch into the brain does not land', () => {
    requestArrivalEditorFocus('/acme/roadmap', 'untitled');
    withdrawArrivalEditorFocus('/acme/other');
    withdrawArrivalEditorFocus('/acme/roadmap');

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();
  });
});

describe('focus on a new page that moves to another name before its create answers', () => {
  test('a request not yet claimed follows the page to its new name', () => {
    requestArrivalEditorFocus('/acme/roadmap', 'untitled');

    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', true);
    handFocusToMovedPage('/acme/roadmap', 'untitled', null);

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled')).toBeNull();
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toEqual({ selection: null });
  });

  test('an editor that had focus hands it and its selection to the page under its new name once', () => {
    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', true);

    handFocusToMovedPage('/acme/roadmap', 'untitled', { anchor: 5, head: 5 });
    handFocusToMovedPage('/acme/roadmap', 'untitled', { anchor: 1, head: 1 });

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toEqual({
      selection: { anchor: 5, head: 5 },
    });
  });

  test('an editor still shown under the first name hands its focus to the last one', () => {
    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', true);
    moveArrivalEditorFocus('/acme/roadmap', 'untitled-2', 'untitled-3', false);
    expect(isMovedTo('untitled', 'untitled-3')).toBe(true);

    handFocusToMovedPage('/acme/roadmap', 'untitled', { anchor: 5, head: 5 });

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-3')).toEqual({
      selection: { anchor: 5, head: 5 },
    });
  });

  test('an editor that did not have focus hands nothing over', () => {
    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', true);

    handFocusToMovedPage('/acme/roadmap', 'untitled', null);

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toBeNull();
  });

  test('a move with no editor shown under the old name leaves nothing for a later editor of that name', () => {
    requestArrivalEditorFocus('/acme/roadmap', 'untitled');

    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', false);
    handFocusToMovedPage('/acme/roadmap', 'untitled', { anchor: 3, head: 3 });

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toEqual({ selection: null });
    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toBeNull();
  });

  test('a forgotten move hands nothing over', () => {
    moveArrivalEditorFocus('/acme/roadmap', 'untitled', 'untitled-2', true);

    forgetMovedArrivalPage('untitled');
    handFocusToMovedPage('/acme/roadmap', 'untitled', { anchor: 3, head: 3 });

    expect(claimArrivalEditorFocus('/acme/roadmap', 'untitled-2')).toBeNull();
  });
});

describe('focus on a new page while the person goes elsewhere before it is up', () => {
  function showWindowWithANewPageComingUp(): void {
    const shown = document.createElement('div');
    shown.innerHTML = `
      <aside>Files <button type="button">Search files</button></aside>
      <main>
        <div role="status" aria-label="Loading document">...</div>
        <div role="textbox" contenteditable="true" aria-label="Ask AI"></div>
      </main>`;
    document.body.append(shown);
    onTestFinished(() => shown.remove());
    requestArrivalEditorFocus('/acme/roadmap', 'New.md');
  }

  const newPageGetsTheKeyboard = () => claimArrivalEditorFocus('/acme/roadmap', 'New.md') !== null;

  test.each([
    ['a box for text in the page area', () => page.getByRole('textbox', { name: 'Ask AI' })],
    ['a button beside the page', () => page.getByRole('button', { name: 'Search files' })],
    ['an empty place beside the page', () => page.getByRole('complementary')],
  ])('a press on %s leaves the keyboard there', async (_place, target) => {
    showWindowWithANewPageComingUp();
    await target().click({ position: { x: 2, y: 2 } });
    expect(newPageGetsTheKeyboard()).toBe(false);
  });

  test('a box for text reached by key keeps the keyboard, and a button passed on the way does not', async () => {
    showWindowWithANewPageComingUp();
    await userEvent.tab();
    expect(page.getByRole('button', { name: 'Search files' })).toHaveFocus();
    expect(newPageGetsTheKeyboard()).toBe(true);

    requestArrivalEditorFocus('/acme/roadmap', 'New.md');
    await userEvent.tab();
    expect(page.getByRole('textbox', { name: 'Ask AI' })).toHaveFocus();
    expect(newPageGetsTheKeyboard()).toBe(false);
  });

  test('a press on the new page keeps the keyboard for it', async () => {
    showWindowWithANewPageComingUp();
    await page.getByRole('status', { name: 'Loading document' }).click();
    expect(newPageGetsTheKeyboard()).toBe(true);
  });
});
