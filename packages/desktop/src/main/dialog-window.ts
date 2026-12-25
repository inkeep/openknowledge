export interface DialogWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  readonly webContents: {
    isCrashed(): boolean;
    isLoading(): boolean;
  };
}

function pageAnswers(window: DialogWindow): boolean {
  return (
    !window.isDestroyed() && !window.webContents.isCrashed() && !window.webContents.isLoading()
  );
}

export function windowInSight<W extends DialogWindow>(lastUsedFirst: readonly W[]): W | undefined {
  return lastUsedFirst.find(
    (window) => pageAnswers(window) && window.isVisible() && !window.isMinimized(),
  );
}

export function windowToBringForward<W extends DialogWindow>(
  lastUsedFirst: readonly W[],
): W | undefined {
  return windowInSight(lastUsedFirst) ?? lastUsedFirst.find(pageAnswers);
}
