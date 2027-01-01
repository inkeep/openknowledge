function copiedFrom(content: HTMLElement): DataTransfer {
  const offered = new DataTransfer();
  const copy = new ClipboardEvent('copy', { clipboardData: offered, cancelable: true });
  content.dispatchEvent(copy);
  return copy.clipboardData ?? offered;
}

function handOn(copied: DataTransfer, clipboard: DataTransfer): void {
  for (const type of copied.types) clipboard.setData(type, copied.getData(type));
}

export function copyThroughEditor(content: HTMLElement, clipboard: DataTransfer): void {
  handOn(copiedFrom(content), clipboard);
}

export function copyClickedItem(content: HTMLElement, clipboard: DataTransfer): boolean {
  const copied = copiedFrom(content);
  if (copied.getData('text/plain') === '') return false;
  handOn(copied, clipboard);
  return true;
}
