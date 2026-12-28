import type { MermaidWysiwygEditor } from '@visimer/core';
import type { MermaidCanvasView } from '@visimer/dom';

const REDRAW_DELAY_MS = 150;
const TASK_TAG = /^(active|done|crit|milestone|vert)$/;

function fitNames(svg: SVGSVGElement) {
  const box = svg.viewBox.baseVal;
  let left = box.x;
  let right = box.x + box.width;
  for (const name of svg.querySelectorAll<SVGTextElement>('text:not(.tick text)')) {
    const bounds = name.getBBox();
    left = Math.min(left, bounds.x);
    right = Math.max(right, bounds.x + bounds.width);
  }
  if (left < box.x || right > box.x + box.width) {
    box.x = Math.floor(left) - 4;
    box.width = Math.ceil(right) + 4 - box.x;
  }
}

function spaceDates(svg: SVGSVGElement) {
  for (const axis of svg.querySelectorAll('.grid')) {
    const dates = Array.from(axis.querySelectorAll<SVGTextElement>('.tick text'), (date) => ({
      date,
      box: date.getBoundingClientRect(),
    }));
    let right = -Infinity;
    for (const { date, box } of dates) {
      const fits = box.left >= right + 4;
      date.style.visibility = fits ? '' : 'hidden';
      if (fits) right = box.right;
    }
  }
}

export function fitGantt(svg: SVGSVGElement) {
  fitNames(svg);
  if (svg.dataset.columnWidth) spaceDates(svg);
}

// UPSTREAM(@visimer/dom@1.2.2): correlateGantt pairs tasks in source order with bars that Mermaid draws by start date.
function pairTasks(svg: SVGSVGElement, editor: MermaidWysiwygEditor) {
  const tasks = editor.result.gantt?.tasks ?? [];
  const bars = svg.querySelectorAll('rect.task');
  if (bars.length !== tasks.length) return;
  const names = svg.querySelectorAll('rect.task ~ text');
  let unnamed = 0;
  const drawn = tasks.map(({ entityId, name, meta }) => {
    const parts = meta.split(',').map((part) => part.trim());
    while (TASK_TAG.test(parts[0])) parts.shift();
    return { entityId, name, id: parts.length === 3 ? parts[0] : `task${++unnamed}` };
  });
  bars.forEach((bar, i) => {
    const sameId = drawn.filter(({ id }) => bar.id === `${svg.id}-${id}`);
    const own =
      sameId.length > 1
        ? sameId.filter(({ name }) => name === names[i].textContent.trim())
        : sameId;
    for (const part of [bar, names[i]]) {
      if (own.length === 1) part.setAttribute('data-mw-entity', own[0].entityId);
      else part.removeAttribute('data-mw-entity');
    }
  });
  const { selection } = editor;
  editor.clearSelection();
  editor.setSelection(selection);
}

export function ganttLayout(shell: HTMLElement, editor: MermaidWysiwygEditor) {
  let fitted: SVGSVGElement | undefined;
  let requestedWidth: number | undefined;
  function width() {
    const { gantt } = editor.result;
    if (!gantt) return undefined;
    return Math.min(
      shell.ownerDocument.documentElement.clientWidth,
      Math.max(380, shell.clientWidth),
    );
  }
  const drawing = () => shell.querySelector<SVGSVGElement>('.mw-svg-host > svg');
  function fitLabels() {
    const svg = drawing();
    if (!svg?.clientWidth || svg === fitted || !editor.result.gantt) return;
    fitted = svg;
    fitGantt(svg);
  }
  return {
    measure() {
      requestedWidth = width();
      return requestedWidth;
    },
    fitLabels,
    watch(view: MermaidCanvasView) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const followColumn = () => {
        const next = width();
        const drawnWidth = Number(drawing()?.dataset.columnWidth);
        if (!next || !shell.clientWidth || !(Math.abs(next - drawnWidth) >= 16)) return;
        if (shell.querySelector('.mw-inplace-editor')) {
          timer = setTimeout(followColumn, REDRAW_DELAY_MS);
        } else view.setMermaidConfig({});
      };
      const observer = new ResizeObserver(() => {
        clearTimeout(timer);
        fitLabels();
        timer = setTimeout(followColumn, REDRAW_DELAY_MS);
      });
      const refresh = () => {
        clearTimeout(timer);
        observer.disconnect();
        const svg = drawing();
        if (!svg || !editor.result.gantt) return;
        if (requestedWidth && svg.viewBox.baseVal.width === requestedWidth) {
          svg.dataset.columnWidth = String(requestedWidth);
        }
        pairTasks(svg, editor);
        fitLabels();
        observer.observe(shell);
      };
      refresh();
      const off = view.on('render', ({ ok }) => {
        if (ok) refresh();
      });
      return () => {
        off();
        clearTimeout(timer);
        observer.disconnect();
      };
    },
  };
}
