import { registerBrainScopeReset } from '@/lib/brain-scope';
import { mark } from './index';

export type StartupMarks = Parameters<
  NonNullable<Window['okDesktop']>['startup']['reportMarks']
>[0];
export type StartupMark = keyof StartupMarks;
type StartupMarkListener = (mark: StartupMark, atMs: number) => void;

const LABEL = { firstContentMs: 'first content', pageListReadyMs: 'page list' } as const;

// precedent #project-scope-as-one-unit app-wide: when this page's text and page list were first ready, once per page load whatever brain is shown.
let marks: StartupMarks = {};
let textWaitsForPageList = false;
let startupMarkListener: StartupMarkListener | undefined;

registerBrainScopeReset(() => {
  textWaitsForPageList = false;
});

export function onStartupMark(listener: StartupMarkListener): void {
  startupMarkListener = listener;
  for (const name of ['pageListReadyMs', 'firstContentMs'] as const) {
    const atMs = marks[name];
    if (atMs !== undefined) listener(name, atMs);
  }
}

function note(name: StartupMark): void {
  const atMs = Date.now();
  marks = { ...marks, [name]: atMs };
  console.info(
    `[startup] ${LABEL[name]} ${Math.round(atMs - performance.timeOrigin)}ms after the page loaded`,
  );
  if (typeof window !== 'undefined') window.okDesktop?.startup?.reportMarks(marks);
  startupMarkListener?.(name, atMs);
}

export function pageListReady(): void {
  if (marks.pageListReadyMs !== undefined) return;
  mark('ok/startup/page-list-ready');
  note('pageListReadyMs');
  if (textWaitsForPageList) firstContent();
}

export function firstContent({ waitsForPageList = false } = {}): void {
  if (marks.firstContentMs !== undefined) return;
  if (waitsForPageList && marks.pageListReadyMs === undefined) {
    textWaitsForPageList = true;
    return;
  }
  mark('ok/startup/first-content');
  note('firstContentMs');
}

export function __resetStartupMarksForTest(): void {
  marks = {};
  textWaitsForPageList = false;
  startupMarkListener = undefined;
}
