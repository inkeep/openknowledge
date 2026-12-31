import { FILE_TREE_TAG_NAME } from '@pierre/trees';
import { expect, onTestFinished, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import type { BrainFilesStandIn } from '@/test-utils/brain-files-stand-in.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

type FileChange = 'create' | 'create folder' | 'rename' | 'duplicate' | 'delete';

export type ChangeAnswer = (apply: () => Response) => Response | Promise<Response>;

const CHANGE_ROUTES: readonly (readonly [method: string, route: RegExp, change: FileChange])[] = [
  ['POST', /\/documents$/, 'create'],
  ['POST', /\/folders$/, 'create folder'],
  ['POST', /\/move$/, 'rename'],
  ['POST', /\/duplicate$/, 'duplicate'],
  ['DELETE', /\/(documents|folders|assets)\/[^/]+$/, 'delete'],
];

export interface SentChange {
  readonly change: FileChange;
  readonly path: string;
  readonly key: unknown;
}

function sentChange(url: URL, init: RequestInit, files: BrainFilesStandIn): SentChange | null {
  const method = init.method ?? 'GET';
  const change = CHANGE_ROUTES.find(
    ([sent, route]) => sent === method && route.test(url.pathname),
  )?.[2];
  if (change === undefined) return null;
  const { path, idempotencyKey: key } = init.body ? JSON.parse(String(init.body)) : {};
  const id = files.listed().find((item) => url.pathname.split('/').includes(item.id));
  return { change, path: path ?? id?.path ?? url.pathname, key };
}

export async function openFilesWindow({
  changes = {},
  ...options
}: Omit<NonNullable<Parameters<typeof openPaneWindow>[0]>, 'answerRequest'> & {
  readonly changes?: Partial<Record<FileChange, ChangeAnswer>>;
} = {}) {
  const sent: SentChange[] = [];
  let listingsAsked = 0;
  let listingHold: Promise<void> | null = null;
  const { files } = await openPaneWindow({
    documents: ['source.md', 'other.md', 'notes/draft.md'],
    ...options,
    answerRequest: (url, init, files) => {
      const apply = () => files.answer(url, init) ?? expect.unreachable(`no answer for ${url}`);
      const change = sentChange(url, init, files);
      if (change !== null) {
        sent.push(change);
        return changes[change.change]?.(apply);
      }
      if (!url.pathname.endsWith('/files')) return undefined;
      listingsAsked += 1;
      return listingHold?.then(apply);
    },
  });
  return {
    files,
    sent,
    paths: () => files.listed().map((item) => item.path),
    listingsAsked: () => listingsAsked,
    sentPaths: (change: FileChange) =>
      sent.filter((request) => request.change === change).map((request) => request.path),
    holdListings: () => {
      const gate = Promise.withResolvers<void>();
      onTestFinished(() => gate.resolve());
      listingHold = gate.promise;
      return () => {
        listingHold = null;
        gate.resolve();
      };
    },
  };
}

export function held() {
  const answered = Promise.withResolvers<ChangeAnswer>();
  onTestFinished(() => answered.resolve(refused('The test is over.')));
  return {
    answer: (apply: () => Response) => answered.promise.then((answer) => answer(apply)),
    release: (answer: ChangeAnswer = (apply) => apply()) => answered.resolve(answer),
  };
}

export function inTurn(...answers: readonly ChangeAnswer[]): ChangeAnswer {
  let next = 0;
  return (apply) => {
    const answer = answers[next];
    next += 1;
    return answer === undefined ? apply() : answer(apply);
  };
}

export function refused(reason: string): ChangeAnswer {
  return () => publicApiError(403, 'FORBIDDEN', reason);
}

export const lost: ChangeAnswer = () => {
  throw new TypeError('Failed to fetch');
};

export async function addFromOutside(files: BrainFilesStandIn, path: string): Promise<void> {
  files.add(documentItem(path));
  emitDocumentsChanged(['files']);
  await expect.element(row(path.split('/').pop() ?? path)).toBeVisible();
}

export async function renameFromOutside(
  files: BrainFilesStandIn,
  kind: 'document' | 'folder',
  from: string,
  to: string,
): Promise<void> {
  moveFromOutside(files, kind, from, to);
  await inTree(`[data-item-path="${kind === 'folder' ? `${to}/` : to}"]`);
}

export function moveFromOutside(
  files: BrainFilesStandIn,
  kind: 'document' | 'folder' | 'asset',
  from: string,
  to: string,
): void {
  const url = new URL(`/v1/brains/local/${kind}s/${files.idAt(from)}/move`, location.origin);
  files.answer(url, { method: 'POST', body: JSON.stringify({ path: to }) });
  emitDocumentsChanged(['files']);
}

export function row(name: string) {
  return page.getByRole('treeitem', { name, exact: true });
}

export function menuItem(name: string) {
  return page.getByRole('menuitem', { name, exact: true });
}

export function trashQuestion(item: string) {
  return page.getByRole('alertdialog', { name: `Move ${item} to the Trash`, exact: true });
}

export async function answerTrashQuestion(
  item: string,
  answer: 'Move to Trash' | 'Cancel' = 'Move to Trash',
): Promise<void> {
  await trashQuestion(item).getByRole('button', { name: answer, exact: true }).click();
  await expect.element(trashQuestion(item)).not.toBeInTheDocument();
}

export function nameField(name: string) {
  return page.getByRole('textbox', { name: `Rename ${name}`, exact: true });
}

export function tab(path: string) {
  return page.getByRole('button', { name: path, exact: true });
}

export async function nameInTheTabMenu(path: string, name: string): Promise<void> {
  await tab(path).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Rename/ }).click();
  const field = page
    .getByRole('dialog', { name: 'Rename', exact: true })
    .getByRole('textbox', { name: 'Name', exact: true });
  await expect.element(field).toHaveValue(path.split('/').pop() ?? path);
  await field.fill(name);
}

export function treeRoot(): ShadowRoot | null {
  return document.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot ?? null;
}

export function inTree(selector: string): Promise<HTMLElement> {
  return vi.waitUntil(() => treeRoot()?.querySelector<HTMLElement>(selector), {
    timeout: 10_000,
  });
}

export function shownAddress(): string {
  return decodeURIComponent(location.hash).slice(2);
}

export function focusedEditorPage(): string | null {
  return (
    document.activeElement
      ?.closest('.ProseMirror')
      ?.closest('[data-ok-activity-host]')
      ?.getAttribute('data-ok-activity-host') ?? null
  );
}

export async function chooseFromRowMenu(name: string, item: string): Promise<void> {
  await row(name).click({ button: 'right' });
  await menuItem(item).click();
}

export async function renameInline(name: string, nextName: string): Promise<void> {
  await chooseFromRowMenu(name, 'Rename');
  await nameField(name).fill(nextName);
  await userEvent.keyboard('{Enter}');
}
