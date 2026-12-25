import { z } from 'zod';
import { type FileId, parseFileId } from './file-id.ts';

export const INCOMING_RENAME_OP_ID = 'ok:incoming-rename:v1';

export interface IncomingRename {
  readonly fromRelPath: string;
  readonly toRelPath: string;
  readonly inode: FileId | null;
  readonly fileBirth: string | null;
}

const IncomingRenameSchema = z.object({
  fromRelPath: z.string().min(1),
  toRelPath: z.string().min(1),
  inode: z.string().nullable().transform(parseFileId),
  fileBirth: z.string().nullable(),
});

export function encodeIncomingRename(rename: IncomingRename): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(rename));
}

export function decodeIncomingRename(bytes: Uint8Array): IncomingRename {
  return IncomingRenameSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
}
