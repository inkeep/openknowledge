import * as z from 'zod';
import { parentBrainId } from '../schemas/api/file-item-fields.ts';
import { URL_PATH_SAFE_VERSION_RE } from '../schemas/api/version-id.ts';
import { StableDocumentIdSchema } from './file-entry.ts';
import { ListTotalCountSchema } from './list-count.ts';
import { responseEnum } from './response-enum.ts';
import { WriterCreditSchema } from './schemas.ts';
import { timestampSchema } from './timestamps.ts';

const VersionRefSchema = z.string().regex(URL_PATH_SAFE_VERSION_RE).meta({
  description:
    'Opaque version ID. Compare IDs only for equality. A lookup returns `404` for an unknown version and `410` if its history is no longer readable, for example after compaction.',
});

const VersionRenameSchema = z
  .strictObject({
    from: z.string().min(1).meta({ description: 'The document’s name before the rename.' }),
    to: z.string().min(1).meta({ description: 'The document’s name after the rename.' }),
  })
  .meta({
    id: 'VersionRename',
    description: 'Previous and new document names. Renames appear separately from editing periods.',
  });

export const VersionContributorSchema = WriterCreditSchema.extend({
  source: responseEnum(['synced_folder']).optional().meta({
    description:
      '`synced_folder` when a local brain took the change from its folder, such as from Git or another editor. Omitted for the first import, edits on disk credited to an agent, and Cloud brains. Ignore unknown values.',
    'x-openknowledge-omitted-when': 'not_applicable',
  }),
}).meta({
  id: 'WriterCredit',
  description: 'The person and any software responsible for a change, and where it came from.',
});

const VersionContributorsSchema = z.array(VersionContributorSchema).min(1).meta({
  description:
    'Contributors, newest first, grouped by `source`, person and chat, or person and software when the chat is unknown, so a person can appear more than once. Changes that recorded no writer share a contributor whose `createdBy` and `actor` are `null`.',
});

export const DocumentVersionEntrySchema = z
  .strictObject({
    version: VersionRefSchema.meta({
      description:
        'Version at the end of this period. The latest version changes with each edit until the period closes.',
    }),
    brainId: parentBrainId('document'),
    documentId: StableDocumentIdSchema,
    previousVersion: VersionRefSchema.nullable().meta({
      description:
        'Version immediately before the first available edit in this period. Compare it with `version` to see what changed. It can refer to an unlisted version. `null` means there was no previous version.',
    }),
    startedAt: timestampSchema('Time of the first available edit in the period.'),
    endedAt: timestampSchema('When the last write in this period was made.'),
    rename: VersionRenameSchema.nullable().meta({
      description:
        'Previous and new document names if this entry records a rename, or `null` for content edits.',
    }),
    contributors: VersionContributorsSchema,
    summaries: z.array(z.string()).meta({
      description:
        'Change summaries grouped by contributor, most recent contributor first. Each group preserves submission order. Empty if no one provided a summary. Some or all can be missing while older history is unavailable.',
    }),
  })
  .meta({ id: 'DocumentVersionEntry', description: 'One editing period in a document’s history.' });

export const EDITING_PERIOD_DESCRIPTION =
  'Periods end after pauses longer than a minute, every 10,000 edits or with a local file’s first edit. A tool removing others’ work starts one. Content-changing restores, Git switches, conversions, local renames and outside replacements can stand alone.';

export const VersionPageSchema = z
  .strictObject({
    items: z.array(DocumentVersionEntrySchema).meta({
      description: `Newest first. ${EDITING_PERIOD_DESCRIPTION}`,
    }),
    nextCursor: z.string().nullable().meta({
      description:
        'Pass this value as `cursor` for the next page. The last page returns `null`. Older versions may remain when its last entry has a `previousVersion`: get that version, then the `previousVersion` it names.',
    }),
    totalCount: ListTotalCountSchema,
  })
  .meta({ id: 'VersionPage', description: 'A page of version history.' });

export const DocumentVersionSchema = DocumentVersionEntrySchema.extend({
  content: z.string().meta({ description: 'Full document source at this version.' }),
}).meta({
  id: 'DocumentVersion',
  description:
    'Document source and edits through the requested version, without later edits in its period. Without earlier history, only this version’s edit appears, `startedAt` equals `endedAt`, and `previousVersion` names the one before. An unavailable source returns an error.',
});
