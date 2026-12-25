import { SingleFileNotFoundError } from '@inkeep/openknowledge-server';
import type { BrowserWindow } from 'electron';
import { type ErrorDialogHost, showErrorDialog } from './error-dialog.ts';
import { LONGEST_SHOWN_LOCATION, shownInDialog } from './native-dialog-text.ts';

const LONGEST_SHOWN_REASON = 1_000;

interface FileRefusalDialogDeps {
  readonly dialog: ErrorDialogHost;
  readonly parent: () => BrowserWindow | null;
  readonly platform: NodeJS.Platform;
}

export function createFileRefusalDialog(
  deps: FileRefusalDialogDeps,
): (path: string, reason: string, cause: unknown) => void {
  return (path, reason, cause) => {
    const attachedType =
      deps.platform === 'darwin' && cause instanceof SingleFileNotFoundError ? 'info' : 'error';
    void showErrorDialog(
      deps.dialog,
      deps.parent(),
      'Cannot open this file',
      `${shownInDialog(path, LONGEST_SHOWN_LOCATION)}\n\n${shownInDialog(reason, LONGEST_SHOWN_REASON)}`,
      { attachedType },
    );
  };
}
