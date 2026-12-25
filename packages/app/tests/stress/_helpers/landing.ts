import { expect, type Page } from '@playwright/test';

type LandingMode = 'wysiwyg' | 'source';

const SCROLL_CONTAINER_SELECTOR = '[data-testid="editor-scroll-container"]';
const WYSIWYG_SELECTOR = '.ProseMirror:not(.composer-prosemirror)';
const SOURCE_SELECTOR = '.cm-editor';
const CHUNK_WRAPPER_SELECTOR = `${WYSIWYG_SELECTOR} .ok-chunk-wrapper`;

export async function toggleMode(page: Page, to: LandingMode): Promise<void> {
  await page.getByRole('button', { name: 'Markdown editor', pressed: to === 'wysiwyg' }).click();
  const mounted = to === 'source' ? SOURCE_SELECTOR : WYSIWYG_SELECTOR;
  await expect(page.locator(mounted).first()).toBeVisible();
}

interface LandingMark {
  kind: 'land' | 'abandoned';
  grade: string;
  delta: number;
  target?: number;
}

const LAND_MARK = 'ok/landing/land';
const ABANDON_MARK = 'ok/landing/abandoned';

export async function landingMarkCount(page: Page): Promise<number> {
  return page.evaluate(
    ([land, abandon]) =>
      performance.getEntriesByName(land).length + performance.getEntriesByName(abandon).length,
    [LAND_MARK, ABANDON_MARK] as const,
  );
}

interface RawMarkPayload {
  name: string;
  props: Record<string, string>;
}

function parseMark(raw: RawMarkPayload | null): LandingMark {
  if (!raw) {
    throw new Error('waitForLandingSettled: a terminal landing mark was counted but not readable');
  }
  const kind = raw.name === ABANDON_MARK ? 'abandoned' : 'land';
  const mark: LandingMark = {
    kind,
    grade: raw.props.grade ?? 'unknown',
    delta: Number(raw.props.delta ?? 'NaN'),
  };
  if (kind === 'abandoned') mark.target = Number(raw.props.target ?? 'NaN');
  return mark;
}

export async function waitForLandingSettled(
  page: Page,
  opts: { since: number; timeout?: number },
): Promise<LandingMark> {
  const { since } = opts;
  await expect
    .poll(() => landingMarkCount(page), {
      message: `waitForLandingSettled: no terminal landing mark since the count read ${since}; the mode switch either never started a landing or it was cancelled without one`,
      timeout: opts.timeout ?? 10_000,
    })
    .not.toBe(since);

  const raw = await page.evaluate(
    ([land, abandon]) => {
      const entries = [
        ...performance.getEntriesByName(land),
        ...performance.getEntriesByName(abandon),
      ].sort((a, b) => a.startTime - b.startTime);
      const latest = entries[entries.length - 1];
      if (!latest) return null;
      const detail = (latest as PerformanceMeasure & { detail?: unknown }).detail as
        | { devtools?: { properties?: Array<[string, string]> } }
        | undefined;
      const props: Record<string, string> = {};
      for (const [k, v] of detail?.devtools?.properties ?? []) props[k] = v;
      return { name: latest.name, props };
    },
    [LAND_MARK, ABANDON_MARK] as const,
  );
  return parseMark(raw);
}

export interface ReadingPlace {
  readonly block: string;
  readonly top: number;
}

export async function readingPlace(page: Page): Promise<ReadingPlace | null> {
  return page.evaluate(async (scrollSelector) => {
    const read = () => {
      const scroller = [...document.querySelectorAll<HTMLElement>(scrollSelector)].find((element) =>
        element.checkVisibility({ visibilityProperty: true }),
      );
      if (scroller === undefined) return null;
      const view = scroller.getBoundingClientRect();
      for (const below of [1, 12, 40]) {
        const caret = document.caretPositionFromPoint(view.left + view.width / 2, view.top + below);
        const at = caret?.offsetNode;
        const shown = (at instanceof Element ? at : at?.parentElement)?.closest(
          'p, h1, h2, h3, .cm-line',
        );
        const block = shown?.textContent?.match(/\w+ ?\d+/)?.[0];
        if (shown && block !== undefined && scroller.contains(shown))
          return { block, top: Math.round(shown.getBoundingClientRect().top - view.top) };
      }
      return null;
    };
    const before = read();
    for (let frame = 0; frame < 10; frame += 1) await new Promise(requestAnimationFrame);
    const after = read();
    return JSON.stringify(before) === JSON.stringify(after) ? after : null;
  }, SCROLL_CONTAINER_SELECTOR);
}

