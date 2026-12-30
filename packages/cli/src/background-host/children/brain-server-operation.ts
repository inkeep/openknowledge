import { setTimeout as sleep } from 'node:timers/promises';
import { cloudMoveMessage } from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import {
  type BrainServerStartFailure,
  type BrainServerTarget,
  type CancelBrainServerStartReply,
  CancelBrainServerStartRequestSchema,
  type ControlClientKind,
  type ControlConnection,
  ControlError,
  type LeaveBrainServerStartReply,
  LeaveBrainServerStartRequestSchema,
  type LocateBrainReply,
  LocateBrainRequestSchema,
  STOP_RETIRE_WAIT_MS,
  type StartBrainServerReply,
  type StartBrainServerRequest,
  StartBrainServerRequestSchema,
} from '@inkeep/openknowledge-core/server';
import {
  aliasBase,
  type BrainConversionStatus,
  CHANGED_FOLDER_ADVICE,
  isConversionOf,
  type LocalBrainLookup,
  MISSING_FOLDER_ADVICE,
} from '@inkeep/openknowledge-local-brain';
import { lockFilePath } from '@inkeep/openknowledge-server/cli-support';
import type { z } from 'zod';
import type { BrainCheckOutcome } from '../../brain-checks/ask.ts';
import type { FolderCheckAnswer, FolderPlace } from '../../brain-checks/questions.ts';
import { runStop } from '../../commands/stop.ts';
import {
  type BrainServerTargetSpec,
  type BrainStartRequest,
  type BrainStartResult,
  type BrainSupervisor,
  type HolderStopResult,
  type ImportProgressListener,
  START_CANCELED,
} from './supervisor.ts';

export type BrainServerStartEvent = Readonly<
  Record<string, string | number | BrainServerTarget | BrainServerStartFailure>
>;

export type BrainServerCaller = Pick<ControlConnection, 'id' | 'client'>;

export interface BrainServerOperationOptions {
  readonly supervisor: Pick<BrainSupervisor, 'startBrain' | 'heldOff'>;
  readonly lookup: (
    brainId: string,
    signal: AbortSignal,
  ) => Promise<BrainCheckOutcome<LocalBrainLookup>>;
  readonly checkFolder: (
    brainId: string,
    signal: AbortSignal,
  ) => Promise<BrainCheckOutcome<FolderCheckAnswer>>;
  readonly place: (folder: string, signal: AbortSignal) => Promise<BrainCheckOutcome<FolderPlace>>;
  readonly now?: () => number;
  readonly event?: (fields: BrainServerStartEvent, message: string) => void;
}

export interface BrainServerOperation {
  start(
    params: Record<string, unknown>,
    caller: BrainServerCaller,
    onImportProgress?: ImportProgressListener,
  ): Promise<StartBrainServerReply>;
  cancel(
    params: Record<string, unknown>,
    caller: BrainServerCaller,
  ): Promise<CancelBrainServerStartReply>;
  leave(
    params: Record<string, unknown>,
    caller: BrainServerCaller,
  ): Promise<LeaveBrainServerStartReply>;
  locate(params: Record<string, unknown>, caller: BrainServerCaller): Promise<LocateBrainReply>;
  connectionClosed(connection: Pick<ControlConnection, 'id'>): void;
}

interface StartWait {
  readonly connection: number;
  readonly waiterId: string;
  readonly target: BrainServerTarget;
  readonly controller: AbortController;
}

type ResolvedTarget =
  | { readonly kind: 'spec'; readonly spec: BrainServerTargetSpec }
  | { readonly kind: 'failed'; readonly failure: BrainServerStartFailure };

type SettledStart =
  | {
      readonly kind: 'spec';
      readonly spec: BrainServerTargetSpec;
      readonly result: BrainStartResult;
    }
  | { readonly kind: 'failed'; readonly failure: BrainServerStartFailure };

function issues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

const CHECK_UNFINISHED = 'its check did not finish';

const RECORD_READS = 10;
const RECORD_READ_PAUSE_MS = 200;

function checkUnfinished(folder: string): ResolvedTarget {
  return failedWith({
    kind: 'project-open-refused',
    message: `Checking the folder ${folder} did not finish, so it was not opened. Try opening it again.`,
  });
}

