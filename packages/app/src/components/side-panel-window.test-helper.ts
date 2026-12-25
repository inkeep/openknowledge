import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { LIFECYCLE_ROOT } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import type * as Y from 'yjs';
import { documentVersion } from '@/test-utils/document-versions-fetch.test-helper';
import { documentItem, FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';

export const filesToggle = page.getByRole('button', { name: /^(Hide|Show) Files \(/ });
export const informationToggle = page.getByRole('button', { name: /^(Hide|Show) panel \(/ });
export const backToEditor = page.getByRole('button', { name: 'Back to editor', exact: true });

export function part(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`The window has no ${selector}`);
  return element;
}

export const editorCard = () => part('[data-slot="pane-card"][data-pane="editor"]');
export const informationPanel = () => part('#doc-panel');
export const filesPanel = () => part('[data-editor-file-list-slot]');

export function editorSurface(): HTMLElement {
  const surfaces = document.querySelectorAll<HTMLElement>(
    '.ProseMirror:not(.composer-prosemirror)',
  );
  const shown = [...surfaces].find((surface) => surface.getClientRects().length > 0);
  if (shown === undefined) throw new Error('The window shows no page editor');
  return shown;
}

export async function scrollPageToTop(): Promise<void> {
  const scroller = editorSurface().closest('[data-testid="editor-scroll-container"]');
  if (scroller === null) throw new Error('The page has no scroller');
  await userEvent.wheel(scroller, { delta: { y: -scroller.scrollHeight } });
}

export function widthOf(element: Element): number {
  return element.getBoundingClientRect().width;
}

export function shownCovers(): string[] {
  return ['files', 'doc-panel'].filter((name) => {
    const cover = document.querySelector(`[data-${name}-cover]`);
    return cover !== null && widthOf(cover) > 0;
  });
}

export function takesTheClick(element: Element): boolean {
  const box = element.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return hit !== null && element.contains(hit);
}

export function sidewaysOverflow(): number {
  return Math.max(
    ...[document.documentElement, part('[data-editor-workspace]')].map(
      (element) => element.scrollWidth - element.clientWidth,
    ),
  );
}

export async function dragSideways(
  handle: Locator,
  steps: readonly number[],
  whileHeld: (travelled: number) => Promise<void> = async () => {},
): Promise<void> {
  await expect.poll(() => takesTheClick(handle.element())).toBe(true);
  const box = handle.element().getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  await userEvent.pointer([{ coords: { x, y } }, { keys: '[MouseLeft>]', coords: { x, y } }]);
  for (const travelled of steps) {
    await userEvent.pointer({ coords: { x: x + travelled, y } });
    await whileHeld(travelled);
  }
  await userEvent.pointer({ keys: '[/MouseLeft]' });
}

export async function expectCoverFillsTheCard(name: 'files' | 'doc-panel'): Promise<void> {
  await expect.poll(shownCovers).toEqual([name]);
  const cover = part(`[data-${name}-cover]`);
  await expect
    .poll(() => {
      const card = editorCard().getBoundingClientRect();
      const box = cover.getBoundingClientRect();
      return Math.max(
        Math.abs(card.left - box.left),
        Math.abs(card.top - box.top),
        Math.abs(card.right - box.right),
        Math.abs(card.bottom - box.bottom),
      );
    })
    .toBeLessThanOrEqual(1);
}

const READER = { id: 'principal-reader', name: 'Reader', image: null, email: '' };
const WRITTEN_AT = '2026-12-01T12:00:00.000Z';

export interface SeededComment {
  readonly path: string;
  readonly body: string;
  readonly target: CommentThread['target'];
}

export function commentAnswers(comments: readonly SeededComment[]) {
  const threads = comments.map(({ path, body, target }, index): CommentThread => {
    const threadId = `thread-${index}`;
    const documentId = documentItem(path).id;
    return {
      brainId: FIXTURE_BRAIN_ID,
      id: threadId,
      documentId,
      path,
      target,
      visibility: 'shared',
      createdBy: READER,
      actor: null,
      status: 'open',
      createdAt: WRITTEN_AT,
      updatedAt: null,
      passage: target.kind === 'text' ? { kind: 'current', text: target.quote ?? '' } : null,
      messages: [
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId,
          id: `message-${index}`,
          threadId,
          createdBy: READER,
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body,
          createdAt: WRITTEN_AT,
          updatedAt: null,
        },
      ],
    };
  });
  return {
    documentOpened: (path: string, document: Y.Doc) => {
      document.getMap(LIFECYCLE_ROOT).set('docId', documentItem(path).id);
    },
    answerRequest: (url: URL): Response | undefined => {
      if (url.pathname.endsWith('/bootstrap'))
        return Response.json({
          localIdentity: {
            id: READER.id,
            displayName: READER.name,
            displayEmail: READER.email,
            source: 'synthesized',
          },
        });
      if (url.pathname.endsWith('/comments')) {
        const documentId = url.searchParams.get('documentId');
        return Response.json({
          items: threads.filter(
            (thread) => documentId === null || thread.documentId === documentId,
          ),
          nextCursor: null,
        });
      }
      if (url.pathname.endsWith('/comments/mention-candidates'))
        return Response.json({ items: [], nextCursor: null, people: [], peopleComplete: true });
      return undefined;
    },
  };
}

export function versionAnswers(path: string, contents: readonly string[]) {
  const versions = contents.map((content, index) =>
    documentVersion(path, String(contents.length - index).repeat(40), content),
  );
  const unreadable = publicApiErrorEnvelope('INTERNAL_SERVER_ERROR', 'Unreadable', undefined, {});
  const history = {
    readable: true,
    answerRequest: (url: URL): Response | undefined => {
      if (url.pathname.endsWith('/documents/lookup')) return Response.json(documentItem(path));
      const asked = /\/versions(?:\/([^/]+))?$/.exec(url.pathname);
      if (asked === null) return undefined;
      const [, version] = asked;
      if (version === undefined)
        return Response.json({
          items: versions.map(({ content: _content, ...listed }) => listed),
          nextCursor: null,
        });
      if (!history.readable) return new Response(unreadable.body, unreadable);
      return Response.json(versions.find((entry) => entry.version === version));
    },
  };
  return history;
}
