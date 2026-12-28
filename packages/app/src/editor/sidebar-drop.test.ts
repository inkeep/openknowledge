import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import {
  droppedThisWindowSidebarDragPayloads,
  type SidebarDragPayload,
  type ThisWindowSidebarDragPayload,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import { sidebarDropReferences } from './sidebar-drop';

describe('sidebarDropReferences', () => {
  test('a Markdown page drag references the page by its doc name', () => {
    expect(
      sidebarDropReferences(
        writtenInThisWindow({
          v: 2,
          kind: 'doc',
          path: storedDocumentPath('notes/Intro.md'),
          size: null,
        }),
      ),
    ).toEqual([{ kind: 'page', documentPath: 'notes/Intro.md' }]);
  });

  test('a non-Markdown document drag references its file path', () => {
    for (const path of ['diagrams/flow.mmd', 'boards/plan.excalidraw', 'data/config.json']) {
      expect(
        sidebarDropReferences(
          writtenInThisWindow({
            v: 2,
            kind: 'doc',
            path: storedDocumentPath(path),
            size: 12,
          }),
        ),
      ).toEqual([{ kind: 'file', path }]);
    }
  });

  test('an asset drag references its asset path', () => {
    expect(
      sidebarDropReferences(
        writtenInThisWindow({
          v: 2,
          kind: 'asset',
          assetPath: 'assets/photo.png',
          mediaKind: 'image',
        }),
      ),
    ).toEqual([{ kind: 'file', path: 'assets/photo.png' }]);
  });

  test('a folder drag has nothing to insert', () => {
    expect(
      sidebarDropReferences(writtenInThisWindow({ v: 2, kind: 'folder', folderPath: 'notes' })),
    ).toEqual([]);
  });

  test('a page or file whose name has any line break has nothing to insert', () => {
    const payloads: SidebarDragPayload[] = [
      {
        v: 2,
        kind: 'doc',
        path: storedDocumentPath('notes/a\nb.md'),
        size: null,
      },
      {
        v: 2,
        kind: 'doc',
        path: storedDocumentPath('notes/a\rb.md'),
        size: null,
      },
      {
        v: 2,
        kind: 'doc',
        path: storedDocumentPath('diagrams/a\nb.mmd'),
        size: 1,
      },
      { v: 2, kind: 'asset', assetPath: 'assets/a\nb.png', mediaKind: 'image' },
      { v: 2, kind: 'asset', assetPath: 'assets/a\rb.pdf', mediaKind: 'pdf' },
    ];
    for (const payload of payloads) {
      expect(sidebarDropReferences(writtenInThisWindow(payload))).toEqual([]);
    }
  });
});

function writtenInThisWindow(payload: SidebarDragPayload): readonly ThisWindowSidebarDragPayload[] {
  const data = new Map<string, string>();
  const transfer = {
    get types() {
      return [...data.keys()];
    },
    setData: (type: string, value: string) => {
      data.set(type, value);
    },
    getData: (type: string) => data.get(type) ?? '',
  };
  writeSidebarDragPayload(transfer, payload);
  const written = droppedThisWindowSidebarDragPayloads(transfer);
  if (written.length === 0)
    throw new Error('this window must read back the payload its sidebar wrote');
  return written;
}