const STARTS_FOR_WINDOWS = 'Only the app starts project servers for its windows.';

function onlyTheApp(client: ControlClientKind, refusal: string): void {
  if (client !== 'app') throw new ControlError('unsupported', refusal);
}

function failedWith(failure: BrainServerStartFailure): ResolvedTarget {
  return { kind: 'failed', failure };
}

interface RecordedBrain {
  readonly projectId: string;
  readonly contentRoot: string;
  readonly alias?: string;
}

const BRAIN_STOPPING: ResolvedTarget = {
  kind: 'failed',
  failure: {
    kind: 'older-server-stopping',
    message: "This brain's server is stopping. Try again shortly.",
    holderPid: null,
  },
};

const OPENING_CANCELED: ResolvedTarget = {
  kind: 'failed',
  failure: { kind: 'canceled', message: 'Opening this brain was canceled.' },
};

const NO_PLACE_GIVEN = {
  unbound:
    'OpenKnowledge no longer knows which folder this brain is in. If you know it, open that folder instead.',
  unreadable: "OpenKnowledge couldn't read what this computer has saved about this brain.",
} as const;

function recordError(found: LocalBrainLookup): { readonly error?: string } {
  return found.kind === 'unreadable' ? { error: found.detail } : {};
}

function folderMissing(folder: string): ResolvedTarget {
  return failedWith({
    kind: 'project-folder-missing',
    message: `The folder ${folder}, where this brain was last opened, is missing. ${MISSING_FOLDER_ADVICE}`,
    folder,
  });
}

function folderChanged(folder: string): ResolvedTarget {
  return failedWith({
    kind: 'project-folder-changed',
    message: `The folder ${folder}, where this brain was last opened, no longer holds it. ${CHANGED_FOLDER_ADVICE}`,
    folder,
  });
}

function movedToCloud(
  subject: string,
  conversion: Pick<BrainConversionStatus, 'state' | 'projectUrl'>,
): ResolvedTarget {
  return failedWith({
    kind: 'project-converted',
    message: cloudMoveMessage(subject, conversion),
    conversion: { state: conversion.state, projectUrl: conversion.projectUrl },
  });
}

function supervisorRequest(
  request: StartBrainServerRequest,
  spec: BrainServerTargetSpec,
): BrainStartRequest {
  const { reactShellDistDir, terminalAuthAvailable, devPageOrigin, traceparent } =
    request.serverOptions;
  const options = {
    ...(request.target.kind === 'folder' && request.target.initialName !== undefined
      ? { initialName: request.target.initialName }
      : {}),
    terminalAuthAvailable,
    ...(reactShellDistDir === undefined ? {} : { reactShellDistDir }),
    ...(devPageOrigin === undefined ? {} : { devPageOrigin }),
    ...(traceparent === undefined ? {} : { traceparent }),
  };
  switch (request.mode) {
    case 'start-or-reuse':
      return { target: spec, options };
    case 'restart':
      return { target: spec, options, restart: true };
    case 'stop-holder':
      return { target: spec, options, stopHolder: request.holder };
    case 'reimport':
      return { target: spec, options: { ...options, reimportMissingDatabase: true } };
  }
}

function reply(settled: SettledStart, waitedMs: number): StartBrainServerReply {
  if (settled.kind === 'failed') return { kind: 'failed', failure: settled.failure };
  const { spec, result } = settled;
  if (result.kind === 'failed') return { kind: 'failed', failure: result.failure };
  return {
    kind: 'ready',
    outcome: result.outcome,
    lockDir: result.lockDir,
    server: result.server,
    waitedMs,
    storage: 'folder',
    folder: spec.brainRoot,
    projectId: result.projectId,
  };
}

export function createHolderStop(
  log: (message: string) => void,
): (lockDir: string) => Promise<HolderStopResult> {
  return async (lockDir) => {
    const outcome = await runStop({
      lockDir,
      force: true,
      killIfUnanswered: true,
      retireTimeoutMs: STOP_RETIRE_WAIT_MS,
      log,
      error: log,
    });
    if (outcome.declined && 'cause' in outcome.declined) {
      return { kind: 'refused', failure: 'unverified', message: outcome.declined.message };
    }
    const refused = outcome.failed[0];
    if (refused === undefined) return { kind: 'stopped' };
    return {
      kind: 'refused',
      failure: refused.unverified === undefined ? 'request-failed' : 'unverified',
      message: refused.error,
    };
  };
}

