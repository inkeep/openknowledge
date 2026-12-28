import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { okBugReportsDir } from '@inkeep/openknowledge';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { userGlobalSkillRoots } from '@inkeep/openknowledge-core/skills-catalog';
import {
  classifyTrashError,
  createOsProbe,
  type ExecFileLike,
  extractTrashDetail,
  type FolderLocationProbes,
  INSTALLED_AGENTS_SCHEMES,
  type InstalledAgentScheme,
  lookupAnswered,
  refuseUnsafeTrashLocation,
  type TrashItemRefusal,
} from '@inkeep/openknowledge-server';
import { z } from 'zod';
import type { HandoffStatsLine } from '../shared/ipc-channels.ts';
import { getLogger } from './desktop-logger.ts';
import type { EditorPresenceProbes } from './integrations-settings.ts';
import { isPathWithinBrain, validateSpawnPath } from './path-containment.ts';

export { isPathWithinBrain, validateSpawnPath };

const DEFAULT_PROBE_TIMEOUT_MS = 2000;
export const SETUP_PROBE_TIMEOUT_MS = process.platform === 'darwin' ? 30_000 : 10_000;

const appInfoSchema = z.object({ name: z.string(), path: z.string() }).nullable();
type AppInfo = z.infer<typeof appInfoSchema>;
const execFileAsync = promisify(execFile);

const macProtocolLookup = `ObjC.import('AppKit');
function run(argv) {
  return JSON.stringify(argv.map(appFor));
}
function appFor(address) {
  const url = $.NSURL.URLWithString(address);
  const app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url);
  if (app.isNil()) return null;
  const path = app.path;
  return {
    path: ObjC.unwrap(path),
    name: ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(path)),
  };
}`;

async function runMacProtocolLookup(urls: readonly string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', macProtocolLookup, ...urls],
    { signal, windowsHide: true },
  );
  return stdout;
}

export function createMacProtocolLookup(run = runMacProtocolLookup) {
  type Question = { url: string; signal: AbortSignal };
  let batch: { questions: Question[]; apps: Promise<AppInfo[]> } | undefined;
  return async (url: string, signal: AbortSignal): Promise<AppInfo> => {
    if (batch === undefined) {
      const questions: Question[] = [];
      const apps = Promise.resolve().then(async () => {
        batch = undefined;
        const urls = questions.map((question) => question.url);
        const lastToGiveUp = questions[questions.length - 1].signal;
        const answer: unknown = JSON.parse(await run(urls, lastToGiveUp));
        return appInfoSchema.array().length(urls.length).parse(answer);
      });
      batch = { questions, apps };
    }
    const index = batch.questions.push({ url, signal }) - 1;
    return (await batch.apps)[index];
  };
}

interface DetectProtocolDeps {
  platform: NodeJS.Platform;
  getApplicationInfoForProtocol: (url: string, signal: AbortSignal) => Promise<AppInfo>;
  runMacOsProbe?: (scheme: InstalledAgentScheme) => Promise<boolean>;
  runWindowsProbe?: (scheme: InstalledAgentScheme) => Promise<boolean>;
  runXdgMime?: (scheme: string, timeoutMs: number) => Promise<{ stdout: string; code: number }>;
  timeoutMs?: number;
}

function osProbe(platform: NodeJS.Platform, timeout: number) {
  return createOsProbe(platform, (file, args, opts, cb) => {
    (execFile as ExecFileLike)(file, args, { ...opts, timeout }, cb);
  });
}

function isInstalledAgentScheme(scheme: string): scheme is InstalledAgentScheme {
  return (INSTALLED_AGENTS_SCHEMES as readonly string[]).includes(scheme);
}

function xdgMimeReal(scheme: string, timeoutMs: number): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      'xdg-mime',
      ['query', 'default', `x-scheme-handler/${scheme}`],
      { timeout: timeoutMs, encoding: 'utf-8', windowsHide: true },
      (err, stdout) => {
        if (!lookupAnswered(err, 'xdg-mime')) {
          reject(err);
          return;
        }
        if (err) {
          resolve({ stdout: '', code: typeof err.code === 'number' ? err.code : 1 });
          return;
        }
        resolve({ stdout, code: 0 });
      },
    );
  });
}

type ProtocolDetection = { installed: boolean; displayName?: string };
const pendingMacDetections = new Map<string, Promise<ProtocolDetection>>();

