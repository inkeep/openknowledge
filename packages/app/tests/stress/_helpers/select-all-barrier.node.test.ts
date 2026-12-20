import { EditorState } from '@codemirror/state';
import { type Browser, chromium } from 'playwright';
import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { abandonedPollRefusal, selectAllAndWaitForSelection } from './editor-state';
import { repairFocusAndReadProbe } from './select-all-probe';

const SOURCE_CONTENT_SELECTOR = '.source-editor .cm-content';
let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
  return () => browser.close();
});

async function sourcePage(doc: string, landsOnPress = 1) {
  const page = await browser.newPage();
  onTestFinished(() => page.close());
  await page.setContent(
    '<div class="source-editor"><div class="cm-content" contenteditable="true"></div></div>',
  );
  const field = page.locator(SOURCE_CONTENT_SELECTOR);
  let state = EditorState.create({ doc });
  async function publishSelection() {
    const { from, to } = state.selection.main;
    await field.evaluate(
      (el, reading) => {
        Object.assign(el, { cmTile: { root: { view: { state: reading } } } });
      },
      { doc: { length: state.doc.length }, selection: { main: { from, to } } },
    );
  }
  await publishSelection();
  const pressed: string[] = [];
  vi.spyOn(page.keyboard, 'press').mockImplementation(async (key) => {
    pressed.push(key);
    if (key !== 'ControlOrMeta+a' || pressed.length < landsOnPress) return;
    state = state.update({ selection: { anchor: 0, head: state.doc.length } }).state;
    await publishSelection();
  });
  const read = () => page.evaluate(repairFocusAndReadProbe, SOURCE_CONTENT_SELECTOR);
  return { page, pressed, read, field };
}

describe('select-all barrier discrimination at zero document length', () => {
  test('the select-all barrier refuses a zero-length source document instead of polling for a selection no keystroke can produce', async () => {
    const { page } = await sourcePage('');
    await expect(
      selectAllAndWaitForSelection(page, SOURCE_CONTENT_SELECTOR, {
        focusMs: 800,
        selectionMs: 800,
      }),
    ).rejects.toThrow(/holds a zero-length document/);
  });

  test('the select-all barrier settles on the selection the select-all keystroke produced, not on one the fixture arrived with', async () => {
    const { page, pressed, read } = await sourcePage('hello world');
    expect(await read()).toMatchObject({ viewSelection: 'empty', docEnd: 11 });
    const reads = vi.spyOn(page, 'evaluate');
    await expect(
      selectAllAndWaitForSelection(page, SOURCE_CONTENT_SELECTOR, {
        focusMs: 800,
        selectionMs: 800,
      }),
    ).resolves.toBeUndefined();
    expect(pressed).toEqual(['ControlOrMeta+a']);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(await read()).toMatchObject({ viewSelection: 'covers-document', docEnd: 11 });
  });

  test('the select-all barrier presses again when the first keystroke leaves the selection unchanged', async () => {
    const { page, pressed } = await sourcePage('hello world', 2);
    await expect(
      selectAllAndWaitForSelection(page, SOURCE_CONTENT_SELECTOR, {
        focusMs: 800,
        selectionMs: 800,
      }),
    ).resolves.toBeUndefined();
    expect(pressed).toEqual(['ControlOrMeta+a', 'ControlOrMeta+a']);
  });

  test('a probe the barrier could not read is never reported as a zero-length document, even when the document is zero-length', async () => {
    const { page, pressed, read, field } = await sourcePage('', Infinity);
    await field.evaluate((el) =>
      Object.assign(el, {
        cmTile: {
          root: { view: { state: { doc: { length: 0 }, selection: { main: { from: 0 } } } } },
        },
      }),
    );
    expect(await read()).toMatchObject({ viewSelection: 'unreadable', docEnd: null });
    const reads = vi.spyOn(page, 'evaluate');
    const presses = vi.mocked(page.keyboard.press);
    const failure = await selectAllAndWaitForSelection(page, SOURCE_CONTENT_SELECTOR, {
      focusMs: 800,
      selectionMs: 300,
    }).catch((error: unknown) => error);
    if (!(failure instanceof Error)) {
      throw new Error('the select-all barrier resolved on a probe it could not read');
    }
    expect(failure.message).toMatch(/ControlOrMeta\+A left no full-document selection/);
    expect(failure.message).not.toMatch(/zero-length document/);
    expect(pressed).toContain('ControlOrMeta+a');
    const firstPress = Math.min(...presses.mock.invocationCallOrder);
    const readingsAfterPress = reads.mock.invocationCallOrder.flatMap((order, index) => {
      const result = reads.mock.settledResults[index];
      return order > firstPress && result?.type === 'fulfilled' ? [result.value] : [];
    });
    expect(readingsAfterPress).toContainEqual(
      expect.objectContaining({ viewSelection: 'unreadable', docEnd: null }),
    );
  });
});

describe('select-all barrier refusal on an abandoned poll', () => {
  test('the abandoned-poll refusal covers every window in which the poll can resolve on a reading its matcher rejects', async () => {
    const { page, read } = await sourcePage('hello world');
    await page.keyboard.press('ControlOrMeta+a');
    const probe = await read();
    expect(probe).toMatchObject({ focusOwnedByEditor: true, viewSelection: 'covers-document' });

    expect
      .soft(
        abandonedPollRefusal(SOURCE_CONTENT_SELECTOR, 'focus', undefined),
        'a focus poll that resolved before any probe was read was abandoned',
      )
      .toEqual(expect.stringMatching(/stopped being the running test/));
    expect
      .soft(
        abandonedPollRefusal(SOURCE_CONTENT_SELECTOR, 'focus', {
          ...probe,
          focusOwnedByEditor: false,
        }),
        'a focus poll that resolved holding a probe its own matcher rejects was abandoned on a later iteration, and the shipped settled-is-undefined predicate read that as success',
      )
      .toEqual(expect.stringMatching(/stopped being the running test/));
    expect
      .soft(
        abandonedPollRefusal(SOURCE_CONTENT_SELECTOR, 'focus', {
          ...probe,
          focusOwnedByEditor: true,
        }),
        'the probe shape a passing focus poll settles on must never be refused',
      )
      .toBeNull();

    expect
      .soft(
        abandonedPollRefusal(SOURCE_CONTENT_SELECTOR, 'select-all', undefined),
        'a select-all poll that resolved before any probe was read was abandoned',
      )
      .toEqual(expect.stringMatching(/stopped being the running test/));
    expect
      .soft(
        abandonedPollRefusal(SOURCE_CONTENT_SELECTOR, 'select-all', {
          ...probe,
          viewSelection: 'partial',
        }),
        'a select-all poll that resolved on a partial selection was abandoned, and returning there means the barrier never observed a full-document selection',
      )
      .toEqual(expect.stringMatching(/stopped being the running test/));
    expect
      .soft(
        abandonedPollRefusal(SOURCE_CONTENT_SELECTOR, 'select-all', {
          ...probe,
          viewSelection: 'covers-document',
        }),
        'the probe shape a passing select-all poll settles on must never be refused',
      )
      .toBeNull();
  });
});
