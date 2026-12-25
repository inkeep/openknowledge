import type { FolderBindingManager } from '@inkeep/openknowledge-daemon/bindings';
import type { DesktopLogger } from '../desktop-logger.ts';

export async function folderAnswered(
  folder: string,
  deps: {
    readonly folderBindings: Pick<FolderBindingManager, 'preflightFolder'> | null;
    readonly logger: Pick<DesktopLogger, 'warn'>;
  },
): Promise<void> {
  try {
    await deps.folderBindings?.preflightFolder(folder);
  } catch (err) {
    deps.logger.warn(
      { event: 'desktop-cloud-folder-answer-unknown', err },
      'the background process could not say whether a folder can be read yet; the request for the folder goes on and gets its own answer',
    );
  }
}
