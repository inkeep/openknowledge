import * as z from 'zod';
import { isTextDocumentName } from '../../constants/upload.ts';
import { fileRouteOfName } from '../../file-route.ts';
import { responseUnion } from '../../public-api/response-union.ts';
import { warningsField } from '../../public-api/warnings.ts';
import { ProblemDetailsSchema, ProblemTypeSchema } from './_envelope.ts';
import { agentIdentityFields, summaryField } from './_shared.ts';
import { SummaryResponseFieldSchema } from './agent-write.ts';
import { RenameRewrittenDocSchema } from './asset-links.ts';
import { DocumentSchema } from './document-read.ts';
import { UploadedAssetSchema } from './uploads.ts';

export * from './asset-links.ts';

export const RenamedDocMappingSchema = z
  .object({
    fromPath: z
      .string()
      .min(1)
      .meta({ description: 'Full document path before the rename, including the file extension.' }),
    toPath: z
      .string()
      .min(1)
      .meta({ description: 'Full document path after the rename, including the file extension.' }),
  })
  .loose();
export type RenamedDocMapping = z.infer<typeof RenamedDocMappingSchema>;

export const RenamedAssetMappingSchema = z
  .object({
    fromPath: z.string().min(1),
    toPath: z.string().min(1),
  })
  .loose();
export type RenamedAssetMapping = z.infer<typeof RenamedAssetMappingSchema>;

export const EmptyRequestSchema = z.object({}).loose();
export type EmptyRequest = z.infer<typeof EmptyRequestSchema>;

export const CreatePageRequestSchema = z
  .object({
    path: z.string().min(1),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .loose();
export type CreatePageRequest = z.infer<typeof CreatePageRequestSchema>;

export const CreatePageSuccessSchema = z
  .object({
    documentPath: z.string().min(1).meta({
      description:
        'Path of the new document relative to the brain root, including the file extension.',
    }),
  })
  .loose();
export type CreatePageSuccess = z.infer<typeof CreatePageSuccessSchema>;

export const DOCUMENT_IMPORT_MAX_BYTES = 4 * 1024 * 1024;
export const DOCUMENT_IMPORT_MAX_BODY_BYTES =
  4 * Math.ceil(DOCUMENT_IMPORT_MAX_BYTES / 3) + 64 * 1024;

export function takesDocumentImport(name: string, size: number): boolean {
  return (
    (fileRouteOfName(name) === 'page' || isTextDocumentName(name)) &&
    size <= DOCUMENT_IMPORT_MAX_BYTES
  );
}

export const ImportedFileSchema = z
  .intersection(
    responseUnion(z.discriminatedUnion('kind', [DocumentSchema, UploadedAssetSchema]), {
      id: 'ImportedFileItem',
      description: 'The item created or reused by the import.',
    }),
    z.object({ warnings: warningsField }),
  )
  .meta({
    id: 'ImportedFile',
    description: 'The file created or reused at the assigned path.',
  });
export type ImportedFile = z.infer<typeof ImportedFileSchema>;

export const CreateFolderSuccessSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .meta({ description: 'Path of the new folder relative to the brain root.' }),
  })
  .loose();
export type CreateFolderSuccess = z.infer<typeof CreateFolderSuccessSchema>;

export const DuplicatePathSuccessSchema = z
  .object({
    kind: z.enum(['file', 'folder', 'asset']).meta({
      description: 'Type of item copied. `file` means a document.',
    }),
    path: z.string().min(1).meta({ description: 'Path of the copy relative to the brain root.' }),
    duplicatedPaths: z.array(z.string().min(1)).meta({
      description: 'Names of the new documents. Empty when you copy an asset.',
    }),
  })
  .loose();
export type DuplicatePathSuccess = z.infer<typeof DuplicatePathSuccessSchema>;