export async function expectReadingPlace(
  page: Page,
  expected: ReadingPlace,
  when: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const now = await readingPlace(page);
        return now?.block === expected.block && Math.abs(now.top - expected.top) <= 1
          ? expected
          : now;
      },
      { message: when },
    )
    .toEqual(expected);
}

export async function scrollWysiwygBlockToTop(page: Page, marker: string): Promise<number> {
  return page.evaluate(
    async ({ marker, wrapperSelector, scrollSelector }) => {
      const scroller = Array.from(document.querySelectorAll<HTMLElement>(scrollSelector)).find(
        (el) => el.getClientRects().length > 0,
      );
      if (!scroller) throw new Error('scrollWysiwygBlockToTop: no visible scroll container');
      const findWrapper = (): HTMLElement | undefined =>
        Array.from(document.querySelectorAll<HTMLElement>(wrapperSelector)).find((w) =>
          w.textContent?.includes(marker),
        );
      if (!findWrapper())
        throw new Error(`scrollWysiwygBlockToTop: block "${marker}" not in the DOM`);
      const nextFrame = (): Promise<void> =>
        new Promise((resolve) => {
          requestAnimationFrame(() => resolve());
        });

      const REQUIRED_STABLE_FRAMES = 5;
      const MAX_FRAMES = 90;
      let delta = Number.POSITIVE_INFINITY;
      let stableFrames = 0;
      for (let i = 0; i < MAX_FRAMES; i++) {
        const wrapper = findWrapper();
        if (!wrapper) break;
        const readableTop = scroller.getBoundingClientRect().top;
        delta = wrapper.getBoundingClientRect().top - readableTop;
        const painted = (wrapper.firstElementChild?.getBoundingClientRect().height ?? 0) > 0;
        if (Math.abs(delta) <= 2 && painted) {
          stableFrames += 1;
          if (stableFrames >= REQUIRED_STABLE_FRAMES) break;
        } else {
          stableFrames = 0;
          if (Math.abs(delta) > 2) scroller.scrollTop += delta;
        }
        await nextFrame();
      }
      return delta;
    },
    {
      marker,
      wrapperSelector: CHUNK_WRAPPER_SELECTOR,
      scrollSelector: SCROLL_CONTAINER_SELECTOR,
    },
  );
}

export async function readSourceCaretHead(page: Page): Promise<number> {
  return page.evaluate((sourceSelector) => {
    const content = Array.from(document.querySelectorAll<HTMLElement>(sourceSelector))
      .find((el) => el.getClientRects().length > 0)
      ?.querySelector('.cm-content');
    const handle = content as
      | (Element & {
          cmTile?: { root?: { view?: unknown } };
          cmView?: { rootView?: { view?: unknown } };
        })
      | null
      | undefined;
    const view = (handle?.cmTile?.root?.view ?? handle?.cmView?.rootView?.view) as
      | { state: { selection: { main: { head: number } } } }
      | undefined;
    if (!view) throw new Error('readSourceCaretHead: no CodeMirror EditorView on the content DOM');
    return view.state.selection.main.head;
  }, SOURCE_SELECTOR);
}

export function readEditorCaretLine(element: Element, mode: 'source' | 'visual') {
  if (mode === 'source') {
    const content = element.matches('.cm-content')
      ? element
      : element.closest('.cm-editor')?.querySelector('.cm-content');
    const handle = content as
      | (Element & {
          cmTile?: { root?: { view?: unknown } };
          cmView?: { rootView?: { view?: unknown } };
        })
      | null
      | undefined;
    const view = (handle?.cmTile?.root?.view ?? handle?.cmView?.rootView?.view) as
      | {
          state: {
            selection: { main: { head: number; empty: boolean } };
            doc: { lineAt: (pos: number) => { to: number; text: string } };
          };
        }
      | undefined;
    if (!view) throw new Error('readEditorCaretLine: no CodeMirror view on the element');
    const selection = view.state.selection.main;
    const line = view.state.doc.lineAt(selection.head);
    return {
      collapsed: selection.empty,
      atParagraphEnd: selection.empty && selection.head === line.to,
      text: line.text,
    };
  }
  const root = element.closest('.ProseMirror') as
    | (Element & { editor?: typeof window.__activeEditor })
    | null;
  const editor = root?.editor;
  if (!editor) throw new Error('readEditorCaretLine: no ProseMirror editor on the element');
  const selection = editor.state.selection;
  return {
    collapsed: selection.empty,
    atParagraphEnd:
      selection.empty &&
      selection.$from.parent.isTextblock &&
      selection.$from.parentOffset === selection.$from.parent.content.size,
    text: selection.$from.parent.textContent,
  };
}