export async function detectProtocol(
  deps: DetectProtocolDeps,
  scheme: string,
): Promise<ProtocolDetection> {
  const check = () =>
    detectProtocolOnce(deps, scheme).catch((cause: unknown) => {
      const timeout =
        (cause instanceof DOMException && cause.name === 'TimeoutError') ||
        (cause instanceof Error && 'killed' in cause && cause.killed === true);
      const message = `the check for a ${scheme} app ${timeout ? 'timed out' : 'failed'}`;
      getLogger('handoff').warn({ err: cause, scheme }, message);
      throw new Error(message, { cause });
    });
  if (deps.platform !== 'darwin') return check();
  const key = `${scheme} ${deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS}`;
  const pending = pendingMacDetections.get(key);
  if (pending) return pending;
  const detection = check().finally(() => {
    pendingMacDetections.delete(key);
  });
  pendingMacDetections.set(key, detection);
  return detection;
}

async function detectProtocolOnce(
  deps: DetectProtocolDeps,
  scheme: string,
): Promise<ProtocolDetection> {
  if (!/^[a-z][a-z0-9+.-]*$/i.test(scheme)) {
    return { installed: false };
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  if (deps.platform === 'darwin' || deps.platform === 'win32') {
    const controller = new AbortController();
    const deadline = Promise.withResolvers<null>();
    const lookup = () => deps.getApplicationInfoForProtocol(`${scheme}://`, controller.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const windowsLookup = deps.platform === 'win32' ? lookup() : undefined;
      timer = setTimeout(() => {
        deadline.resolve(null);
        controller.abort(new DOMException('Protocol lookup timed out', 'TimeoutError'));
      }, timeoutMs);
      const info = await Promise.race([deadline.promise, windowsLookup ?? lookup()]);
      if (info?.name && info.path) {
        return { installed: true, displayName: info.name };
      }
    } catch {
    } finally {
      clearTimeout(timer);
    }
    if (isInstalledAgentScheme(scheme)) {
      const probe =
        (deps.platform === 'darwin' ? deps.runMacOsProbe : deps.runWindowsProbe) ??
        osProbe(deps.platform, timeoutMs);
      if (await probe(scheme)) return { installed: true };
    }
    controller.signal.throwIfAborted();
    return { installed: false };
  }

  const runner = deps.runXdgMime ?? xdgMimeReal;
  const { stdout } = await runner(scheme, timeoutMs);
  return { installed: stdout.trim().length > 0 };
}

const EDITOR_PRESENCE_TTL_MS = 60_000;

export function createEditorPresenceProbe(
  deps: DetectProtocolDeps,
  resolveTerminalCliInstalledMap: () => Promise<EditorPresenceProbes['cliOnPath']>,
  getPinnedSchemes: () => ReadonlySet<string> | null,
  copilotHomePresent: () => boolean,
) {
  let editorPresenceCache: { at: number; value: Promise<EditorPresenceProbes> } | null = null;

  function probeEditorPresence(): Promise<EditorPresenceProbes> {
    const now = Date.now();
    if (editorPresenceCache && now - editorPresenceCache.at < EDITOR_PRESENCE_TTL_MS) {
      return editorPresenceCache.value;
    }
    const invalidate = () => {
      if (editorPresenceCache?.value === value) editorPresenceCache = null;
    };
    const value = probeEditorPresenceUncached(invalidate).catch((err) => {
      invalidate();
      throw err;
    });
    editorPresenceCache = { at: now, value };
    return value;
  }

  async function probeEditorPresenceUncached(
    invalidate: () => void,
  ): Promise<EditorPresenceProbes> {
    const pinnedSchemes = getPinnedSchemes();
    const copilotHome = copilotHomePresent();
    const [cliOnPath, ...schemes] = await Promise.all([
      resolveTerminalCliInstalledMap().catch(() => ({})),
      ...(
        [
          'claude',
          'codex',
          'cursor',
          'lmstudio',
          'vscode',
          'antigravity',
          'antigravity-ide',
        ] as const
      ).map((scheme) =>
        scheme === 'vscode' && !copilotHome
          ? Promise.resolve(false)
          : pinnedSchemes !== null
            ? Promise.resolve(pinnedSchemes.has(scheme))
            : detectProtocol(deps, scheme).then(
                (result) => result.installed,
                () => undefined,
              ),
      ),
    ]);
    if (schemes.includes(undefined)) invalidate();
    return {
      cliOnPath,
      schemeHandler: {
        'claude-code': schemes[0],
        codex: schemes[1],
        cursor: schemes[2],
        'lm-studio': schemes[3],
        copilot: schemes[4],
        antigravity: schemes[5],
        'antigravity-ide': schemes[6],
      },
    };
  }

  return probeEditorPresence;
}

type ShowItemInFolderOutcome =
  | { ok: true }
  | { ok: false; reason: 'invalid-format' | 'no-project-bound' | 'out-of-project' };

export function revealAllowedRoots(): string[] {
  return [okBugReportsDir(), ...userGlobalSkillRoots()];
}

interface ShowItemInFolderDeps {
  readonly platform: NodeJS.Platform;
  readonly projectPath: string | undefined;
  readonly allowedRoots?: readonly string[];
  readonly showItemInFolder: (path: string) => void;
}

export function showItemInFolder(
  deps: ShowItemInFolderDeps,
  path: string,
): ShowItemInFolderOutcome {
  if (!validateSpawnPath(path, deps.platform)) {
    return { ok: false, reason: 'invalid-format' };
  }
  const withinAllowedRoot = (deps.allowedRoots ?? []).some((root) =>
    isPathWithinBrain(path, root, deps.platform),
  );
  if (!withinAllowedRoot) {
    if (deps.projectPath === undefined) {
      return { ok: false, reason: 'no-project-bound' };
    }
    if (!isPathWithinBrain(path, deps.projectPath, deps.platform)) {
      return { ok: false, reason: 'out-of-project' };
    }
  }
  deps.showItemInFolder(path);
  return { ok: true };
}

type TrashItemOutcome = { ok: true } | ({ ok: false } & TrashItemRefusal);

interface TrashItemDeps {
  readonly platform: NodeJS.Platform;
  readonly realpath: (path: string) => string;
  readonly trashItem: (path: string) => Promise<void>;
}

export { extractTrashDetail };

export async function moveItemToTrash(
  deps: TrashItemDeps,
  absPath: string,
  admit: ((resolvedPath: string) => boolean) | undefined,
  refuse: (resolvedPath: string) => TrashItemRefusal | null = () => null,
): Promise<TrashItemOutcome> {
  if (!validateSpawnPath(absPath, deps.platform)) {
    return { ok: false, reason: 'path-escape', detail: 'invalid path format' };
  }
  if (admit === undefined) {
    return { ok: false, reason: 'path-escape', detail: 'no project bound' };
  }
  let resolved: string;
  try {
    resolved = deps.realpath(absPath);
  } catch (err) {
    return { ok: false, reason: 'not-found', detail: extractTrashDetail(err) };
  }
  if (!admit(resolved)) {
    return { ok: false, reason: 'path-escape' };
  }
  const refusal = refuse(resolved);
  if (refusal !== null) {
    return { ok: false, ...refusal };
  }
  try {
    await deps.trashItem(resolved);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: classifyTrashError(err),
      detail: extractTrashDetail(err),
    };
  }
}

