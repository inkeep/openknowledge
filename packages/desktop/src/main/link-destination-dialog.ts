import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core/constants/native-menu-labels';
import type { BrowserWindow, Dialog, MessageBoxOptions } from 'electron';
import { getLogger } from './desktop-logger.ts';
import type { MenuTranslator } from './menu-translator.ts';
import { LONGEST_SHOWN_LOCATION, shownInDialog } from './native-dialog-text.ts';
import type { FileOrFolderLink, LinkLocation } from './url-scheme.ts';

export interface TrustedComputers {
  readonly names: () => readonly string[];
  readonly canRemember: () => boolean;
  readonly remember: (name: string) => Promise<void>;
}

interface LinkDestinationPromptDeps {
  readonly dialog: Pick<Dialog, 'showMessageBox'>;
  readonly translate: () => MenuTranslator;
  readonly parent: () => BrowserWindow | null;
  readonly productName: string;
  readonly trustedComputers: TrustedComputers;
}

const LONGEST_SHOWN_COMPUTER_NAME = 253;
const LONGEST_SHOWN_NAME = 120;

function locationOf(link: FileOrFolderLink): string {
  return link.kind === 'file' ? link.path : link.folder;
}

function lastSegment(location: string): string {
  return (
    location
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? location
  );
}

export function sameComputer(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function promptOptions(
  link: FileOrFolderLink,
  location: LinkLocation,
  translate: MenuTranslator,
  offerToRemember: boolean,
): MessageBoxOptions {
  const folder = link.kind === 'folder';
  const name = shownInDialog(lastSegment(locationOf(link)), LONGEST_SHOWN_NAME);
  const buttons = [
    translate(
      folder
        ? NATIVE_MENU_LABELS.linkDestinationOpenFolder
        : NATIVE_MENU_LABELS.linkDestinationOpenFile,
    ),
    translate(NATIVE_MENU_LABELS.linkDestinationCancel),
  ];
  const detail = shownInDialog(locationOf(link), LONGEST_SHOWN_LOCATION);
  if (location.kind === 'unrecognized') {
    return {
      message: translate(
        folder
          ? NATIVE_MENU_LABELS.linkDestinationUnrecognizedFolderMessage
          : NATIVE_MENU_LABELS.linkDestinationUnrecognizedFileMessage,
        { name },
      ),
      detail,
      buttons,
    };
  }
  const host = shownInDialog(location.name, LONGEST_SHOWN_COMPUTER_NAME);
  return {
    message: translate(
      folder
        ? NATIVE_MENU_LABELS.linkDestinationFolderMessage
        : NATIVE_MENU_LABELS.linkDestinationFileMessage,
      { name, host },
    ),
    detail,
    buttons,
    ...(offerToRemember
      ? {
          checkboxLabel: translate(NATIVE_MENU_LABELS.linkDestinationAlwaysOpen, { host }),
          checkboxChecked: false,
        }
      : {}),
  };
}

export function createLinkDestinationPrompt(
  deps: LinkDestinationPromptDeps,
): (link: FileOrFolderLink, location: LinkLocation) => Promise<boolean> {
  const { trustedComputers } = deps;
  return async (link, location) => {
    if (
      location.kind === 'computer' &&
      trustedComputers.names().some((trusted) => sameComputer(trusted, location.name))
    )
      return true;
    const offerToRemember = location.kind === 'computer' && trustedComputers.canRemember();
    const options: MessageBoxOptions = {
      type: 'info',
      title: deps.productName,
      ...promptOptions(link, location, deps.translate(), offerToRemember),
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const parent = deps.parent();
    const { response, checkboxChecked } =
      parent === null
        ? await deps.dialog.showMessageBox(options)
        : await deps.dialog.showMessageBox(parent, options);
    const approved = response === 0;
    if (approved && offerToRemember && checkboxChecked && location.kind === 'computer') {
      void trustedComputers.remember(location.name).catch((err: unknown) => {
        getLogger('personal-settings').warn(
          { setting: 'links.trustedComputers', err },
          'settings write failed',
        );
      });
    }
    return approved;
  };
}
