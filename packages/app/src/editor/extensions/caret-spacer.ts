export const CARET_SPACER_CLASS = 'ProseMirror-separator';

export function createCaretSpacer(): HTMLElement {
  const spacer = document.createElement('img');
  spacer.className = CARET_SPACER_CLASS;
  spacer.setAttribute('alt', '');
  return spacer;
}