export function createBrainServerOperation(
  options: BrainServerOperationOptions,
): BrainServerOperation {
  const now = options.now ?? Date.now;
  const waits = new Set<StartWait>();

  const readRecord = async <Answer>(
    read: (brainId: string, signal: AbortSignal) => Promise<BrainCheckOutcome<Answer>>,
    errorOf: (answer: Answer) => string | undefined,
    brainId: string,
    signal: AbortSignal,
  ): Promise<BrainCheckOutcome<Answer>> => {
    let error: string | undefined;
    for (let reads = 1; ; reads += 1) {
      const asked = await read(brainId, signal);
      const failed = asked.kind === 'answered' ? errorOf(asked.value) : undefined;
      error = failed ?? error;
      if (failed !== undefined && reads < RECORD_READS) {
        await sleep(RECORD_READ_PAUSE_MS, undefined, { signal }).catch(() => undefined);
        continue;
      }
      if (error !== undefined)
        options.event?.(
          {
            event: 'brain-server.record-read-again',
            projectId: brainId,
            reads,
            error,
            outcome: failed === undefined ? asked.kind : 'failed',
          },
          `a brain's record was read ${reads} times because it could not be read (${error})`,
        );
      return asked;
    }
  };

  const placed = (folder: string, place: FolderPlace, recorded?: RecordedBrain): ResolvedTarget => {
    if (place.kind === 'failed') {
      const message = `The folder ${folder} could not be opened (${place.detail}).`;
      if (!place.missing) return failedWith({ kind: 'project-open-refused', message });
      return recorded === undefined
        ? failedWith({ kind: 'project-not-found', message })
        : folderMissing(folder);
    }
    const brainId = recorded?.projectId ?? place.brainId;
    return {
      kind: 'spec',
      spec: {
        kind: 'folder',
        brainRoot: place.projectRoot,
        lockDir: place.lockDir,
        alias: recorded?.alias ?? aliasBase(place.projectRoot),
        ...(brainId === undefined ? {} : { brainId }),
      },
    };
  };

  const resolveFolder = async (folder: string, signal: AbortSignal): Promise<ResolvedTarget> => {
    const asked = await options.place(folder, signal);
    switch (asked.kind) {
      case 'aborted':
        return OPENING_CANCELED;
      case 'unanswered':
        return checkUnfinished(folder);
      case 'answered':
        return placed(folder, asked.value);
    }
  };

  const notOnThisComputer = (): ResolvedTarget =>
    failedWith({
      kind: 'project-not-found',
      message: 'If you still have its folder, open that folder instead.',
    });

  const resolveRecordedFolder = async (
    brainId: string,
    recorded: RecordedBrain,
    signal: AbortSignal,
  ): Promise<ResolvedTarget> => {
    const asked = await readRecord(
      options.checkFolder,
      (folder) => (folder.kind === 'no-folder' ? folder.kind : undefined),
      brainId,
      signal,
    );
    if (asked.kind === 'aborted') return OPENING_CANCELED;
    if (asked.kind === 'unanswered') return checkUnfinished(recorded.contentRoot);
    const folder: FolderCheckAnswer = asked.value;
    switch (folder.kind) {
      case 'present':
        return placed(folder.contentRoot, folder.place, recorded);
      case 'no-folder':
        return notOnThisComputer();
    }
    const { conversion } = folder;
    if (conversion && isConversionOf(conversion, brainId))
      return movedToCloud(`The folder ${folder.contentRoot}`, conversion);
    switch (folder.kind) {
      case 'missing':
        return folderMissing(folder.contentRoot);
      case 'changed':
        return folderChanged(folder.contentRoot);
      case 'unreadable':
        return failedWith({
          kind: 'project-open-refused',
          message: `The folder ${folder.contentRoot}, where this brain was last opened, could not be read (${folder.detail}).`,
          ...(folder.newerRelease
            ? { unopenableCause: 'newer-version' }
            : folder.obstruction === undefined
              ? {}
              : {
                  lockRefusal: {
                    reason: 'directory-obstruction',
                    lockPath: lockFilePath(brainLockDir(folder.contentRoot, 'folder'), 'server'),
                    directory: folder.obstruction,
                  },
                }),
        });
    }
  };

  const lookupOf = async (
    brainId: string,
    signal: AbortSignal,
  ): Promise<LocalBrainLookup | 'aborted' | 'unfinished'> => {
    const asked = await readRecord(
      options.lookup,
      (found) =>
        found.kind === 'unreadable' && found.reason === 'unreadable' ? found.detail : undefined,
      brainId,
      signal,
    );
    switch (asked.kind) {
      case 'aborted':
        return 'aborted';
      case 'unanswered':
        return 'unfinished';
      case 'answered':
        return asked.value;
    }
  };

  const resolveBrain = async (brainId: string, signal: AbortSignal): Promise<ResolvedTarget> => {
    const found = await lookupOf(brainId, signal);
    if (found === 'aborted') return OPENING_CANCELED;
    if (found === 'unfinished')
      return failedWith({
        kind: 'project-open-refused',
        message:
          "OpenKnowledge couldn't finish checking this brain, so it wasn't opened. Try again.",
        recordRefusal: 'unfinished',
      });
    switch (found.kind) {
      case 'imported':
        return resolveRecordedFolder(brainId, found, signal);
      case 'converted':
        return movedToCloud(`The local brain "${found.alias}"`, found.conversion);
      case 'legacy-database-only':
        return failedWith({
          kind: 'project-open-refused',
          message: `Database-only local brain "${found.alias}" is no longer supported. Its database files remain untouched at ${found.directory}.`,
        });
      case 'absent':
        return notOnThisComputer();
      case 'unbound':
      case 'unreadable':
        options.event?.(
          {
            event: 'brain-server.record-refused',
            projectId: brainId,
            refusal: found.kind,
            ...recordError(found),
          },
          `a brain was not opened, because its record names no folder (${found.kind})`,
        );
        return failedWith({
          kind: 'project-open-refused',
          message: NO_PLACE_GIVEN[found.kind],
          recordRefusal: found.kind,
          ...(found.kind === 'unreadable' && found.reason === 'corrupt'
            ? { unopenableCause: 'damaged' }
            : found.kind === 'unreadable' && found.reason === 'newer-schema'
              ? { unopenableCause: 'newer-version' }
              : {}),
        });
    }
  };

  const waitsOf = (caller: BrainServerCaller, waiterId: string) =>
    [...waits].filter((wait) => wait.connection === caller.id && wait.waiterId === waiterId);

  const resolveTarget = (
    target: BrainServerTarget,
    signal: AbortSignal,
  ): Promise<ResolvedTarget> => {
    switch (target.kind) {
      case 'folder':
        return resolveFolder(target.folder, signal);
      case 'id':
        return resolveBrain(target.projectId, signal);
    }
  };

  return {
    async start(params, caller, onImportProgress) {
      onlyTheApp(caller.client, STARTS_FOR_WINDOWS);
      const parsed = StartBrainServerRequestSchema.safeParse(params);
      if (!parsed.success)
        throw new ControlError(
          'bad-request',
          `Invalid start-project-server request: ${issues(parsed.error)}`,
        );
      const request = parsed.data;
      const startedAt = now();
      const wait: StartWait = {
        connection: caller.id,
        waiterId: request.waiterId,
        target:
          request.target.kind === 'folder'
            ? { kind: 'folder', folder: request.target.folder }
            : request.target,
        controller: new AbortController(),
      };
      waits.add(wait);
      let settled: SettledStart;
      try {
        const resolved =
          request.target.kind === 'id' && options.supervisor.heldOff(request.target.projectId)
            ? BRAIN_STOPPING
            : await resolveTarget(request.target, wait.controller.signal);
        settled =
          resolved.kind === 'failed'
            ? resolved
            : {
                kind: 'spec',
                spec: resolved.spec,
                result: await options.supervisor.startBrain(
                  supervisorRequest(request, resolved.spec),
                  wait.controller.signal,
                  onImportProgress,
                ),
              };
      } finally {
        waits.delete(wait);
      }
      const waitedMs = Math.max(0, Math.round(now() - startedAt));
      const answer = reply(settled, waitedMs);
      const { traceparent } = request.serverOptions;
      const storage = settled.kind === 'spec' || request.target.kind === 'folder' ? 'folder' : null;
      const fields = {
        event: 'brain-server.start',
        target: wait.target,
        mode: request.mode,
        waiterId: request.waiterId,
        connection: caller.id,
        waitedMs,
        ...(storage === null ? {} : { storage }),
        ...(traceparent === undefined ? {} : { traceparent }),
      };
      if (answer.kind === 'ready')
        options.event?.(
          { ...fields, result: answer.kind, outcome: answer.outcome },
          `project server ${answer.outcome} for a window in ${waitedMs} ms`,
        );
      else
        options.event?.(
          { ...fields, result: answer.kind, failure: answer.failure },
          `project server start for a window failed (${answer.failure.kind}) after ${waitedMs} ms`,
        );
      return answer;
    },
    async cancel(params, caller) {
      onlyTheApp(caller.client, STARTS_FOR_WINDOWS);
      const parsed = CancelBrainServerStartRequestSchema.safeParse(params);
      if (!parsed.success)
        throw new ControlError(
          'bad-request',
          `Invalid cancel-project-server-start request: ${issues(parsed.error)}`,
        );
      const { waiterId } = parsed.data;
      const canceled = waitsOf(caller, waiterId);
      for (const wait of canceled) wait.controller.abort(START_CANCELED);
      const kind = canceled.length === 0 ? 'not-waiting' : 'canceling';
      const [first] = canceled;
      options.event?.(
        {
          event: 'brain-server.cancel',
          waiterId,
          connection: caller.id,
          result: kind,
          ...(first === undefined ? {} : { target: first.target }),
        },
        `cancel of a window's project server start: ${kind}`,
      );
      return { kind };
    },
    async leave(params, caller) {
      onlyTheApp(caller.client, STARTS_FOR_WINDOWS);
      const parsed = LeaveBrainServerStartRequestSchema.safeParse(params);
      if (!parsed.success)
        throw new ControlError(
          'bad-request',
          `Invalid leave-project-server-start request: ${issues(parsed.error)}`,
        );
      const { waiterId } = parsed.data;
      const left = waitsOf(caller, waiterId);
      for (const wait of left) wait.controller.abort();
      const kind = left.length === 0 ? 'not-waiting' : 'left';
      const [first] = left;
      options.event?.(
        {
          event: 'brain-server.leave',
          waiterId,
          connection: caller.id,
          result: kind,
          ...(first === undefined ? {} : { target: first.target }),
        },
        `a window stopped waiting on a project server start without canceling it: ${kind}`,
      );
      return { kind };
    },
    async locate(params, caller) {
      onlyTheApp(caller.client, 'Only the app asks where a project lives.');
      const parsed = LocateBrainRequestSchema.safeParse(params);
      if (!parsed.success)
        throw new ControlError(
          'bad-request',
          `Invalid locate-project request: ${issues(parsed.error)}`,
        );
      const { projectId: brainId } = parsed.data;
      const asked = await lookupOf(brainId, new AbortController().signal);
      if (asked === 'aborted') return { kind: 'unreadable' };
      const found: LocalBrainLookup =
        asked === 'unfinished' ? { kind: 'unreadable', detail: CHECK_UNFINISHED } : asked;
      switch (found.kind) {
        case 'imported':
          return { kind: 'folder', folder: found.contentRoot };
        case 'converted':
        case 'legacy-database-only':
        case 'absent':
          return { kind: 'not-found' };
        case 'unbound':
        case 'unreadable':
          options.event?.(
            {
              event: 'brain-server.locate',
              projectId: brainId,
              connection: caller.id,
              result: found.kind,
              ...recordError(found),
            },
            `where a project lives could not be read for a window (${found.kind})`,
          );
          return { kind: 'unreadable' };
      }
    },
    connectionClosed(connection) {
      for (const wait of waits) {
        if (wait.connection !== connection.id) continue;
        wait.controller.abort();
        options.event?.(
          {
            event: 'brain-server.connection-closed',
            target: wait.target,
            waiterId: wait.waiterId,
            connection: connection.id,
          },
          "a window's connection closed while it waited on a project server start; the start was not canceled",
        );
      }
    },
  };
}
