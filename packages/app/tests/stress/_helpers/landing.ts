import { expect, type Page } from '@playwright/test';
import { editorSelectors, scrollBlockToTop, stableReadingPlace } from './editor-geometry.ts';

type LandingMode = 'wysiwyg' | 'source';

const WYSIWYG_SELECTOR = '.ProseMirror:not(.composer-prosemirror)';
const SOURCE_SELECTOR = '.cm-editor';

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
  return page.evaluate(stableReadingPlace, editorSelectors);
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
  return page.evaluate(scrollBlockToTop, { marker, ...editorSelectors });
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
