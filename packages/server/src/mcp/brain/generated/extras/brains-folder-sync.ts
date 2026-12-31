import { FOLDER_SYNC_WAIT_SECONDS } from '@inkeep/openknowledge-core/background-host/control/folder-sync';
import {
  AliasSchema,
  NameSchema,
  WorkspaceIdSchema,
} from '@inkeep/openknowledge-core/public-api/schemas';
import { z } from 'zod';
import type { RunHandWrittenOp } from './types.ts';

export const CREATE_FROM_FOLDER = 'create_from_folder';
export const BIND_FOLDER = 'bind_folder';
export const SYNC_FOLDER = 'sync_folder';

const folder = z.string().min(1).meta({
  description:
    'The folder on this computer: an absolute path, or one starting with `~/` for the home folder. A relative path resolves against the folder this connection started in.',
});

const uploadConsent = z.boolean().optional().meta({
  description:
    "Pass true only after the user agreed to upload this folder's files to the brain the refusal names. Without it, a folder that holds files is refused with `upload-consent-required`, its file count, its size and `uploadTo`, which names the workspace or brain and who can open and who can edit the files, and nothing is created or synced: tell the user all of it, ask, and call again with true only after a yes. If the refusal has `localBrain`, the folder is already a local brain: tell the user what it says too.",
});

const waitSeconds = z
  .number()
  .int()
  .min(0)
  .max(FOLDER_SYNC_WAIT_SECONDS.max)
  .optional()
  .meta({
    description: `How long to wait for the sync to finish, in seconds (default ${FOLDER_SYNC_WAIT_SECONDS.default}). Sync keeps running after the answer; while the OpenKnowledge app is closed and its icon is not running, it stops about two minutes after each call. Call \`sync_folder\` again to wait for it. If macOS asks the user for access to the folder, \`create_from_folder\` and \`bind_folder\` wait for that answer on top of this time and return nothing until then, so tell the user beforehand to look for the question.`,
  });

export const createFromFolderBranch = z
  .strictObject({
    kind: z.literal(CREATE_FROM_FOLDER),
    folder,
    name: NameSchema.optional().meta({
      description: "The new Cloud brain's display name. Defaults to the folder's name.",
    }),
    alias: AliasSchema.optional().meta({
      description:
        'Lowercase kebab-case name used in brain URLs. Defaults to one derived from the name.',
    }),
    workspaceId: WorkspaceIdSchema.optional().meta({
      description:
        'Workspace ID or alias for the new brain. Needed when more than one workspace can hold new brains, and after a refusal says the chosen workspace is no longer available; for a folder with files, ask the user again before uploading there.',
    }),
    uploadConsent,
    approvalId: z.string().min(1).optional().meta({
      description:
        'When confirming an upload, pass the approvalId from the latest upload-consent-required error together with uploadConsent true. If the account or destination changes, ask again.',
    }),
    waitSeconds,
  })
  .meta({
    description:
      "Make a new OpenKnowledge Cloud brain from a folder of notes on this computer, upload the folder's pages and attachments with their paths, and sync the folder and the brain. Checks the folder and its Git branches before creation. A folder another OpenKnowledge app on this computer already syncs is refused. If error.data.approvalExpired is true, omit approvalId and uploadConsent and ask again. A folder with files needs `uploadConsent`; without it, the answer gives the file count, the size and who can open and who can edit the files, to put to the user. `next` says how to keep sync running. For `created-not-synced`, follow `next` and `retry` to finish the existing brain. If a refusal says an earlier call may have made a brain, list brains before binding. A sign-in refusal keeps the brain for the call after signing in, and a `client-outdated` refusal (this app is older than Cloud supports) keeps it for the call after the app is updated.",
  });

export const bindFolderBranch = z
  .strictObject({ kind: z.literal(BIND_FOLDER), folder, uploadConsent, waitSeconds })
  .meta({
    description:
      'Sync a folder on this computer with the existing Cloud brain named as `brain`. One of the two may hold files, not both: an empty folder downloads the brain, and an empty brain receives the folder. A folder another OpenKnowledge app on this computer already syncs is refused.',
  });

export const syncFolderBranch = z
  .strictObject({ kind: z.literal(SYNC_FOLDER), folder: folder.optional(), waitSeconds })
  .meta({
    description:
      'Run one sync pass for a folder already synced with a Cloud brain, named by `folder` or as `brain`, and wait until its pages and attachments are up to date in both directions.',
  });

const brain = z.object({
  id: z.string().describe('Identifier of the Cloud brain.'),
  name: z.string().describe("The brain's display name."),
  alias: z.string().describe("The brain's alias in its workspace."),
  qualifiedName: z.string().describe('Pass it as `brain` to the other tools.'),
  url: z.string().describe('Where the brain opens in a browser.'),
});

const pass = {
  created: z.boolean().describe('True when this call created the Cloud brain.'),
  brain,
  folder: z.string().describe('The synced folder, by its real path.'),
  phase: z.string().nullable().describe('Folder sync state when the call answered.'),
  pending: z.number().int().describe('Changes still waiting to sync.'),
  next: z.string().describe('What keeps the folder in sync from here, and the next step.'),
};

const output = z
  .discriminatedUnion('result', [
    z.object({
      result: z
        .literal('synced')
        .describe('A sync pass finished after the call began: pages and attachments match.'),
      ...pass,
    }),
    z.object({
      result: z
        .literal('syncing')
        .describe(
          'The wait ran out while sync was still working, or before Cloud finished setting up the brain. It keeps working for a while.',
        ),
      ...pass,
    }),
    z.object({
      result: z.literal('blocked').describe('Sync cannot finish until someone acts.'),
      ...pass,
      blocked: z.object({
        code: z.string(),
        message: z.string(),
        holderPid: z.number().int().optional(),
        lockPath: z.string().optional(),
      }),
    }),
    z.object({
      result: z
        .literal('created-not-synced')
        .describe('The Cloud brain was created, but the folder is not syncing with it yet.'),
      created: z.literal(true),
      brain,
      folder: z.string(),
      failure: z.object({
        code: z.string(),
        message: z.string(),
        needsApproval: z
          .boolean()
          .optional()
          .describe(
            'When true, discard the previous upload consent and approval ID. Ask again before uploading.',
          ),
      }),
      retry: z.object({
        command: z.string().describe('The command that finishes the job with the same brain.'),
        brain: z.string().optional().describe('Pass it as `brain` beside `op` to retry here.'),
        op: z.record(z.string(), z.unknown()),
      }),
      next: z.string(),
    }),
  ])
  .meta({ description: 'Where the folder and its Cloud brain stand after the call.' });

export const brainsCreateFromFolder: RunHandWrittenOp = {
  op: CREATE_FROM_FOLDER,
  effect: 'create',
  localOnly: {},
  branch: createFromFolderBranch,
  output,
  bind: (runners) => runners.folderSync,
};

export const brainsBindFolder: RunHandWrittenOp = {
  op: BIND_FOLDER,
  effect: 'update',
  localOnly: {},
  branch: bindFolderBranch,
  output,
  bind: (runners) => runners.folderSync,
};

export const brainsSyncFolder: RunHandWrittenOp = {
  op: SYNC_FOLDER,
  effect: 'action',
  localOnly: {},
  branch: syncFolderBranch,
  output,
  bind: (runners) => runners.folderSync,
};
