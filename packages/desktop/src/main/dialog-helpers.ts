import { stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core/constants/native-menu-labels';
import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from 'electron';
import { getLogger } from './desktop-logger.ts';
import { type ErrorDialogHost, showErrorDialog } from './error-dialog.ts';
import type { MenuTranslator } from './menu-translator.ts';

interface DialogLike extends ErrorDialogHost {
  showOpenDialog(opts: OpenDialogOptions): Promise<OpenDialogReturnValue>;
  showOpenDialog(parent: BrowserWindow, opts: OpenDialogOptions): Promise<OpenDialogReturnValue>;
}

const NO_SELECTION_COPY = {
  folder: {
    title: 'Couldn\u2019t open that folder',
    body: 'The folder picker closed without choosing a folder. Try again, and select the folder in the list instead of typing its path.',
  },
  file: {
    title: 'Couldn\u2019t open that file',
    body: 'The file picker closed without choosing a file. Try again, and select the file in the list instead of typing its path.',
  },
} as const;

function unusablePickShape(picked: string | undefined): 'none' | 'empty' | 'relative' | null {
  if (picked === undefined) return 'none';
  if (picked.length === 0) return 'empty';
  if (!isAbsolute(picked)) return 'relative';
  return null;
}

export interface LastPickedFrom {
  read(): string | null;
  write(folder: string): void;
}

const START_FOLDER_WAIT_MS = 1_000;

let startFolderLookPending = false;

async function folderStillThere(folder: string | null): Promise<string | undefined> {
  if (folder === null || startFolderLookPending) return undefined;
  startFolderLookPending = true;
  const look = stat(folder)
    .catch(() => null)
    .finally(() => {
      startFolderLookPending = false;
    });
  const timeLimit = Promise.withResolvers<null>();
  const timer = setTimeout(() => timeLimit.resolve(null), START_FOLDER_WAIT_MS);
  const found = await Promise.race([look, timeLimit.promise]);
  clearTimeout(timer);
  return found?.isDirectory() ? folder : undefined;
}

async function runPicker(
  dialogModule: DialogLike,
  target: keyof typeof NO_SELECTION_COPY,
  pickerOptions: OpenDialogOptions,
  opts: PromptForPickerOpts,
  parent?: BrowserWindow,
): Promise<string | null> {
  const log = getLogger('dialog');
  const defaultPath = opts.defaultPath ?? (await folderStillThere(opts.lastPickedFrom.read()));
  const options = { ...pickerOptions, ...(defaultPath === undefined ? {} : { defaultPath }) };
  let result: Awaited<ReturnType<DialogLike['showOpenDialog']>>;
  try {
    result = await (parent === undefined
      ? dialogModule.showOpenDialog(options)
      : dialogModule.showOpenDialog(parent, options));
  } catch (err) {
    log.error({ outcome: 'failed', target, err }, 'picker failed to open');
    throw err;
  }
  if (result.canceled) {
    log.info({ outcome: 'canceled', target }, 'picker closed');
    return null;
  }
  const picked = result.filePaths[0];
  const unusable = unusablePickShape(picked);
  if (unusable !== null) {
    log.warn(
      { outcome: 'no-selection', target, shape: unusable, count: result.filePaths.length },
      'picker returned no usable path',
    );
    const copy = NO_SELECTION_COPY[target];
    void showErrorDialog(dialogModule, opts.errorParent(), copy.title, copy.body);
    return null;
  }
  opts.lastPickedFrom.write(dirname(picked));
  return picked;
}

interface PromptForPickerOpts {
  defaultPath?: string;
  errorParent: () => BrowserWindow | null;
  lastPickedFrom: LastPickedFrom;
}

interface PromptForFolderOpts extends PromptForPickerOpts {
  translate: MenuTranslator;
}

export function resolvePickedPathForIndex(raw: string, callIndex: number): string | null {
  const sequence = raw.split('\x1f').filter((s) => s.length > 0);
  if (sequence.length === 0) return null;
  const idx = Math.min(callIndex, sequence.length - 1);
  return sequence[idx] ?? null;
}

let testPickedPathCallIndex = 0;

function readTestPickedPath(): string | null {
  if (process.env.OK_DESKTOP_E2E_SMOKE !== '1') return null;
  const raw = process.env.OK_DESKTOP_TEST_PICKED_PATH;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const resolved = resolvePickedPathForIndex(raw, testPickedPathCallIndex);
  if (resolved === null) return null;
  testPickedPathCallIndex += 1;
  return resolved;
}

export async function promptForExistingFolder(
  dialogModule: DialogLike,
  opts: PromptForFolderOpts,
  parent?: BrowserWindow,
): Promise<string | null> {
  const testSeam = readTestPickedPath();
  if (testSeam !== null) return testSeam;
  return runPicker(
    dialogModule,
    'folder',
    {
      title: opts.translate(NATIVE_MENU_LABELS.chooseFolder),
      properties: ['openDirectory', 'createDirectory', 'showHiddenFiles'],
    },
    opts,
    parent,
  );
}

export async function promptForExistingMarkdownFile(
  dialogModule: DialogLike,
  opts: PromptForPickerOpts,
): Promise<string | null> {
  const testSeam = readTestPickedPath();
  if (testSeam !== null) return testSeam;
  return runPicker(
    dialogModule,
    'file',
    {
      properties: ['openFile'],
      filters: [{ name: 'Markdown', extensions: ['md', 'mdx'] }],
    },
    opts,
  );
}