export const RenamePathRequestSchema = z
  .object({
    kind: z.enum(['file', 'folder', 'asset']).optional(),
    fromPath: z.string().min(1),
    toPath: z.string().min(1),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .loose();
export type RenamePathRequest = z.infer<typeof RenamePathRequestSchema>;

export const SKIPPED_LINK_PAGE_REASONS = [
  'unreadable',
  'changing',
  'too_large',
  'rewrite_failed',
] as const;
export type SkippedLinkPageReason = (typeof SKIPPED_LINK_PAGE_REASONS)[number];

export const LINKS_NOT_REWRITTEN_REASONS = [
  'too_many_linking_documents',
  'too_much_linking_text',
  'storage_full',
  'storage_refused',
  'access_refused',
  'failed',
] as const;
export type LinksNotRewrittenReason = (typeof LINKS_NOT_REWRITTEN_REASONS)[number];

const RewriteSkippedPageSchema = z
  .object({
    path: z.string().min(1).meta({
      description: 'Full path of the document left unchanged, including the file extension.',
    }),
    reason: z.enum(SKIPPED_LINK_PAGE_REASONS).meta({
      description:
        "Why OpenKnowledge skipped this document.\n\n- `unreadable` means OpenKnowledge couldn't read the document.\n- `changing` means the document kept changing during the move.\n- `too_large` means updating the links would exceed the page size limit.\n- `rewrite_failed` means the link update failed.",
    }),
  })
  .loose();

export const SkippedLinkPageSchema = RewriteSkippedPageSchema.extend({
  reason: z.enum(['unreadable', 'changing', 'too_large', 'conflict', 'rewrite_failed']).meta({
    description:
      "Why OpenKnowledge skipped this document.\n\n- `unreadable` means OpenKnowledge couldn't read the document.\n- `changing` means the document kept changing during the move.\n- `too_large` means updating the links would exceed the page size limit.\n- `rewrite_failed` means the link update failed.\n- `conflict` means the page had a conflict. Only older servers return this value.",
  }),
});
export type SkippedLinkPage = z.infer<typeof SkippedLinkPageSchema>;

export const LinksNotRewrittenSchema = z
  .object({
    reason: z.enum(LINKS_NOT_REWRITTEN_REASONS).meta({
      description:
        "Why OpenKnowledge couldn't update all the links.\n\n- `too_many_linking_documents` or `too_much_linking_text` means there were too many documents or too much text to check in one move.\n- `storage_full` means the brain ran out of space.\n- `storage_refused` means the storage service stopped accepting writes to the brain.\n- `access_refused` means you lost edit access to the brain or OpenKnowledge couldn't verify it.\n- `failed` covers other errors.",
    }),
    detail: z.string().min(1).meta({ description: 'Explanation of the error.' }),
  })
  .loose();
export type LinksNotRewritten = z.infer<typeof LinksNotRewrittenSchema>;

export const RenamePathSuccessSchema = z
  .object({
    renamed: z.array(RenamedDocMappingSchema).meta({
      description: 'Old and new paths of each document that moved, including file extensions.',
    }),
    renamedAssets: z.array(RenamedAssetMappingSchema).meta({
      description: 'Old and new paths of each asset that moved.',
    }),
    rewrittenDocs: z.array(RenameRewrittenDocSchema).meta({
      description:
        'Documents with updated links and the number of links changed in each. Empty if no links changed.',
    }),
    skippedDocs: z.array(RewriteSkippedPageSchema).meta({
      description:
        'Documents that still link to the old path and why OpenKnowledge skipped each one. The move succeeded. Update these links manually. An empty list means no documents were skipped.',
    }),
    linksNotRewritten: LinksNotRewrittenSchema.nullable().meta({
      description:
        "Why OpenKnowledge couldn't start or finish updating links after the move. Check `rewrittenDocs` for updates that succeeded. This field is `null` if the update finished or no links needed to change.",
    }),
    summary: SummaryResponseFieldSchema.optional().meta({
      description:
        'Saved change summary. Includes the original length if shortened. Omitted if no summary was recorded.',
    }),
  })
  .loose();
export type RenamePathSuccess = z.infer<typeof RenamePathSuccessSchema>;
export const DeletePathRequestSchema = z
  .object({
    kind: z.enum(['file', 'folder', 'asset']),
    path: z.string().min(1),
    permanent: z.boolean().optional(),
    ...agentIdentityFields,
  })
  .loose();
export type DeletePathRequest = z.infer<typeof DeletePathRequestSchema>;

export const DeletePathSuccessSchema = z
  .object({
    deletedPaths: z.array(z.string().min(1)).meta({
      description: 'Names of the deleted documents, sorted. Empty when you delete an asset.',
    }),
    trashEntryId: z.string().min(1).nullable(),
    trashEntryExpiresAt: z.iso.datetime().optional(),
    warnings: warningsField,
  })
  .loose();
export type DeletePathSuccess = z.infer<typeof DeletePathSuccessSchema>;

export const TrashEntrySchema = z
  .object({
    id: z.string().min(1).meta({ description: 'Trash entry ID.' }),
    kind: z
      .enum(['file', 'folder', 'asset'])
      .meta({ description: 'Whether the entry is a document, folder or asset.' }),
    path: z.string().min(1).meta({
      description:
        'Path of the deleted item relative to the brain root. Parent folders use their current names.',
    }),
    deletedAt: z
      .number()
      .int()
      .nonnegative()
      .meta({ description: 'Deletion time in milliseconds since the Unix epoch.' }),
    expiresAt: z.number().int().nonnegative().meta({
      description: 'Scheduled time of permanent deletion in milliseconds since the Unix epoch.',
    }),
    bytes: z.number().int().nonnegative().nullable().meta({
      description:
        "Total size in bytes. An empty entry has size `0`. If any document's size is unknown, the total becomes `null` and stays `null` while the entry is in the trash. Asset sizes are always known.",
    }),
    fileCount: z.number().int().nonnegative().meta({
      description:
        "Number of documents and assets in the entry. A single document or asset counts as one. Folders don't count.",
    }),
  })
  .loose();
export type TrashEntry = z.infer<typeof TrashEntrySchema>;

export const TrashRestoreRequestSchema = z
  .object({
    id: z.string().min(1),
    ...agentIdentityFields,
    summary: summaryField,
  })
  .loose();
export type TrashRestoreRequest = z.infer<typeof TrashRestoreRequestSchema>;

export const TrashEmptyRequestSchema = z
  .object({
    ids: z.array(z.string().min(1)).min(1).optional(),
    ...agentIdentityFields,
  })
  .loose();
export type TrashEmptyRequest = z.infer<typeof TrashEmptyRequestSchema>;

export const TrashEmptySuccessSchema = z
  .object({
    removed: z.number().int().nonnegative(),
  })
  .loose();
export type TrashEmptySuccess = z.infer<typeof TrashEmptySuccessSchema>;

export const TrashEmptyResultSchema = z
  .object({
    removed: z
      .number()
      .int()
      .nonnegative()
      .meta({ description: 'Number of entries permanently deleted.' }),
    failed: z.number().int().nonnegative().meta({
      description: 'Entries that could not be deleted. They stay in the trash.',
    }),
  })
  .loose();
export type TrashEmptyResult = z.infer<typeof TrashEmptyResultSchema>;

export const TrashEmptyIncompleteSchema = ProblemDetailsSchema.extend({
  type: ProblemTypeSchema.extract(['urn:openknowledge:error:trash-empty-incomplete']),
  removed: z.number().int().positive(),
  failed: z.number().int().positive(),
});
export type TrashEmptyIncomplete = z.infer<typeof TrashEmptyIncompleteSchema>;
