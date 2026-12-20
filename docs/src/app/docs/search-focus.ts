export const searchTrigger = 'button[data-search-full], button[data-search]';

export function focusedElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}

function isRendered(element: HTMLElement, options?: CheckVisibilityOptions) {
  if (typeof element.checkVisibility !== 'function') {
    return (
      element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible'
    );
  }
  return element.checkVisibility(options);
}

function canRestoreFocus(element: HTMLElement) {
  return (
    isRendered(element, { checkOpacity: true, checkVisibilityCSS: true }) &&
    !element.closest('[inert], [aria-hidden="true"]') &&
    !element.matches(':disabled')
  );
}

export function focusOpener(opener: HTMLElement | null, ask: HTMLButtonElement | null) {
  for (const target of [opener, ...document.querySelectorAll<HTMLElement>(searchTrigger), ask]) {
    if (target && canRestoreFocus(target)) {
      target.focus({ preventScroll: true });
      if (focusedElement() === target) return;
    }
  }
}

const sidebarToggle = 'button[data-collapsed]';

export function keepSidebarToggleFocus(event: MouseEvent) {
  if (!(event.target instanceof Element)) return;
  const toggle = event.target.closest<HTMLButtonElement>(sidebarToggle);
  if (!toggle) return;
  requestAnimationFrame(() => {
    const focus = focusedElement();
    if ((focus && focus !== toggle) || isRendered(toggle, { checkVisibilityCSS: true })) return;
    for (const other of document.querySelectorAll<HTMLButtonElement>(sidebarToggle)) {
      if (other !== toggle && isRendered(other, { checkVisibilityCSS: true })) {
        other.focus({ preventScroll: true });
        return;
      }
    }
  });
}

function widgetDialog() {
  for (const host of document.querySelectorAll('inkeep-portal > [id^="inkeep-shadow"]')) {
    const dialog = host.shadowRoot?.querySelector<HTMLElement>('[role="dialog"]');
    if (dialog) return dialog;
  }
  return null;
}

export function isComposing(event: KeyboardEvent) {
  // oxlint-disable-next-line typescript/no-deprecated -- IME events may carry 229 with isComposing false
  return event.isComposing || event.keyCode === 229;
}

function protectComposition(event: KeyboardEvent) {
  if (event.key === 'Escape' && isComposing(event)) {
    event.stopImmediatePropagation();
  }
}

export function manageDialogFocus() {
  window.addEventListener('keydown', protectComposition, true);
  const frame = requestAnimationFrame(() => {
    const dialog = widgetDialog();
    if (!dialog) return;
    dialog.setAttribute('aria-label', 'Search and Ask AI');
    dialog.querySelector('input[role="combobox"]')?.setAttribute('aria-label', 'Search docs');
    for (const close of dialog.querySelectorAll('[data-part="modal__close"]')) {
      close.setAttribute('aria-label', 'Close');
    }
    const field = dialog.querySelector<HTMLTextAreaElement>('textarea:disabled');
    if (field && isRendered(field) && !dialog.contains(focusedElement())) {
      const buttons = dialog.querySelectorAll<HTMLButtonElement>('button:enabled');
      Array.from(buttons)
        .find((button) => isRendered(button, { checkVisibilityCSS: true }))
        ?.focus({ preventScroll: true });
    }
  });
  return () => {
    window.removeEventListener('keydown', protectComposition, true);
    cancelAnimationFrame(frame);
  };
}

export function afterDialogTeardown(done: () => void) {
  const dialog = widgetDialog();
  let frame: number;
  let timer: number;
  const observer = new MutationObserver(check);
  function check() {
    if (dialog?.isConnected) return;
    observer.disconnect();
    frame = requestAnimationFrame(() => {
      timer = window.setTimeout(done, 0);
    });
  }
  if (dialog) observer.observe(dialog.getRootNode(), { childList: true, subtree: true });
  check();
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
}
