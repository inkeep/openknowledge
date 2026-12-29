import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  editCachesUsedAt,
  TYPING_CACHE_ALLOWANCE_BYTES,
  trimEditCaches,
} from './bridge-edit-caches.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { setupServerObservers } from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

const PAGE = `---
title: Plan
---

# Plan

Some *plain* words with a [link](https://example.com) and \`code\`.

- [ ] one
- [x] two
  - nested **bold**

| a | b |
| --- | --- |
| c | d |

\`\`\`ts
const x = 1;
\`\`\`

Last words\\
after a break.
`;

function openPage() {
  const document = new Y.Doc();
  document.clientID = 1;
  const fragment = document.getXmlFragment('default');
  const source = document.getText('source');
  document.transact(() => composeAndWriteRawBody(document, PAGE, 'agent'));
  const detach = setupServerObservers({
    doc: document,
    xmlFragment: fragment,
    ytext: source,
    mdManager,
    schema,
    documentPath: 'plan.md',
  });
  onTestFinished(() => {
    detach();
    document.destroy();
  });
  const texts: Y.XmlText[] = [];
  const collect = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlText) texts.push(child);
      else if (child instanceof Y.XmlElement) collect(child);
    }
  };
  collect(fragment);
  return { document, source, type: (at: number, typed: string) => texts.at(at)?.insert(1, typed) };
}

function startClock() {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

const trim = (pages: Y.Doc[], roomBytes: number, allowance = TYPING_CACHE_ALLOWANCE_BYTES) =>
  trimEditCaches(pages, () => 100, roomBytes, allowance);

test('typing gives the same Markdown whether or not the caches were released before it', () => {
  startClock();
  const kept = openPage();
  const released = openPage();
  for (const [turn, typed] of ['a', ' word ', 'é', '2', '*', '—'].entries())
    for (const at of [0, 1, 4, 6, 8, -2, -1]) {
      kept.type(at, typed);
      vi.advanceTimersByTime(10_000);
      expect(trim([released.document], 0), `turn ${turn} at ${at}`).toBe(0);
      released.type(at, typed);
      expect(released.source.toString()).toBe(kept.source.toString());
    }
  expect(kept.source.toString()).not.toBe(PAGE);
});

test('caches go oldest first and only until the rest fits', () => {
  startClock();
  const pages = [openPage(), openPage(), openPage()];
  expect(
    trim(
      pages.map(({ document }) => document),
      0,
    ),
  ).toBe(0);
  for (const page of pages) {
    page.type(0, 'x');
    vi.advanceTimersByTime(1_000);
  }
  vi.advanceTimersByTime(10_000);
  const documents = pages.map(({ document }) => document).reverse();
  expect(trim(documents, 300)).toBe(300);
  expect(trim(documents, 250)).toBe(200);
  expect(pages.map(({ document }) => editCachesUsedAt(document) !== undefined)).toEqual([
    false,
    true,
    true,
  ]);
});

test('a page somebody is typing on keeps its caches while there is an allowance for them', () => {
  startClock();
  const typing = openPage();
  const quiet = openPage();
  quiet.type(0, 'x');
  vi.advanceTimersByTime(9_000);
  typing.type(0, 'x');
  vi.advanceTimersByTime(1_000);
  expect(trim([typing.document, quiet.document], 0)).toBe(100);
  expect(editCachesUsedAt(typing.document)).toBeDefined();
  expect(trim([typing.document, quiet.document], 0, 0)).toBe(0);
});

test('pages typed on at the same time keep the allowance beside the room, also when there is no room', () => {
  startClock();
  const pages = [openPage(), openPage(), openPage()];
  for (const page of pages) {
    page.type(0, 'x');
    vi.advanceTimersByTime(1);
  }
  const documents = pages.map(({ document }) => document);
  const half = () => TYPING_CACHE_ALLOWANCE_BYTES / 2;
  expect(trimEditCaches(documents, half, half(), 2 * half())).toBe(3 * half());
  expect(trimEditCaches(documents, half, 0, 2 * half())).toBe(2 * half());
  expect(documents.map((document) => editCachesUsedAt(document) !== undefined)).toEqual([
    false,
    true,
    true,
  ]);
  expect(trimEditCaches(documents, half, -half(), 2 * half())).toBe(2 * half());
});
