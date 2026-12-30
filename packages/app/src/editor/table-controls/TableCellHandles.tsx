import { autoUpdate, computePosition, offset } from '@floating-ui/dom';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { NodeType } from '@tiptap/pm/model';
import { TextSelection, type Transaction } from '@tiptap/pm/state';
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  CellSelection,
  columnIsHeader,
  deleteColumn,
  type Rect,
  selectedRect,
  TableMap,
  type TableRect,
  tableNodeTypes,
  toggleHeader,
} from '@tiptap/pm/tables';
import type { Editor } from '@tiptap/react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Columns3,
  Ellipsis,
  EllipsisVertical,
  Grid2x2X,
  type LucideIcon,
  TableProperties,
  Trash2,
} from 'lucide-react';
import {
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { matchesPrimaryModifier, shortcutKey } from '@/lib/keyboard-shortcuts';
import { cn } from '@/lib/utils';
import { putCursorInNewCells } from '../extensions/table-insert-commands';
import { findOwnsSelection } from '../find-replace/tiptap-find-replace-extension';
import { dispatchAsOwnUndoStep } from '../undo-isolation';
import { isRenderedElement } from '../utils/rendered-element.ts';
import { handleAnchorCellPos, selectTableAxis } from './table-axis-selection';
import { useTableDragReorder } from './useTableDragReorder';

type Axis = 'column' | 'row';

interface ActiveCell {
  columnAnchor: HTMLTableCellElement;
  rowAnchor: HTMLTableCellElement;
  isFirstColumn: boolean;
  isFirstRow: boolean;
}

interface MenuItem {
  id: string;
  label: MessageDescriptor;
  icon: LucideIcon;
  run: (editor: Editor) => void;
  separatorBefore?: boolean;
}

function headerTypeOf({ table }: TableRect): NodeType | null {
  const { header_cell: header } = tableNodeTypes(table.type.schema);
  return table.child(0).children.every(({ type }) => type === header) ? header : null;
}

function setCellTypes(tr: Transaction, row: number, type: NodeType, first = 0): void {
  tr.doc.nodeAt(row)?.forEach((cell, offset, index) => {
    if (index >= first) tr.setNodeMarkup(row + 1 + offset, type, cell.attrs);
  });
}

function insertWithCursor(insert: typeof addRowBefore, edge: keyof Rect) {
  return ({ state, view }: Editor) => {
    insert(state, (tr) => {
      const rect = selectedRect(state);
      const axis = edge === 'top' || edge === 'bottom' ? 'row' : 'column';
      const header = edge === 'top' && rect.top === 0 ? headerTypeOf(rect) : null;
      if (header) {
        const { tableStart, table, map } = rect;
        const isHeaderColumn = map.height > 1 && columnIsHeader(map, table, 0);
        const oldHeader = tableStart + tr.doc.resolve(tableStart).parent.child(0).nodeSize;
        setCellTypes(tr, tableStart, header);
        setCellTypes(tr, oldHeader, tableNodeTypes(state.schema).cell, isHeaderColumn ? 1 : 0);
      }
      dispatchAsOwnUndoStep(view, putCursorInNewCells(tr, rect.tableStart, axis, rect[edge]));
      view.focus();
    });
  };
}

function withCursorInHeading(command: typeof deleteColumn) {
  return ({ state, view }: Editor) => {
    command(state, (tr) => {
      const { tableStart, left } = selectedRect(state);
      const { map, width } = TableMap.get(tr.doc.resolve(tableStart).parent);
      const heading = tr.doc.resolve(tableStart + map[Math.min(left, width - 1)] + 1);
      tr.setSelection(TextSelection.near(heading)).scrollIntoView();
      dispatchAsOwnUndoStep(view, tr);
    });
    view.focus();
  };
}

function columnItems(showHeaderToggle: boolean): MenuItem[] {
  return [
    ...(showHeaderToggle
      ? [
          {
            id: 'toggle-header-column',
            label: msg`Toggle header column`,
            icon: Columns3,
            run: withCursorInHeading(toggleHeader('column')),
          },
        ]
      : []),
    {
      id: 'insert-column-left',
      label: msg`Insert column left`,
      icon: ArrowLeft,
      run: insertWithCursor(addColumnBefore, 'left'),
    },
    {
      id: 'insert-column-right',
      label: msg`Insert column right`,
      icon: ArrowRight,
      run: insertWithCursor(addColumnAfter, 'right'),
    },
    {
      id: 'delete-column',
      label: msg`Delete column`,
      icon: Trash2,
      separatorBefore: true,
      run: withCursorInHeading(deleteColumn),
    },
    {
      id: 'delete-table',
      label: msg`Delete table`,
      icon: Grid2x2X,
      run: (e) => e.chain().focus().deleteTable().run(),
    },
  ];
}

function rowItems(showHeaderToggle: boolean): MenuItem[] {
  return [
    ...(showHeaderToggle
      ? [
          {
            id: 'toggle-header-row',
            label: msg`Toggle header row`,
            icon: TableProperties,
            run: withCursorInHeading(toggleHeader('row')),
          },
        ]
      : []),
    {
      id: 'insert-row-above',
      label: msg`Insert row above`,
      icon: ArrowUp,
      run: insertWithCursor(addRowBefore, 'top'),
    },
    {
      id: 'insert-row-below',
      label: msg`Insert row below`,
      icon: ArrowDown,
      run: insertWithCursor(addRowAfter, 'bottom'),
    },
    {
      id: 'delete-row',
      label: msg`Delete row`,
      icon: Trash2,
      separatorBefore: true,
      run: (e) => e.chain().focus().deleteRow().run(),
    },
    {
      id: 'delete-table',
      label: msg`Delete table`,
      icon: Grid2x2X,
      run: (e) => e.chain().focus().deleteTable().run(),
    },
  ];
}

function computeActiveCell(editor: Editor): ActiveCell | null {
  if (!editor.isEditable) return null;
  if (findOwnsSelection(editor.state)) return null;

  const { state, view } = editor;
  let cellPos = handleAnchorCellPos(state.selection) ?? -1;
  if (cellPos < 0) {
    const $from = state.selection.$from;
    for (let depth = $from.depth; depth > 0; depth--) {
      const role = $from.node(depth).type.spec.tableRole;
      if (role === 'cell' || role === 'header_cell') {
        cellPos = $from.before(depth);
        break;
      }
    }
  }
  if (cellPos < 0) return null;

  const cellDOM = view.nodeDOM(cellPos);
  if (!(cellDOM instanceof HTMLTableCellElement)) return null;
  const table = cellDOM.closest('table');
  const tr = cellDOM.closest('tr');
  const inEditor = cellDOM.closest('.ProseMirror');
  if (!table || !tr || !inEditor) return null;

  const rowIndex = Array.prototype.indexOf.call(table.rows, tr);
  const colIndex = cellDOM.cellIndex;
  const columnAnchor = table.rows[0]?.cells[colIndex];
  const rowAnchor = table.rows[rowIndex]?.cells[0];
  if (!columnAnchor || !rowAnchor) return null;

  return {
    columnAnchor,
    rowAnchor,
    isFirstColumn: colIndex === 0,
    isFirstRow: rowIndex === 0,
  };
}

function handCopyOrCutToPage(
  editor: Editor,
  event: ReactKeyboardEvent<HTMLElement>,
  closeMenu: () => void,
): void {
  if (!matchesPrimaryModifier(event) || event.altKey || event.shiftKey) return;
  const key = shortcutKey(event);
  if (key !== 'c' && key !== 'x') return;
  if (!(editor.state.selection instanceof CellSelection)) return;
  const focused = document.activeElement;
  const returnFocus = () => {
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  };
  editor.view.focus();
  if (key === 'c') editor.view.dom.addEventListener('copy', returnFocus, { once: true });
  else editor.view.dom.addEventListener('cut', closeMenu, { once: true });
}

function CellHandle({
  editor,
  anchor,
  axis,
  items,
}: {
  editor: Editor;
  anchor: HTMLTableCellElement;
  axis: Axis;
  items: MenuItem[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [menuHasLeft, setMenuHasLeft] = useState(true);
  const openAtPress = useRef(false);
  const showMenu = (show: boolean) => {
    if (show) setMenuHasLeft(false);
    setOpen(show);
  };
  const drag = useTableDragReorder({
    editor,
    axis,
    anchor,
    onClickGesture: () => {
      selectTableAxis(editor, anchor, axis);
      showMenu(!openAtPress.current);
    },
  });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const placement = axis === 'column' ? 'top' : 'left';
    const overlap = axis === 'column' ? -14 : -6;
    const disclosures: HTMLDetailsElement[] = [];
    for (let ancestor: Element | null = anchor; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor instanceof HTMLDetailsElement) disclosures.push(ancestor);
    }
    const updateVisibility = () => {
      el.style.visibility = isRenderedElement(anchor) ? '' : 'hidden';
    };
    const update = () => {
      updateVisibility();
      void computePosition(anchor, el, {
        strategy: 'absolute',
        placement,
        middleware: [offset(overlap)],
      })
        .then(({ x, y }) => {
          el.style.left = `${x}px`;
          el.style.top = `${y}px`;
          el.style.opacity = '1';
        })
        .catch(() => {});
    };
    let frame = 0;
    const cleanupAutoUpdate = autoUpdate(anchor, el, () => {
      update();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    });
    disclosures.forEach((disclosure) => {
      disclosure.addEventListener('toggle', update);
    });
    return () => {
      cleanupAutoUpdate();
      cancelAnimationFrame(frame);
      disclosures.forEach((disclosure) => {
        disclosure.removeEventListener('toggle', update);
      });
    };
  }, [anchor, axis]);

  const HandleIcon = axis === 'column' ? Ellipsis : EllipsisVertical;

  return (
    <>
      <div
        ref={ref}
        data-testid="table-cell-handle"
        data-has-menu={menuHasLeft ? undefined : ''}
        className="pointer-events-none absolute left-0 top-0 z-10 opacity-0"
      >
        <DropdownMenu
          open={open}
          onOpenChange={(next) => {
            if (drag.shouldAllowOpen(next)) showMenu(next);
          }}
          onOpenChangeComplete={(isOpen) => setMenuHasLeft(!isOpen)}
        >
          <DropdownMenuTrigger
            render={
              <Button
                variant="secondary"
                onPointerDown={(event) => {
                  openAtPress.current = open;
                  drag.onPointerDown(event);
                }}
                onKeyDown={(event) => handCopyOrCutToPage(editor, event, () => setOpen(false))}
                className={cn(
                  'pointer-events-auto relative cursor-grab touch-none rounded-full bg-foreground/10 p-0 text-foreground/70 before:absolute before:-inset-[6px] before:bottom-0 before:content-[""] hover:bg-foreground/15 hover:text-foreground dark:bg-foreground/20 dark:text-foreground/90 dark:hover:bg-foreground/25 dark:hover:text-foreground',
                  axis === 'column'
                    ? 'h-3 w-7'
                    : 'h-7 w-3 before:right-0 pointer-coarse:before:-left-[12px]',
                )}
                aria-label={axis === 'column' ? t`Column options` : t`Row options`}
              />
            }
          >
            <HandleIcon className="size-3.5" aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align={axis === 'column' ? 'center' : 'start'}
            side={axis === 'column' ? 'bottom' : 'right'}
            className="w-auto min-w-44 whitespace-nowrap"
            onKeyDown={(event) => handCopyOrCutToPage(editor, event, () => setOpen(false))}
          >
            {items.map((item) => (
              <Fragment key={item.id}>
                {item.separatorBefore && <DropdownMenuSeparator />}
                <DropdownMenuItem onClick={() => item.run(editor)}>
                  <item.icon aria-hidden />
                  {t(item.label)}
                </DropdownMenuItem>
              </Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {drag.indicator && (
        <div
          aria-hidden
          className="pointer-events-none fixed z-50 bg-primary"
          style={{
            left: drag.indicator.rect.left,
            top: drag.indicator.rect.top,
            width: drag.indicator.rect.width,
            height: drag.indicator.rect.height,
          }}
        />
      )}
    </>
  );
}

export function TableCellHandles({ editor }: { editor: Editor }) {
  const [active, setActive] = useState<ActiveCell | null>(null);

  useEffect(() => {
    const update = () =>
      setActive((prev) => {
        const next = computeActiveCell(editor);
        if (
          prev &&
          next &&
          prev.columnAnchor === next.columnAnchor &&
          prev.rowAnchor === next.rowAnchor
        ) {
          return prev;
        }
        return next;
      });
    update();
    editor.on('transaction', update);
    editor.on('update', update);
    return () => {
      editor.off('transaction', update);
      editor.off('update', update);
    };
  }, [editor]);

  if (!active) return null;

  return (
    <div className="ok-table-cell-handle-layer">
      <CellHandle
        editor={editor}
        anchor={active.columnAnchor}
        axis="column"
        items={columnItems(active.isFirstColumn)}
      />
      <CellHandle
        editor={editor}
        anchor={active.rowAnchor}
        axis="row"
        items={rowItems(active.isFirstRow)}
      />
    </div>
  );
}
