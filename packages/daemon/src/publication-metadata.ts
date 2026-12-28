import * as nativeConfig from '@inkeep/openknowledge-native-config';
import { messageOf } from './error-message.ts';
import type { DaemonLogger } from './logger.ts';

const warned = new WeakSet<Pick<DaemonLogger, 'warn'>>();

export function preserveFileMetadata(
  source: string,
  destination: string,
  sourceInode: string | null,
  destinationInode: string | null,
  logger: Pick<DaemonLogger, 'warn'>,
): void {
  try {
    const { copyFileMetadata } = nativeConfig;
    if (typeof copyFileMetadata !== 'function') throw new Error('Native metadata copy unavailable');
    if (sourceInode === null || destinationInode === null)
      throw new Error('Missing file identity for metadata copy');
    copyFileMetadata(source, destination, sourceInode, destinationInode);
  } catch (error) {
    if (warned.has(logger)) return;
    warned.add(logger);
    logger.warn({ error: messageOf(error) }, 'Could not preserve all file metadata while saving');
  }
}
