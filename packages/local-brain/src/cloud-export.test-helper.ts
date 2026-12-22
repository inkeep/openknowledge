import type { BrainImportBatch } from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { type ExportLocalBrainOptions, exportLocalBrainForCloud } from './cloud-export.ts';

export function collectCloudExport(options: ExportLocalBrainOptions) {
  return exportLocalBrainForCloud(options, {
    writeBatch: async (batch: BrainImportBatch) => batch,
    writeBytes: async (bytes) => bytes,
  });
}
