import { isRepresentationAttribute } from '@inkeep/openknowledge-core/markdown/representation-attributes';
import { Extension } from '@tiptap/core';
import type { Fragment, Node } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey } from '@tiptap/pm/state';
import { isInTable, selectedRect, type TableRect } from '@tiptap/pm/tables';
import { bringsSomebodyElsesChange } from '../extensions/switched-on-marks.ts';

export const pastedCellsKey = new PluginKey<readonly Fragment[] | null>('pastedCells');

export const SPELLING_MARKS: ReadonlySet<string> = new Set(['escapeMark', 'sourceLiteral']);

function contentOf(cell: Node | null): string {
  const runs: { what: string; words: string }[] = [];
  cell?.descendants(({ type, attrs, marks, text = '' }) => {
    if (type.name === 'paragraph' || type.name === 'hardBreak') {
      runs.push({ what: 'break', words: '' });
      return;
    }
    const link = marks.find((mark) => mark.type.name === 'link')?.attrs;
    const target = [link?.href, link?.target, link?.anchor, link?.title];
    const looks = marks.map((mark) => mark.type.name).filter((name) => !SPELLING_MARKS.has(name));
    const shown = Object.entries(attrs).filter(
      ([name]) => !isRepresentationAttribute(type.name, name),
    );
    const what = JSON.stringify([type.name, target, looks, shown]);
    const last = runs.at(-1);
    if (text && last?.what === what) last.words += text;
    else runs.push({ what, words: text });
  });
  const end = runs.findLastIndex(({ what }) => what !== 'break') + 1;
  return JSON.stringify(runs.slice(0, end));
}

export function rectOfPastedCells(state: EditorState, rows: readonly Fragment[]): TableRect | null {
  if (!isInTable(state)) return null;
  const rect = selectedRect(state);
  const top = rect.bottom - rows.length;
  const left = rect.right - rows[0].childCount;
  if (top < 0 || left < 0) return null;
  const areStillThere = rows.every((row, y) =>
    row.content.every((cell, x) => {
      const pos = rect.map.map[(top + y) * rect.map.width + left + x];
      return contentOf(rect.table.nodeAt(pos)) === contentOf(cell);
    }),
  );
  return areStillThere ? { ...rect, top, left } : null;
}

export const PastedCells = Extension.create({
  name: 'pastedCells',
  addProseMirrorPlugins() {
    return [
      new Plugin<readonly Fragment[] | null>({
        key: pastedCellsKey,
        state: {
          init: () => null,
          apply(tr, cells) {
            const pasted = tr.getMeta(pastedCellsKey);
            if (pasted !== undefined) return pasted;
            if (!cells || bringsSomebodyElsesChange(tr)) return cells;
            if (tr.getMeta('appendedTransaction')?.getMeta(pastedCellsKey)) return cells;
            return tr.selectionSet || tr.docChanged || tr.storedMarksSet ? null : cells;
          },
        },
        props: {
          handleDOMEvents: {
            pointerdown(view) {
              if (pastedCellsKey.getState(view.state)) {
                view.dispatch(view.state.tr.setMeta(pastedCellsKey, null));
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});
