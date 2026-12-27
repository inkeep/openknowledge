import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core/constants/native-menu-labels';
import type { BrowserWindow, Dialog } from 'electron';
import type { AppWindowId } from '../app-windows/registry.ts';
import { type LastPickedFrom, promptForExistingFolder } from '../dialog-helpers.ts';
import type { MenuTranslator } from '../menu-translator.ts';

export interface DialogParentDeps<W> {
  readonly showing: (brainUrl: string) => readonly AppWindowId[];
  readonly bringToFront: (window: AppWindowId) => void;
  readonly windowOf: (window: AppWindowId) => W | undefined;
}

export function dialogParentFor<W extends { isDestroyed(): boolean }>(
  deps: DialogParentDeps<W>,
): (brainUrl: string) => W | null {
  return (brainUrl) => {
    const [shown] = deps.showing(brainUrl);
    if (shown === undefined) return null;
    deps.bringToFront(shown);
    const win = deps.windowOf(shown);
    return win === undefined || win.isDestroyed() ? null : win;
  };
}

export function createCloudFolderDialogs(deps: {
  readonly dialog: Pick<Dialog, 'showOpenDialog' | 'showMessageBox'>;
  readonly showWindowFor: (brainUrl: string) => BrowserWindow | null;
  readonly translate: () => MenuTranslator;
  readonly folderAnswered: (folder: string) => Promise<void>;
  readonly lastPickedFrom: LastPickedFrom;
}) {
  return {
    promptFolder: async (input: { readonly projectUrl: string; readonly defaultPath?: string }) => {
      const parent = deps.showWindowFor(input.projectUrl);
      if (parent === null || parent.isDestroyed()) return null;
      const picked = await promptForExistingFolder(
        deps.dialog,
        {
          ...(input.defaultPath === undefined ? {} : { defaultPath: input.defaultPath }),
          errorParent: () => parent,
          translate: deps.translate(),
          lastPickedFrom: deps.lastPickedFrom,
        },
        parent,
      );
      if (picked !== null) await deps.folderAnswered(picked);
      return parent.isDestroyed() ? null : picked;
    },
    confirmSeedFolder: confirmCloudSeedFolder,
  };

  async function confirmCloudSeedFolder({
    projectUrl: brainUrl,
    folder,
    projectName: brainName,
  }: {
    projectUrl: string;
    folder: string;
    projectName: string;
  }): Promise<boolean> {
    const parent = deps.showWindowFor(brainUrl);
    if (parent === null || parent.isDestroyed()) return false;
    const translate = deps.translate();
    const { response } = await deps.dialog.showMessageBox(parent, {
      type: 'warning',
      title: translate(NATIVE_MENU_LABELS.uploadFolderTitle),
      message: translate(NATIVE_MENU_LABELS.uploadFolderMessage, { brainName }),
      detail: translate(NATIVE_MENU_LABELS.uploadFolderDetail, { folder }),
      buttons: [
        translate(NATIVE_MENU_LABELS.uploadFolderConfirm),
        translate(NATIVE_MENU_LABELS.uploadFolderCancel),
      ],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    return response === 0;
  }
}
