interface InstallerWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isFocused(): boolean;
  hide(): void;
  show(): void;
}

export function createInstallerWindows(windows: () => readonly InstallerWindow[]) {
  let hidden: readonly InstallerWindow[] = [];

  return {
    hide(): void {
      hidden = windows()
        .filter((win) => !win.isDestroyed() && win.isVisible() && !win.isMinimized())
        .toSorted((a, b) => Number(a.isFocused()) - Number(b.isFocused()));
      for (const win of hidden) win.hide();
    },
    show(): void {
      const returning = hidden;
      hidden = [];
      for (const win of returning) if (!win.isDestroyed()) win.show();
    },
  };
}
