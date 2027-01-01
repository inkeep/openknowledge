import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { boundedCauseCode } from '@inkeep/openknowledge-core/util/cause-code';
import {
  type BrainConversionStatus,
  backfillLocalBrainMetadata,
  checkLocalBrainFolder,
  type LocalBrainEntry,
  type LocalBrainRecord,
  listLocalBrainRecords,
  localBrainCheck,
  localBrainNameCandidates,
  localBrainsRoot,
  lookupFolderOwner,
  lookupLocalBrain,
  NewerBrainLocatorError,
  readBrainConversion,
  saveWaitingPages,
  UnreadableCloudMoveError,
} from '@inkeep/openknowledge-local-brain';
import { readUserGitName } from '@inkeep/openknowledge-server';
import { nearestExistingFolder } from '../commands/brain-folder-location.ts';
import { startingPlaceAt } from '../mcp/brain/starting-place.ts';
import { prepareBrainFolder, undoBrainFolder } from './brain-folder-preparation.ts';
import { firstImportStatus } from './first-import.ts';
import { gitOperationInProgress } from './git-operation.ts';
import {
  AskedSchema,
  type BrainAnswer,
  type BrainQuestion,
  type BrainQuestionKind,
  type FolderPlace,
} from './questions.ts';

const MISSING_FOLDER_CODES = new Set(['ENOENT', 'ENOTDIR']);

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function folderPlace(folder: string): FolderPlace {
  try {
    const brainRoot = realpathSync.native(folder);
    return { kind: 'found', projectRoot: brainRoot, lockDir: brainLockDir(brainRoot, 'folder') };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      kind: 'failed',
      missing: typeof code === 'string' && MISSING_FOLDER_CODES.has(code),
      detail: errorDetail(error),
    };
  }
}

function folderAnswer(folder: string): BrainAnswer<'folder-answer'> {
  try {
    readdirSync(nearestExistingFolder(folder));
    return { listed: true };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === undefined) throw error;
    return { listed: false };
  }
}

async function withRefusal<T>(
  run: (reported: (message: string) => void) => T | Promise<T>,
): Promise<{ readonly value: T; readonly bindingRefusal?: string }> {
  let bindingRefusal: string | undefined;
  const value = await run((message) => {
    bindingRefusal = message;
  });
  return bindingRefusal === undefined ? { value } : { value, bindingRefusal };
}

function inReleasedReasons(record: LocalBrainEntry): LocalBrainEntry;
function inReleasedReasons(record: LocalBrainRecord): LocalBrainRecord;
function inReleasedReasons(record: LocalBrainRecord): LocalBrainRecord {
  if (record.kind !== 'unavailable') return record;
  switch (record.reason) {
    case 'corrupt-database':
    case 'binding-refused':
    case 'record-unreadable':
      return { ...record, reason: 'unreadable-database' };
    default:
      return record;
  }
}

type Answering = {
  readonly [Kind in BrainQuestionKind]: (
    question: Extract<BrainQuestion, { readonly kind: Kind }>,
  ) => BrainAnswer<Kind> | Promise<BrainAnswer<Kind>>;
};

