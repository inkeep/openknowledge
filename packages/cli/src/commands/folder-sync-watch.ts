import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type ControlClient,
  classifyFolderState,
  type FolderSyncOutcome,
} from '@inkeep/openknowledge-core/server';
import { z } from 'zod';
import {
  commandWord,
  FOLDER_SYNC_HOLD_REQUEST,
  FOLDER_SYNC_RELEASE_REQUEST,
  FOLDER_SYNC_RELEASE_TIMEOUT_MS,
  FolderSyncReleaseReplySchema,
} from '../background-host/sync/folder-sync-running.ts';
import { EXIT } from '../brain/generator/exit-codes.ts';
import { type FolderSyncUnavailable, folderSyncProgress } from './folder-sync.ts';
import { FOLDER_CALL_TIMEOUT_MS, folderListingSchema } from './host-control.ts';

export const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;

export interface FolderSyncWatchDeps {
  readonly folder: string;
  readonly cliCommand: string;
  readonly connect: (start: boolean) => Promise<ControlClient | FolderSyncUnavailable>;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly onSignal: (listener: (signal: 'SIGINT' | 'SIGTERM') => void) => () => void;
  readonly exit: (code: number) => void;
  readonly clock?: () => Date;
}

const StateEventSchema = z.object({
  kind: z.literal('state'),
  projectUrl: z.string(),
  state: z.unknown(),
  folder: z.string().optional(),
  bindingRetained: z.boolean().optional(),
});

const RETRIED: ReadonlySet<FolderSyncUnavailable['unavailable']> = new Set([
  'not-running',
  'stopping',
]);

type WatchEnd = { readonly kind: 'signal' } | { readonly kind: 'exit'; readonly code: number };

type Attached =
  | { readonly kind: 'attached' }
  | {
      readonly kind: 'failed';
      readonly retry: boolean;
      readonly code: number;
      readonly message: string;
    };

function lineFor(
  outcome: FolderSyncOutcome,
  state: CloudFolderState,
  brainUrl: string,
  cliCommand: string,
): string {
  switch (outcome.kind) {
    case 'settled':
      return 'up to date';
    case 'progressing':
      return (
        folderSyncProgress(state) ??
        (state.pending > 0
          ? `syncing ${state.pending} ${state.pending === 1 ? 'change' : 'changes'}`
          : state.phase)
      );
    case 'blocked':
      if (state.phase === 'paused' && state.pauseReason === null && !state.safety?.holds.length)
        return 'paused';
      return outcome.code === 'offline'
        ? 'offline: sync resumes when Cloud can be reached'
        : `paused (${outcome.code}): run \`${cliCommand} folder-sync status --brain ${brainUrl}\` to see what it needs`;
  }
}

function timeOf(date: Date): string {
  return date.toTimeString().slice(0, 8);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stateFolderOf(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null || !('folder' in state)) return undefined;
  return typeof state.folder === 'string' ? state.folder : undefined;
}