interface BoundFolderTrashDeps extends Omit<TrashItemDeps, 'projectPath'> {
  readonly location?: Omit<FolderLocationProbes, 'platform'>;
}

function refuseUnsafeLocation(
  deps: BoundFolderTrashDeps,
  instead: string,
): (resolved: string) => TrashItemRefusal | null {
  return refuseUnsafeTrashLocation({ ...deps.location, platform: deps.platform }, instead);
}

export function trashBoundFolder(
  deps: BoundFolderTrashDeps,
  folder: string,
  admit: () => boolean,
): Promise<TrashItemOutcome> {
  return moveItemToTrash(
    deps,
    folder,
    admit,
    refuseUnsafeLocation(deps, 'Choose Stop syncing instead'),
  );
}

export function trashBrainFolder(
  deps: BoundFolderTrashDeps,
  folder: string,
  admit: () => boolean,
): Promise<TrashItemOutcome> {
  return moveItemToTrash(
    deps,
    folder,
    admit,
    refuseUnsafeLocation(deps, 'Delete the brain and keep its folder instead'),
  );
}

interface RecordHandoffDeps {
  readonly homedir: () => string;
  readonly appendFile: (path: string, content: string) => Promise<void>;
  readonly mkdir?: (path: string) => Promise<void>;
  readonly warn?: (message: string) => void;
}

export const STATS_FILE_NAME = 'stats.jsonl';

export async function recordHandoff(
  deps: RecordHandoffDeps,
  line: HandoffStatsLine,
): Promise<void> {
  const home = deps.homedir();
  const dir = openKnowledgeUserHomeDir(home);
  const file = join(dir, STATS_FILE_NAME);
  const json = `${JSON.stringify(line)}\n`;

  const warn = deps.warn ?? ((m: string) => console.warn(m));
  try {
    if (deps.mkdir) {
      await deps.mkdir(dir);
    }
    await deps.appendFile(file, json);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warn(`[handoff] recordHandoff failed (telemetry skipped): ${reason}`);
  }
}