const ANSWERING: Answering = {
  records: ({ discovery, damageReasons }) =>
    withRefusal((reported) =>
      listLocalBrainRecords({
        ...discovery,
        whenDatabaseBusy: 'answer-at-once',
        onNativeBindingError: reported,
      }),
    ).then(({ value: records, ...refusal }) => ({
      records: damageReasons ? records : records.map(inReleasedReasons),
      ...refusal,
    })),
  entry: ({ discovery, name, fresh, damageReasons }) => {
    const found = localBrainCheck(name, {
      ...discovery,
      fresh,
      whenDatabaseBusy: 'answer-after-wait',
    });
    if (
      fresh &&
      found === undefined &&
      lstatSync(resolve(localBrainsRoot(discovery.stateRoot), name), { throwIfNoEntry: false })
    ) {
      throw new Error('The brain record could not be identified.');
    }
    if (found === undefined) return { checked: null };
    const { binding } = found;
    const entry = damageReasons ? found.entry : inReleasedReasons(found.entry);
    const importing =
      (entry.kind === 'imported' && entry.opening === true) ||
      (entry.kind === 'unavailable' && entry.reason === 'import-incomplete');
    const checked = importing
      ? { entry, firstImport: firstImportStatus(entry.directory) }
      : { entry };
    return binding === undefined ? { checked } : { checked, binding };
  },
  lookup: ({ discovery, brainId }) => lookupLocalBrain(brainId, discovery),
  folder: async ({ discovery, brainId }) => {
    const folder = checkLocalBrainFolder(brainId, discovery);
    if (folder.kind === 'no-folder') return folder;
    const { contentRoot } = folder;
    let conversion: BrainConversionStatus | null;
    try {
      conversion = await readBrainConversion(contentRoot, {
        stateRoot: discovery.stateRoot,
        localBrainId: brainId,
      });
    } catch (error) {
      if (error instanceof UnreadableCloudMoveError)
        return { kind: 'unreadable', contentRoot, detail: error.message, conversion: null };
      if (!(error instanceof NewerBrainLocatorError)) throw error;
      conversion = null;
    }
    return folder.kind === 'present'
      ? { ...folder, place: folderPlace(contentRoot), conversion }
      : { ...folder, conversion };
  },
  place: async ({ folder, discovery }) => {
    const place = folderPlace(folder);
    if (place.kind === 'failed') return place;
    const owner = await lookupFolderOwner(place.projectRoot, discovery);
    if (owner.kind === 'unreadable') return { ...place, unreadable: true };
    if (owner.kind === 'local-brain' && owner.folder === owner.asked)
      return { ...place, brainId: owner.projectId };
    return owner.kind === 'local-brain' || owner.kind === 'refused'
      ? { ...place, insideBrain: true }
      : place;
  },
  'real-path': ({ path }) => {
    try {
      return { path: realpathSync.native(resolve(path)) };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && MISSING_FOLDER_CODES.has(code)) return { path: null };
      throw error;
    }
  },
  'folder-answer': ({ folder }) => folderAnswer(folder),
  'git-operation': ({ folder }) => ({ inProgress: gitOperationInProgress(folder) }),
  'git-name': async () => ({ name: await readUserGitName() }),
  'name-candidates': ({ discovery }) =>
    withRefusal((reported) =>
      localBrainNameCandidates({ ...discovery, onNativeBindingError: reported }),
    ).then(({ value: candidates, ...refusal }) => ({ candidates, ...refusal })),
  'name-brains': ({ discovery, checked }) =>
    withRefusal((reported) =>
      backfillLocalBrainMetadata({ ...discovery, onNativeBindingError: reported, checked }),
    ).then(({ value: result, ...refusal }) => ({ result, ...refusal })),
  'starting-place': ({ cwd, stateRoot }) => startingPlaceAt(cwd, stateRoot),
  'prepare-folder': ({ folder, source, discovery }) =>
    prepareBrainFolder(
      { folder, source },
      { lookupOwner: (at) => lookupFolderOwner(at, discovery) },
    ),
  'undo-folder': ({ folder, made }) => undoBrainFolder(folder, made),
  'save-waiting-pages': ({ discovery, brainId }) => saveWaitingPages({ ...discovery, brainId }),
};

export function answerBrainQuestion(question: BrainQuestion): unknown {
  const answer = ANSWERING[question.kind] as (asked: BrainQuestion) => unknown;
  return answer(question);
}

export interface BrainCheckParent {
  send(message: unknown): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'disconnect', listener: () => void): unknown;
}

export function serveBrainQuestions(
  parent: BrainCheckParent,
  answer: (question: BrainQuestion) => unknown = answerBrainQuestion,
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  parent.on('disconnect', () => exit(0));
  parent.on('message', (message) => {
    const asked = AskedSchema.safeParse(message);
    if (!asked.success) return;
    const { id, question } = asked.data;
    void Promise.resolve()
      .then(() => answer(question))
      .then(
        (value) => parent.send({ id, answer: value }),
        (error: unknown) => parent.send({ id, failed: true, code: boundedCauseCode(error) }),
      );
  });
}

export function runBrainCheckHelper(
  answer: (question: BrainQuestion) => unknown = answerBrainQuestion,
): void {
  if (typeof process.send !== 'function') {
    process.stderr.write('This command is started only by OpenKnowledge itself.\n');
    process.exitCode = 1;
    return;
  }
  const send = process.send.bind(process);
  serveBrainQuestions(
    {
      send: (message) => send(message),
      on: (event: 'message' | 'disconnect', listener: (message?: unknown) => void) =>
        process.on(event, listener),
    },
    answer,
  );
  send({ up: true });
}