export async function watchFolderSync(deps: FolderSyncWatchDeps): Promise<number> {
  const clock = deps.clock ?? (() => new Date());
  let stopping = false;
  let control: ControlClient | null = null;
  let attaching: Promise<Attached> | null = null;
  let last = '';
  const { promise: ended, resolve: end } = Promise.withResolvers<WatchEnd>();
  const say = (text: string) => deps.out(`${timeOf(clock())} ${text}\n`);
  const print = (state: CloudFolderState | null, url: string) => {
    if (stopping) return;
    const line =
      state === null ? 'paused' : lineFor(classifyFolderState(state), state, url, deps.cliCommand);
    if (line === last) return;
    last = line;
    say(line);
  };
  const printOwnState = (state: unknown, url: string) => {
    if (state === undefined) return;
    if (state === null) {
      print(null, url);
      return;
    }
    print(stateFolderOf(state) === deps.folder ? (state as CloudFolderState) : null, url);
  };
  const pause = (ms: number) =>
    new Promise<void>((done) => {
      const timer = setTimeout(done, ms);
      void ended.then(() => {
        clearTimeout(timer);
        done();
      });
    });

  const attach = async (start: boolean): Promise<Attached> => {
    const connected = await deps.connect(start);
    if ('unavailable' in connected)
      return {
        kind: 'failed',
        retry: RETRIED.has(connected.unavailable),
        code: EXIT.service,
        message: connected.message,
      };
    try {
      let subscribedBrainUrl: string | null = null;
      const bufferedEvents: unknown[] = [];
      let verifying = false;
      let recheck = false;
      const stopUnbound = () => {
        if (stopping) return;
        stopping = true;
        deps.err(`${deps.folder} is not synced on this computer.\n`);
        end({ kind: 'exit', code: EXIT.refused });
      };
      const verifyStillSynced = async (brainUrl: string) => {
        if (stopping || control !== connected) return;
        if (verifying) {
          recheck = true;
          return;
        }
        verifying = true;
        try {
          do {
            recheck = false;
            let currentListed: z.infer<typeof folderListingSchema>;
            try {
              currentListed = folderListingSchema.parse(
                await connected.request('folder-states', {}, { timeoutMs: FOLDER_CALL_TIMEOUT_MS }),
              );
            } catch (error) {
              if (stopping || control !== connected) return;
              control = null;
              connected.close();
              say(`could not check folder sync (${messageOf(error)}); reconnecting`);
              void reconnect();
              return;
            }
            if (stopping || control !== connected) return;
            const current = currentListed?.find((entry) => entry.folder === deps.folder);
            if (current === undefined) {
              stopUnbound();
              return;
            }
            printOwnState(current.state, brainUrl);
          } while (recheck && !stopping && control === connected);
        } finally {
          verifying = false;
        }
      };
      const handleEvent = (event: unknown, brainUrl: string) => {
        if (stopping || control !== connected) return;
        const parsed = StateEventSchema.safeParse(event);
        if (!parsed.success || parsed.data.projectUrl !== brainUrl) return;
        if (parsed.data.state !== null) {
          const eventFolder = stateFolderOf(parsed.data.state) ?? parsed.data.folder;
          if (eventFolder === deps.folder) {
            print(parsed.data.state as CloudFolderState, brainUrl);
          } else {
            void verifyStillSynced(brainUrl);
          }
          return;
        }
        if (parsed.data.folder !== undefined && parsed.data.folder !== deps.folder) return;
        if (parsed.data.bindingRetained) {
          print(null, brainUrl);
          return;
        }
        if (parsed.data.folder === deps.folder) {
          stopUnbound();
          return;
        }
        void verifyStillSynced(brainUrl);
      };
      await connected.subscribe(['folders'], (_topic, event) => {
        if (subscribedBrainUrl === null) {
          bufferedEvents.push(event);
          return;
        }
        handleEvent(event, subscribedBrainUrl);
      });
      const listed = folderListingSchema.parse(
        await connected.request('folder-states', {}, { timeoutMs: FOLDER_CALL_TIMEOUT_MS }),
      );
      const binding = listed?.find((entry) => entry.folder === deps.folder);
      if (binding === undefined) {
        connected.close();
        return {
          kind: 'failed',
          retry: false,
          code: EXIT.refused,
          message: `${deps.folder} is not synced on this computer.`,
        };
      }
      await connected.request(FOLDER_SYNC_HOLD_REQUEST, {}, { timeoutMs: FOLDER_CALL_TIMEOUT_MS });
      control = connected;
      const { projectUrl: brainUrl } = binding;
      subscribedBrainUrl = brainUrl;
      connected.onClose(() => {
        if (control !== connected || stopping) return;
        control = null;
        say('the background process went away; reconnecting');
        void reconnect();
      });
      printOwnState(binding.state, brainUrl);
      for (const buffered of bufferedEvents.splice(0)) handleEvent(buffered, brainUrl);
      return { kind: 'attached' };
    } catch (error) {
      if (control === connected) control = null;
      connected.close();
      return { kind: 'failed', retry: true, code: EXIT.service, message: messageOf(error) };
    }
  };

  const reconnect = async () => {
    for (const delayMs of RECONNECT_DELAYS_MS) {
      await pause(delayMs);
      if (stopping) return;
      attaching = attach(false);
      const outcome = await attaching;
      if (outcome.kind === 'attached') {
        say('reconnected');
        return;
      }
      if (!outcome.retry) {
        deps.err(`${outcome.message}\n`);
        end({ kind: 'exit', code: outcome.code });
        return;
      }
      deps.err(`${timeOf(clock())} could not reconnect: ${outcome.message}\n`);
    }
    deps.err(
      `The background process did not come back, so nothing keeps ${deps.folder} in sync now. Run \`${deps.cliCommand} brains sync_folder --op.folder ${commandWord(deps.folder)} --watch\` to start it again.\n`,
    );
    end({ kind: 'exit', code: EXIT.service });
  };

  const release = async (): Promise<number> => {
    const held = control as ControlClient | null;
    if (held === null) {
      deps.out(
        'Stopped watching. No background process was attached, so there was nothing to release.\n',
      );
      return EXIT.ok;
    }
    deps.out(
      `Stopping: waiting for the background process to stop folder sync and release ${deps.folder}...\n`,
    );
    try {
      const answer = FolderSyncReleaseReplySchema.parse(
        await held.request(
          FOLDER_SYNC_RELEASE_REQUEST,
          {},
          { timeoutMs: FOLDER_SYNC_RELEASE_TIMEOUT_MS },
        ),
      );
      if (answer.syncing) {
        deps.out('Stopped watching. The app or another command still keeps this folder in sync.\n');
        return EXIT.ok;
      }
      if (!answer.released) {
        deps.err(
          `Stopped watching, but folder edits not yet saved still hold ${deps.folder}; the background process releases it once they are saved.\n`,
        );
        return EXIT.service;
      }
      deps.out(
        'Stopped. The background process stopped folder sync for every folder it was syncing and released this one.\n',
      );
      return EXIT.ok;
    } catch (error) {
      deps.err(
        `Stopped watching, but the background process did not confirm that it released ${deps.folder}: ${messageOf(error)}. The folder may still be locked.\n`,
      );
      return EXIT.service;
    } finally {
      held.close();
    }
  };

  const unsubscribe = deps.onSignal((signal) => {
    if (!stopping) {
      stopping = true;
      end({ kind: 'signal' });
      return;
    }
    control?.close();
    deps.exit(signal === 'SIGINT' ? EXIT.cancelled : EXIT.terminated);
  });
  try {
    attaching = attach(true);
    const first = await attaching;
    if (first.kind === 'failed') {
      deps.err(`${first.message}\n`);
      return first.code;
    }
    if (!stopping)
      deps.out(
        `Syncing ${deps.folder}. Press Ctrl-C to stop; the background process keeps folders in sync until then.\n`,
      );
    const outcome = await ended;
    if (outcome.kind === 'exit') {
      (control as ControlClient | null)?.close();
      return outcome.code;
    }
    await attaching;
    return await release();
  } finally {
    unsubscribe();
  }
}
