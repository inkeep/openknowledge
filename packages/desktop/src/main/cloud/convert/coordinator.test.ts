import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { brotliDecompressSync } from 'node:zlib';
import {
  CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS,
  CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES,
  CLOUD_UPLOAD_SLOT_HOLD_SECONDS,
} from '@inkeep/openknowledge-core/asset-constants';
import { CloudAuthError, createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import {
  CLOUD_RELEASE_PATH,
  CLOUD_REQUEST_MAX_BYTES,
} from '@inkeep/openknowledge-core/cloud-constants';
import type {
  CloudConvertStartInput,
  CloudConvertStatus,
  CloudConvertWaiting,
  CloudFolderBindResult,
  CloudOpenResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type WorkspacePermission,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { IMPORT_FORMAT_VERSION } from '@inkeep/openknowledge-core/public-api/import-records';
import { BRAIN_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { HOLD_TYPING_FOR_MOVE, MOVE_TO_CLOUD_ENDED } from '@inkeep/openknowledge-core/shell-bridge';
import { BrainConvertedError, LocalBrainHeldByOpenError } from '@inkeep/openknowledge-local-brain';
import { NamedBrainConvertedError } from '@inkeep/openknowledge-node-sqlite-host/named-brain-metadata';
import type { RetireOutcome } from '@inkeep/openknowledge-server';
import * as localServer from '@inkeep/openknowledge-server';
import { migrations } from '@inkeep/openknowledge-sqlite-storage/db/migrations.generated';
import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type {
  ConvertBrainRef,
  ConvertExportSummary,
  ConvertHostRequest,
  ConvertHostResults,
  ConvertInventory,
  ConvertReceipt,
} from '../../../shared/convert-host-protocol.ts';
import { landingRig } from '../../landing/landing.test-helper.ts';
import { localBrain } from '../../landing/references.test-helper.ts';
import {
  type CloudConvertCoordinatorDeps,
  type ConvertHostClient,
  type ConvertWindowBrain,
  classifyConvertError,
  compareConvertReceipts,
  createCloudConvertCoordinator,
} from './coordinator.ts';
import { createDesktopConvertCoordinator, createFileConversionJournal } from './desktop-convert.ts';
import { ConvertHostRequestError } from './errors.ts';
import * as hostClient from './host-client.ts';
import { CloudImportHttpError } from './import-client.ts';
import { type ConversionJournalEntry, createConversionJournal } from './journal.ts';
import { createMoveWindows } from './move-windows.ts';

const ORIGIN = 'https://cloud.example';
const ISSUER = 'https://control-plane.cloud-auth.example/auth';
const BRAIN_ID = '22222222-2222-4222-8222-222222222222';
const BRAIN_URL = `${ORIGIN}/brains/${BRAIN_ID}`;
const OWNER = 'CloudOwner000000000000000000AbCd';
const LOCAL_ID = 'local-11111111-1111-4111-8111-111111111111';
const WINDOW = 41;
function answeredWorkspace(
  workspaceReadOnly: boolean,
  granted: readonly WorkspacePermission[],
  brainLimitReached = false,
  membershipChangeUnsettled = false,
) {
  const capabilities = workspaceCapabilities(
    workspaceCapabilityInputs({
      workspaceReadOnly,
      membershipChangeUnsettled,
      ...(brainLimitReached && { limits: { brainCount: { used: 1, maximum: 1 } } }),
      permissions: { membership: 'applied', granted: new Set([...granted, 'can_create_brains']) },
    }),
  ).capabilities;
  return { capabilities };
}

const BRAIN_LIMIT = {
  code: 'PLAN_LIMIT',
  message:
    'This workspace has reached its plan limit of 3 projects. Ask a workspace owner to upgrade the plan.',
  data: { limit: 'brainCount', maximum: 3, reasons: ['plan_limit'] },
};

const RECEIPT: ConvertReceipt = {
  formatVersion: 1,
  digest: 'a'.repeat(64),
  counts: { docs: 2, updates: 5 },
  documents: [
    { documentId: 'd1', digest: 'b'.repeat(64) },
    { documentId: 'd2', digest: 'c'.repeat(64) },
  ],
};

const BRAIN: ConvertBrainRef = {
  kind: 'folder',
  projectDir: '/work/notes',
  contentDir: '/work/notes',
  name: 'notes',
};

const INPUT: CloudConvertStartInput = {
  workspaceId: 'ws-1',
  name: 'Team notes',
  alias: 'team-notes',
  audience: 'restricted',
  include: { history: true, comments: true, attachments: true, settings: true },
  maxFileBytes: 20 * 1024 * 1024,
};

const CHOSEN_DESTINATION = {
  workspaceId: 'ws-1',
  name: 'Team notes',
  audience: 'restricted',
} as const;

function inventory(overrides: Partial<ConvertInventory> = {}): ConvertInventory {
  return {
    localBrainId: localBrain(1).brainId,
    projectName: 'notes',
    projectDescription: '',
    latestSpaceBytes: 2048,
    historySpaceBytes: 6144,
    counts: { documents: 2, historyEntries: 5, comments: 1, attachments: 1 },
    privateCommentsFromOthers: 0,
    readOnlyPages: { count: 0, examples: [] },
    staysLocal: [],
    blockers: [],
    waiting: [],
    settings: { 'validation.links': 'on' },
    ...overrides,
  };
}

const EXPORTED: ConvertExportSummary = {
  manifestFile: '/tmp/out/manifest.json',
  batchFiles: ['/tmp/out/batch-1.json', '/tmp/out/batch-2.json', '/tmp/out/batch-3.json'],
  attachments: [
    {
      relPath: 'images/diagram.png',
      absPath: '/work/notes/images/diagram.png',
      size: 3,
      sha256: 'd'.repeat(64),
      contentType: 'image/png',
    },
  ],
  folderSyncFiles: [],
  localOnlyAttachments: ['media/huge.zip'],
  keptAttachments: [],
  seedFile: '/tmp/out/seed.json',
  seedDocuments: 2,
  settings: { 'validation.links': 'on' },
  waiting: [],
  storageBytes: { documentStorage: 40, assetStorage: 3 },
};

const BROKEN_SETTINGS_FILE = {
  file: '/work/notes/.openknowledge/config.yml',
  line: 3,
  column: 1,
};

interface FakeCloudOptions {
  readonly onCreated?: (count: number) => void;
  readonly otherBrains?: Readonly<Record<string, { readonly name: string }>>;
  readonly userId?: () => string;
  readonly cloudRelease?: () => Promise<Response>;
  readonly createStatus?: number;
  readonly createRefusal?: {
    readonly code: string;
    readonly message: string;
    readonly data?: unknown;
  };
  readonly createReplayStatus?: number;
  readonly canManageBilling?: boolean;
  readonly brainLimitReached?: boolean;
  readonly membershipChangeUnsettled?: boolean;
  readonly workspacesStatus?: number;
  readonly accountStatusSequence?: readonly number[];
  readonly sealMismatch?: boolean;
  readonly outOfOrderOnce?: boolean;
  readonly batchContentEncodings?: readonly string[] | null;
  readonly batchDelay?: () => Promise<void>;
  readonly assetGate?: (upload: {
    readonly relPath: string;
    readonly sha256: string;
  }) => Promise<Response | undefined>;
  readonly brainReadDelay?: () => Promise<void>;
  readonly brainRetryAfterSeconds?: readonly number[];
  readonly creationPendingWhile?: (creates: number) => boolean;
  readonly creationFails?: boolean;
  readonly creationFailsAfterAccept?: boolean;
  readonly deleteStatus?: number;
  readonly deleteRefusedWhilePending?: boolean;
  readonly brainGone?: boolean;
  readonly importSealed?: boolean;
  readonly abortDelay?: () => Promise<void>;
  readonly aliasPreviewRefusal?: { readonly status: number; readonly body: unknown };
  readonly accountDeactivated?: boolean;
  readonly registerRefusal?: () => Response;
  readonly workspaceUsage?: Readonly<
    Record<
      'documentStorage' | 'assetStorage',
      { readonly used: number; readonly limit: number | null }
    >
  >;
  readonly workspaceUsageStatus?: number;
  readonly workspaceUsageLater?: WorkspaceUsageFixture | number;
  readonly settingsRefusals?: readonly (403 | 429 | 503)[];
}

type WorkspaceUsageFixture = NonNullable<FakeCloudOptions['workspaceUsage']>;

const ROOMY_WORKSPACE = {
  documentStorage: { used: 0, limit: 1_000_000_000 },
  assetStorage: { used: 0, limit: 10_000_000_000 },
} as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function rateLimitResponse(retryAfterSeconds: number): Response {
  return Response.json(
    {
      code: 'TOO_MANY_REQUESTS',
      message: 'Too Many Requests',
      data: { type: 'urn:openknowledge:error:rate-limited' },
    },
    {
      status: 429,
      headers: { 'retry-after': String(retryAfterSeconds), 'x-request-id': 'req-throttled' },
    },
  );
}

function importRefusal(
  status: number,
  code: string,
  message: string,
  data?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { code, message, ...(data === undefined ? {} : { data }) },
    { status, headers },
  );
}

const IMPORTS_PATH = `/v1/brains/${BRAIN_ID}/imports/`;
const SETTINGS_PATH = `/v1/brains/${BRAIN_ID}/settings`;
const IMPORT_ROUTE = new RegExp(`^${IMPORTS_PATH}([^/]+)(?:/batches/([0-9]+)|/(asset|seal))?$`);
const IMPORT_CANCELLED = expect.stringMatching(new RegExp(`^DELETE ${IMPORTS_PATH}[^/]+$`));

const LOCAL_MIGRATION_HASHES = migrations.map(({ hash }) => hash);
const IMPORT_VERSIONS = { min: IMPORT_FORMAT_VERSION, max: IMPORT_FORMAT_VERSION };

function createFakeCloud(options: FakeCloudOptions = {}) {
  const log: string[] = [];
  const batches: number[] = [];
  const batchEncodings: (string | null)[] = [];
  let outOfOrderSent = false;
  let deleted = false;
  let importSealed = options.importSealed === true;
  let workspaceUsageReads = 0;
  let importing = false;
  let appliedBatches = 0;
  const storedAssets = new Map<string, string>();
  let accountReads = 0;
  let brainReads = 0;
  let settingsChange: unknown = null;
  let settingsWrites = 0;
  const chosenSettings: Record<string, unknown> = {};
  let brainName = INPUT.name;
  let brainDescription = '';
  const createKeys: string[] = [];
  let replayRefused = false;
  const createAudiences: unknown[] = [];
  const createBodies: Record<string, unknown>[] = [];
  const aliasPreviews: string[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const method = init.method ?? 'GET';
    const path = parsed.pathname;
    const contentEncoding = new Headers(init.headers).get('content-encoding');
    const text =
      contentEncoding === 'br' && init.body instanceof Uint8Array
        ? brotliDecompressSync(init.body).toString()
        : init.body;
    const body = typeof text === 'string' ? JSON.parse(text) : null;
    log.push(`${method} ${path}`);
    if (parsed.origin !== ORIGIN) return new Response('Forbidden', { status: 403 });
    if (path === CLOUD_RELEASE_PATH)
      return options.cloudRelease === undefined
        ? json({ migrationHashes: LOCAL_MIGRATION_HASHES, importFormatVersions: IMPORT_VERSIONS })
        : options.cloudRelease();
    if (path === '/v1/me') {
      const status = options.accountStatusSequence?.[accountReads++] ?? 200;
      if (status === 429) return rateLimitResponse(60);
      if (status !== 200)
        return json(
          {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Unavailable',
            data: { requestId: 'req-outage' },
          },
          status,
        );
      return json({
        id: options.userId?.() ?? OWNER,
        name: 'Owner',
        email: 'owner@example.com',
        image: null,
        imageSource: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        companyDomain: null,
        deactivatedAt: null,
      });
    }
    if (path === '/v1/workspaces' && options.accountDeactivated === true)
      return json(
        {
          code: 'FORBIDDEN',
          message: 'This account was deleted.',
          data: { reason: 'account_deactivated' },
        },
        403,
      );
    if (path === '/v1/workspaces' && (options.workspacesStatus ?? 200) >= 500)
      return json(
        {
          code: 'SERVICE_UNAVAILABLE',
          message: 'The control plane is unavailable',
          data: { requestId: 'req-outage' },
        },
        options.workspacesStatus,
      );
    if (path === '/v1/workspaces')
      return json({
        items: [
          {
            id: 'ws-1',
            name: 'Acme',
            alias: 'acme',
            role: 'member',
            ...answeredWorkspace(
              false,
              options.canManageBilling === true ? ['can_manage_billing'] : [],
              options.brainLimitReached === true,
            ),
          },
          {
            id: 'ws-2',
            name: 'Other',
            alias: 'other',
            role: 'owner',
            ...answeredWorkspace(
              true,
              [
                'can_invite_members',
                'can_manage_members',
                'can_manage_billing',
                'can_update',
                'can_delete',
              ],
              false,
              options.membershipChangeUnsettled === true,
            ),
          },
        ],
        nextCursor: null,
      });
    if (path === '/v1/workspaces/ws-1' && method === 'GET') {
      expect(parsed.searchParams.get('includeUsage')).toBe('true');
      workspaceUsageReads += 1;
      const later = workspaceUsageReads > 1 ? options.workspaceUsageLater : undefined;
      const status = typeof later === 'number' ? later : (options.workspaceUsageStatus ?? 200);
      if (status !== 200)
        return json(
          {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Billing data is unavailable',
            data: { requestId: 'req-usage' },
          },
          status,
        );
      const usage =
        (typeof later === 'object' ? later : undefined) ??
        options.workspaceUsage ??
        ROOMY_WORKSPACE;
      return json({
        id: 'ws-1',
        name: 'Acme',
        alias: 'acme',
        role: 'member',
        ...answeredWorkspace(
          false,
          options.canManageBilling === true ? ['can_manage_billing'] : [],
        ),
        usage: {
          documentStorage: { unit: 'bytes', status: 'within', ...usage.documentStorage },
          assetStorage: { unit: 'bytes', status: 'within', ...usage.assetStorage },
          brainCount: { unit: 'count', used: 1, limit: null, status: 'within' },
        },
      });
    }
    if (path === '/v1/workspaces/ws-1/brains' && method === 'POST') {
      if (options.createRefusal !== undefined) return json({ ...options.createRefusal }, 409);
      if (options.createStatus === 409)
        return json({ code: 'CONFLICT', message: 'alias taken', data: { requestId: 'r' } }, 409);
      expect(body.contentSource).toBe('local_import');
      brainName = body.name;
      brainDescription = body.description ?? '';
      const refuseReplay =
        options.createReplayStatus !== undefined && createKeys.length === 1 && !replayRefused;
      createKeys.push(body.idempotencyKey);
      if (refuseReplay) {
        replayRefused = true;
        if (options.createReplayStatus === 401)
          return json({ code: 'UNAUTHORIZED', message: 'Sign in again.' }, 401);
        if (options.createReplayStatus === 429) return rateLimitResponse(60);
        return json({ message: 'Cloud is busy' }, options.createReplayStatus);
      }
      createAudiences.push(body.audience);
      createBodies.push(body);
      options.onCreated?.(createBodies.length);
      return json(
        {
          kind: 'cloud',
          id: BRAIN_ID,
          brainId: BRAIN_ID,
          workspaceId: 'ws-1',
          name: brainName,
          alias: 'team-notes',
          description: '',
          status: options.creationFails === true ? 'failed' : 'pending',
        },
        201,
      );
    }
    if (path === '/v1/workspaces/ws-1/brain-aliases/preview') {
      const name = parsed.searchParams.get('name') ?? '';
      aliasPreviews.push(name);
      if (options.aliasPreviewRefusal !== undefined)
        return json(options.aliasPreviewRefusal.body, options.aliasPreviewRefusal.status);
      return json({ alias: `${name.toLowerCase().replaceAll(/ +/g, '-')}-2` });
    }
    const other = options.otherBrains?.[path.replace('/v1/brains/', '')];
    if (other !== undefined && method === 'GET') {
      const brainId = path.replace('/v1/brains/', '');
      return json({
        kind: 'cloud',
        id: brainId,
        brainId,
        workspaceId: 'ws-1',
        name: other.name,
        alias: other.name.toLowerCase(),
        description: '',
        status: 'ready',
        origin: `${ORIGIN}/brains/${brainId}`,
      });
    }
    if (path === `/v1/brains/${BRAIN_ID}` && options.brainGone === true)
      return json({ code: 'NOT_FOUND', message: 'Project not found' }, 404);
    if (path === `/v1/brains/${BRAIN_ID}` && method === 'GET') {
      await options.brainReadDelay?.();
      const retryAfter = options.brainRetryAfterSeconds?.[brainReads++];
      if (retryAfter !== undefined) return rateLimitResponse(retryAfter);
      const pending = options.creationPendingWhile?.(createKeys.length) ?? false;
      return json({
        kind: 'cloud',
        id: BRAIN_ID,
        brainId: BRAIN_ID,
        workspaceId: 'ws-1',
        name: brainName,
        alias: 'team-notes',
        description: brainDescription,
        ...(options.creationFails === true || options.creationFailsAfterAccept === true
          ? { status: 'failed' }
          : pending
            ? { status: 'pending' }
            : { status: 'ready', origin: BRAIN_URL }),
      });
    }
    if (path === `/v1/brains/${BRAIN_ID}` && method === 'PATCH') {
      brainName = body.name;
      if (body.description !== undefined) brainDescription = body.description;
      return json({
        brainId: BRAIN_ID,
        workspaceId: 'ws-1',
        name: brainName,
        alias: INPUT.alias,
      });
    }
    if (path === `/v1/brains/${BRAIN_ID}` && method === 'DELETE') {
      expect(parsed.searchParams.has('revision')).toBe(false);
      expect(parsed.searchParams.get('expectedWorkspaceId')).toBe('ws-1');
      const refusedWhilePending =
        options.deleteRefusedWhilePending === true &&
        (options.creationPendingWhile?.(createKeys.length) ?? false);
      if (refusedWhilePending)
        return json({ code: 'CONFLICT', message: 'Brain is setting up' }, 409);
      if (options.deleteStatus !== undefined && options.deleteStatus >= 400)
        return json(
          {
            code: 'CONFLICT',
            message: 'Brain access is blocked',
          },
          options.deleteStatus,
        );
      deleted = true;
      return json({ brainId: BRAIN_ID });
    }
    if (
      path.startsWith(`/v1/brains/${BRAIN_ID}/`) &&
      !path.startsWith(IMPORTS_PATH) &&
      !importSealed
    )
      return new Response(
        JSON.stringify({ code: 'brain-importing', message: 'This brain is still being set up' }),
        { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '5' } },
      );
    if (path === SETTINGS_PATH) {
      if (method === 'PATCH') {
        const refusal = options.settingsRefusals?.[settingsWrites++];
        if (refusal === 429) return rateLimitResponse(60);
        if (refusal !== undefined)
          return json(
            { code: refusal === 403 ? 'FORBIDDEN' : 'SERVICE_UNAVAILABLE', message: 'Refused' },
            refusal,
          );
        settingsChange = body;
        Object.assign(chosenSettings, body.set);
      }
      return json({
        settings: Object.fromEntries(
          BRAIN_SETTINGS.map((setting) => [
            setting.name,
            {
              value: chosenSettings[setting.name] ?? setting.default,
              source: setting.name in chosenSettings ? 'chosen' : 'default',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          ]),
        ),
      });
    }
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer import-api-token');
    const route = IMPORT_ROUTE.exec(path);
    if (route === null)
      return importRefusal(404, 'NOT_FOUND', 'No import route has this path', {
        type: 'urn:openknowledge:error:not-found',
      });
    const [, id, batchSegment, step] = route;
    if (batchSegment !== undefined && method === 'PUT') {
      const batchNumber = Number(batchSegment);
      expect(body.batch).not.toHaveProperty('seq');
      await options.batchDelay?.();
      if (options.outOfOrderOnce && !outOfOrderSent && batchNumber === 2) {
        outOfOrderSent = true;
        return importRefusal(409, 'IMPORT_BATCH_OUT_OF_ORDER', 'Batches must arrive in order', {
          expectedBatchNumber: 3,
          batches: 3,
        });
      }
      batches.push(batchNumber);
      batchEncodings.push(contentEncoding);
      appliedBatches = batchNumber;
      return json({ nextBatchNumber: batchNumber + 1 });
    }
    if (step === 'asset' && method === 'PUT') {
      const relPath = parsed.searchParams.get('path');
      const sha256 = new Headers(init.headers).get('openknowledge-sha256');
      if (relPath === null || sha256 === null)
        return importRefusal(400, 'BAD_REQUEST', 'The path query parameter is required', {
          type: 'urn:openknowledge:error:invalid-request',
        });
      const answer = await options.assetGate?.({ relPath, sha256 });
      if (answer !== undefined) return answer;
      storedAssets.set(relPath, sha256);
      return json({ path: 'images/diagram.png', sha256: 'd'.repeat(64), deduped: false });
    }
    if (step === 'seal' && method === 'POST') {
      expect(body.expectedDigest).toBe(RECEIPT.digest);
      if (options.sealMismatch)
        return importRefusal(409, 'IMPORT_RECEIPT_MISMATCH', 'mismatch', {
          receipt: { ...RECEIPT, digest: 'f'.repeat(64), documents: [RECEIPT.documents[0]] },
        });
      importSealed = true;
      return json({
        id,
        status: 'sealed',
        receipt: RECEIPT,
        assets: 1,
        assetRecords: [{ path: 'images/diagram.png', assetId: 'asset-1' }],
      });
    }
    if (step === undefined && batchSegment === undefined && method === 'PUT') {
      if (options.registerRefusal !== undefined) return options.registerRefusal();
      if (!importing && new Headers(init.headers).get('if-match') === '*')
        return importRefusal(
          412,
          'PRECONDITION_FAILED',
          'The import resource does not match If-Match.',
          {
            type: 'precondition-failed',
          },
        );
      const status = importing ? 200 : 201;
      if (!importing) {
        appliedBatches = 0;
        storedAssets.clear();
      }
      importing = true;
      return json(
        {
          id,
          status: 'importing',
          nextBatchNumber: appliedBatches + 1,
          ownerPrincipalId: OWNER,
          storedAssets: [...storedAssets].map(([path, sha256]) => ({ path, sha256 })),
          ...(options.batchContentEncodings
            ? { batchContentEncodings: options.batchContentEncodings }
            : {}),
        },
        status,
      );
    }
    if (step === undefined && batchSegment === undefined && method === 'DELETE') {
      await options.abortDelay?.();
      if (importSealed)
        return importRefusal(409, 'IMPORT_ALREADY_SEALED', "This brain's import is already sealed");
      if (!importing)
        return importRefusal(404, 'NOT_FOUND', 'This brain holds no import with this ID', {
          resource: 'import',
          type: 'urn:openknowledge:error:import-not-found',
        });
      importing = false;
      return json({ id, status: 'canceled', nextBatchNumber: 1 });
    }
    return new Response('Method not allowed', { status: 405 });
  };
  return {
    fetch,
    log,
    batches,
    batchEncodings,
    expireImport() {
      importing = false;
      appliedBatches = 0;
      storedAssets.clear();
    },
    createKeys,
    createAudiences,
    createBodies,
    aliasPreviews,
    get deleted() {
      return deleted;
    },
    get settingsChange() {
      return settingsChange;
    },
    chosenSettings,
    settingsWrites: () => log.filter((entry) => entry === `PATCH ${SETTINGS_PATH}`),
  };
}

type SeedOutcome = Pick<
  ConvertHostResults['seed'],
  'held' | 'holdsNotCarried' | 'notConnected' | 'stranded'
>;

interface RigOptions extends FakeCloudOptions {
  readonly journalText?: string | null;
  readonly writeJournal?: (text: string) => void;
  readonly inventory?: ConvertInventory | Error;
  readonly retire?: RetireOutcome | readonly RetireOutcome[];
  readonly conversion?: 'converted' | null;
  readonly bound?: readonly string[];
  readonly otherApp?: Readonly<
    Record<string, NonNullable<ReturnType<CloudConvertCoordinatorDeps['otherAppSyncing']>>>
  >;
  readonly signedIn?: boolean | Error;
  readonly window?: ConvertWindowBrain | null;
  readonly home?: string;
  readonly exported?: ConvertExportSummary;
  readonly receiptFailure?: Error;
  readonly seedHeld?: readonly string[];
  readonly seedHoldsNotCarried?: readonly string[];
  readonly seedNotConnected?: CloudConvertWaiting;
  readonly seedStranded?: CloudConvertWaiting;
  readonly seedOutcomes?: readonly SeedOutcome[];
  readonly seedFailures?: number;
  readonly opens?: readonly CloudOpenResult[];
  readonly missing?: readonly string[];
  readonly clearFails?: Error | readonly (Error | null)[];
  readonly convertedMarkFails?: Error;
  readonly clearPending?: boolean;
  readonly markedBy?: string;
  readonly markerState?: 'converting' | 'converted';
  readonly markDelay?: (project: ConvertBrainRef) => Promise<void> | undefined;
  readonly readConversionDelay?: (project: ConvertBrainRef) => Promise<void> | undefined;
  readonly launcherOrigin?: string;
  readonly cloud?: ReturnType<typeof createFakeCloud>;
  readonly readText?: (path: string) => string | undefined;
}

interface LogRecord {
  readonly level: 'info' | 'warn';
  readonly message: string;
  readonly payload: Record<string, unknown>;
}

function createRig(options: RigOptions = {}) {
  const logs: LogRecord[] = [];
  let retires = 0;
  let opens = 0;
  let clears = 0;
  let uuids = 0;
  let seedFailures = options.seedFailures ?? 0;
  let seeds = 0;
  const seedOutcome = (): SeedOutcome =>
    options.seedOutcomes?.[seeds++] ?? {
      held: options.seedHeld ?? [],
      holdsNotCarried: options.seedHoldsNotCarried ?? [],
      notConnected: options.seedNotConnected ?? [],
      stranded: options.seedStranded ?? [],
    };
  const removedDirs: string[] = [];
  const exportRemoved = Promise.withResolvers<void>();
  const cloud = options.cloud ?? createFakeCloud(options);
  const calls: string[] = [];
  const hostRequests: ConvertHostRequest[] = [];
  let journalText: string | null = options.journalText ?? null;
  const markers = new Map<string, string>();
  const initial = options.markedBy ?? (options.conversion === 'converted' ? 'old' : null);
  let time = 1_800_000_000_000;
  const window: ConvertWindowBrain | null =
    options.window === undefined
      ? {
          windowId: WINDOW,
          brainId: localBrain(1).brainId,
          projectPath: '/work/notes',
          lockDir: '/work/notes/.openknowledge/local',
          project: BRAIN,
        }
      : options.window;
  const deviceId = window?.brainId ?? localBrain(1).brainId;
  if (initial) markers.set(deviceId, initial);
  const host = (): ConvertHostClient => ({
    closed: false,
    async request(request: ConvertHostRequest) {
      hostRequests.push(request);
      calls.push(`host:${request.kind}${request.kind === 'mark' ? `:${request.state}` : ''}`);
      switch (request.kind) {
        case 'inventory':
          if (options.inventory instanceof Error) throw options.inventory;
          return (options.inventory ?? inventory()) as never;
        case 'owner-ids':
          return { ids: [LOCAL_ID] } as never;
        case 'mark':
          if (request.state === 'converted') await options.markDelay?.(request.project);
          if (request.state === 'converted' && options.convertedMarkFails !== undefined)
            throw options.convertedMarkFails;
          markers.set(request.localBrainId, request.attemptId);
          return null as never;
        case 'clear': {
          const failure =
            options.clearFails instanceof Error
              ? options.clearFails
              : options.clearFails?.[clears++];
          if (failure) throw failure;
          const id = request.localBrainId ?? deviceId;
          if (options.clearPending || (markers.has(id) && request.attemptId !== markers.get(id)))
            return 'pending' as never;
          markers.delete(id);
          return 'cleared' as never;
        }
        case 'read-conversion':
          await options.readConversionDelay?.(request.project);
          return (
            !markers.has(deviceId)
              ? null
              : {
                  localBrainId: window?.brainId ?? localBrain(1).brainId,
                  state: options.markerState ?? 'converted',
                  projectUrl: BRAIN_URL,
                  cloudProjectId: BRAIN_ID,
                  attemptId: markers.get(deviceId),
                }
          ) as never;
        case 'export':
          expect(request.ownerLocalIds).toEqual([LOCAL_ID]);
          return (options.exported ?? EXPORTED) as never;
        case 'expected-receipt':
          expect(request.ownerSubject).toBe(OWNER);
          if (options.receiptFailure) throw options.receiptFailure;
          return RECEIPT as never;
        case 'seed':
          expect(request.workspaceId).toBe(BRAIN_ID);
          if (seedFailures > 0) {
            seedFailures--;
            throw new Error('The seed stopped part way.');
          }
          expect(request.assets).toEqual(
            (options.exported ?? EXPORTED).attachments.map((attachment) => ({
              relPath: attachment.relPath,
              assetId: attachment.relPath === 'images/diagram.png' ? 'asset-1' : null,
              sha256: attachment.sha256,
              byteLength: attachment.size,
            })),
          );
          return {
            seededDocuments: 2,
            seededAssets: request.assets.length,
            changedDocuments: 0,
            ...seedOutcome(),
          } as never;
        default:
          return null as never;
      }
    },
    dispose() {},
  });
  const showRecoveredBrain = vi
    .fn<CloudConvertCoordinatorDeps['showRecoveredBrain']>()
    .mockResolvedValue(undefined);
  const deps: CloudConvertCoordinatorDeps = {
    showRecoveredBrain,
    logger: {
      info: (payload, message) => logs.push({ level: 'info', message, payload }),
      warn: (payload, message) => logs.push({ level: 'warn', message, payload }),
    },
    holdLocalBrain: async () => ({ release: () => {} }),
    atHome: () => window === null,
    windowProject: (id) => (window !== null && id === window.windowId ? window : null),
    shownBrainPath: (id) => (window !== null && id === window.windowId ? window.projectPath : null),
    cloudOrigin: () => options.launcherOrigin ?? ORIGIN,
    apiToken: async () => {
      if (options.signedIn instanceof Error) throw options.signedIn;
      return options.signedIn === false
        ? null
        : { accessToken: 'api-token', expiresAt: time + 600_000, issuer: ISSUER };
    },
    apiTokenForProject: async (brainUrl) => {
      expect(brainUrl).toBe(BRAIN_URL);
      return { accessToken: 'import-api-token', expiresAt: time + 600_000 };
    },
    fetch: cloud.fetch,
    host,
    framesShowing: () => [],
    retire: async () => {
      calls.push('retire');
      const outcomes = options.retire;
      if (Array.isArray(outcomes)) return outcomes[retires++] ?? outcomes.at(-1);
      return outcomes ?? { kind: 'retired', clean: true, phaseErrors: [] };
    },
    boundFolders: () => options.bound ?? [],
    unsafeLocation: (folder) =>
      existsSync(folder)
        ? localServer.unsafeFolderLocation(
            folder,
            options.home === undefined ? {} : { homeDir: options.home },
          )
        : null,
    otherAppSyncing: (folder) => options.otherApp?.[folder],
    realpath: (path) => path,
    openCloudBrain: async (url, windowId) => {
      calls.push(`open:${url}:${windowId}`);
      return options.opens?.[opens++] ?? { ok: true, projectUrl: url };
    },
    bindingTarget: async (_brainUrl, folder) => ({
      stateDir: '/state/dir',
      workspaceId: BRAIN_ID,
      folder,
    }),
    bindPrepared: async ({ folder, attemptId }) => {
      calls.push(`bind:${folder}:${attemptId.length > 0}`);
      return { ok: true, folder };
    },
    closeWindow: async (id) => {
      calls.push(`close-window:${id}`);
    },
    reopenLocalBrain: async (source) => {
      const markedBy = markers.get(source.brainId);
      if (markedBy !== undefined)
        throw new BrainConvertedError(source.projectPath, {
          state: 'converting',
          projectUrl: BRAIN_URL,
          cloudProjectId: BRAIN_ID,
          attemptId: markedBy,
          at: '2026-12-12T00:00:00.000Z',
        });
      calls.push(`reopen:${source.projectPath}:${source.windowId}:${source.project.kind}`);
    },
    forgetLocalRecent: (path) => {
      calls.push(`forget:${path}`);
    },
    journal: createConversionJournal({
      read: () => journalText,
      write: (text) => {
        options.writeJournal?.(text);
        journalText = text;
      },
    }),
    readBytes: async () => new Uint8Array([1, 2, 3]),
    readText: async (path) =>
      options.readText?.(path) ??
      (path.endsWith('manifest.json')
        ? JSON.stringify({ formatVersion: IMPORT_FORMAT_VERSION })
        : JSON.stringify({ kind: 'document', records: [] })),
    availableScratchBytes: async () => Number.MAX_SAFE_INTEGER,
    makeTempDir: async () => '/tmp/out',
    removeDir: async (path) => {
      removedDirs.push(path);
      exportRemoved.resolve();
    },
    removeFile: async (path) => {
      calls.push(`remove:${path}`);
    },
    pathExists: (path) => !(options.missing ?? []).includes(path),
    sleep: async (ms) => {
      time += ms;
    },
    now: () => time,
    randomUUID: () => `33333333-3333-4333-8333-${String(++uuids).padStart(12, '3')}`,
  };
  const coordinator = createCloudConvertCoordinator(deps);
  const event = { sender: { id: WINDOW } } as IpcMainInvokeEvent;
  async function settle(): Promise<CloudConvertStatus> {
    for (let index = 0; index < 500; index++) {
      const status = coordinator.status(event);
      if (
        status &&
        !['preparing', 'creating', 'exporting', 'uploading', 'checking', 'connecting'].includes(
          status.stage,
        )
      )
        return status;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error('conversion did not settle');
  }
  return {
    cloud,
    calls,
    hostRequests,
    showRecoveredBrain,
    deps,
    coordinator,
    event,
    settle,
    get attemptId() {
      const status = coordinator.status(event);
      if (!status) throw new Error('No displayed move');
      return status.attemptId;
    },
    logs,
    removedDirs,
    exportRemoved: exportRemoved.promise,
    get markedBy() {
      return markers.get(deviceId);
    },
    replaceJournal(text: string) {
      journalText = text;
    },
    get journalText() {
      return journalText;
    },
  };
}

function convertedMove(rig: Pick<ReturnType<typeof createRig>, 'deps'>) {
  return rig.deps.journal
    .list()
    .find((entry) => entry.state === 'converted' && entry.projectUrl === BRAIN_URL);
}

function localMoveWindows(folder: string) {
  const landing = landingRig();
  const brain = localBrain(1);
  const originId = landing.core.openNewWindow();
  landing.report(originId, { kind: 'brain', brain, name: 'Notes' });
  const origin = landing.registry.windows()[0];
  const other = landing.core.openWindowAt({ kind: 'brain', brain });
  landing.report(other, { kind: 'brain', brain, name: 'Notes' });
  const moves = createMoveWindows({
    translate: vi.fn(),
    showMessageBox: vi.fn(),
    firstWindowShown: async () => {},
    windowByContents: (id) => {
      const entry = landing.registry.byWebContents(id);
      if (!entry) return undefined;
      const lifecycle = new EventEmitter();
      const close = () => {
        landing.destroy(entry.id);
        landing.close(entry.id);
        lifecycle.emit('closed');
      };
      return {
        ...entry,
        window: {
          close,
          destroy: close,
          once: lifecycle.once.bind(lifecycle),
          isDestroyed: entry.window.isDestroyed,
        },
      };
    },
    shownBrainFolder: () => ({ brain, folder }),
    windowsShowing: landing.lastUsedFirst,
    forgetBrain: vi.fn(),
    land: landing.core.land,
    landIn: landing.core.landIn,
  });
  return { landing, brain, moves, origin, lastUsed: other };
}

const FOLDER_HELD = Object.assign(
  new Error("Refusing to bind '/work/notes': already held by another daemon (pid 4242)."),
  { name: 'FolderLockedError' },
);

describe('local recovery on move dismissal', () => {
  test.each([
    { ending: 'stopped', problem: null },
    { ending: 'failed', problem: 'receipt-mismatch' },
  ] as const)(
    'reopens the local brain in the last used window that shows it after a move that ended as $ending',
    async ({ ending, problem }) => {
      const folder = await mkdtemp(join(tmpdir(), 'ok-move-recovery-'));
      onTestFinished(() => rm(folder, { recursive: true, force: true }));
      const scratch = join(folder, 'cloud-conversion-scratch');
      const abandoned = join(scratch, 'move-fUo0AA');
      await mkdir(abandoned, { recursive: true });
      await writeFile(join(abandoned, 'seed-000001'), 'left after exit');
      const manifestFile = join(folder, 'manifest.json');
      const batchFile = join(folder, 'batch.json');
      await writeFile(manifestFile, JSON.stringify({ formatVersion: IMPORT_FORMAT_VERSION }));
      await writeFile(batchFile, JSON.stringify({ kind: 'document', records: [] }));
      const { landing, brain, moves, origin, lastUsed } = localMoveWindows(folder);
      const event = { sender: { id: origin.webContentsId } } as IpcMainInvokeEvent;
      const rig = createRig({
        exported: { ...EXPORTED, manifestFile, batchFiles: [batchFile], attachments: [] },
        sealMismatch: ending === 'failed',

        batchDelay: async () => {
          if (ending === 'stopped')
            await desktop.stop(event, desktop.status(event)?.attemptId ?? '');
        },
      });
      const host = vi
        .spyOn(hostClient, 'createConvertHostClient')
        .mockImplementation(rig.deps.host);
      onTestFinished(() => host.mockRestore());
      const retire = vi.spyOn(localServer, 'retireLocalServer').mockImplementation(rig.deps.retire);
      onTestFinished(() => retire.mockRestore());
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation((url, init) => rig.cloud.fetch(String(url), init ?? {}));
      onTestFinished(() => fetch.mockRestore());
      const desktop = createDesktopConvertCoordinator({
        ...moves,
        framesShowing: () => [],
        frontDoor: createRemoteAccountAuth(async () => ({
          kind: 'token',
          token: {
            accessToken: 'import-api-token',
            expiresAt: Number.MAX_SAFE_INTEGER,
            issuer: ISSUER,
            clientId: 'test',
          },
        })),
        logger: { ...rig.deps.logger, error: vi.fn(), debug: vi.fn() },
        boundFolders: () => [],
        otherAppSyncing: () => undefined,
        cloudOrigin: () => ORIGIN,
        readServerLock: vi.fn(),
        bindingTarget: rig.deps.bindingTarget,
        bindPrepared: rig.deps.bindPrepared,
        userDataDir: folder,
        forkHost: vi.fn(),
      });

      await expect.poll(() => existsSync(abandoned), { timeout: 10_000 }).toBe(false);
      expect(await desktop.start(event, INPUT)).toMatchObject({ ok: true });
      await expect
        .poll(() => desktop.status(event), { timeout: 10_000 })
        .toMatchObject({ stage: ending, problem });
      expect(rig.calls).toContain('retire');
      expect(
        rig.cloud.log.filter((entry) => entry.startsWith(`DELETE ${IMPORTS_PATH}`)),
      ).toHaveLength(1);
      expect(origin.window.isDestroyed()).toBe(false);

      await desktop.dismiss(event, desktop.status(event)?.attemptId ?? '');
      await expect.poll(() => readdir(scratch), { timeout: 10_000 }).toEqual([]);

      expect(await rig.deps.host().request({ kind: 'read-conversion', project: BRAIN })).toBeNull();
      expect({
        originStillOpen: !origin.window.isDestroyed(),
        recovered: landing.sent().at(-1),
      }).toMatchObject({
        originStillOpen: true,
        recovered: { id: lastUsed, target: { kind: 'brain', brain } },
      });
    },
  );
});

function windowShowingTheBrain(save: () => Promise<unknown> = async () => 'saved') {
  const held: boolean[] = [];
  const ended: string[] = [];
  const page = new EventTarget();
  page.addEventListener(MOVE_TO_CLOUD_ENDED, (event) => {
    ended.push((event as CustomEvent<{ brainId: string }>).detail.brainId);
  });
  page.addEventListener(HOLD_TYPING_FOR_MOVE, (event) => {
    const { detail } = event as CustomEvent<{ hold: boolean; saved?: Promise<unknown> }>;
    held.push(detail.hold);
    if (detail.hold) detail.saved = save();
  });
  return {
    held,
    ended,
    executeJavaScript: async (code: string) => runInNewContext(code, { window: page, CustomEvent }),
  };
}

describe('cloud convert coordinator', () => {
  test('conversion carries the brain root into the prepared folder binding', async () => {
    const rig = createRig({
      window: {
        windowId: WINDOW,
        brainId: localBrain(1).brainId,
        projectPath: '/work/notes',
        lockDir: '/work/notes/.openknowledge/local',
        project: { ...BRAIN, contentDir: '/work/notes/docs' },
      },
    });
    const bind = vi.spyOn(rig.deps, 'bindPrepared');
    onTestFinished(() => bind.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({ folder: '/work/notes/docs', projectDir: '/work/notes' }),
    );
  });

  test.each<[string | undefined, CloudFolderBindResult, string]>([
    [
      'unreadable',
      {
        ok: false,
        reason: 'error',
        policyRootFailure: 'unreadable',
        message: 'SYNTHETIC_PRIVATE_DETAIL /personal/notes',
      },
      'The cloud brain is ready, but the folder could not start syncing. The brain root could not be checked. Restore access to the brain folder and try again.',
    ],
    [
      undefined,
      {
        ok: false,
        reason: 'error',
        message:
          'The brain root could not be checked. Restore access to the brain folder and try again.',
      },
      'The cloud brain is ready, but the folder could not start syncing (error).',
    ],
    [
      'future-reason',
      {
        ok: false,
        reason: 'error',
        message: 'SYNTHETIC_PRIVATE_DETAIL /personal/notes',
        // @ts-expect-error The typed contract excludes the newer host's unrecognized reason.
        policyRootFailure: 'future-reason',
      },
      'The cloud brain is ready, but the folder could not start syncing (error).',
    ],
  ])(
    'a prepared binding refusal selects local guidance by policy reason: %s',
    async (_policyRootFailure, refusal, expected) => {
      const rig = createRig();
      vi.spyOn(rig.deps, 'bindPrepared').mockResolvedValue(refusal);
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({
        stage: 'needs-attention',
        problem: 'unexpected',
        message: expected,
      });
    },
  );

  test.each([
    ['INSUFFICIENT_ROLE', 403, false, 'brain-action-permission', 0],
    ['DOCUMENT_SHARE_ONLY', 403, false, 'brain-action-permission', 0],
    ['WORKSPACE_READ_ONLY', 409, false, 'workspace-read-only', 0],
    ['BRAIN_ACTION_SUPERSEDED', 403, false, 'brain-action-superseded', 0],
    ['BRAIN_ACTION_STALE', 503, true, 'brain-action-stale', 4],
    ['BRAIN_REOPENING', 409, true, 'unexpected', 4],
    ['REQUEST_TIMEOUT', 408, true, 'unexpected', 4],
    ['STORAGE_ERROR', 503, false, 'cloud-unavailable', 0],
    ['STORAGE_ERROR', 503, true, 'cloud-unavailable', 4],
    ['STORAGE_FULL', 507, false, 'cloud-unavailable', 0],
    ['INTERNAL_SERVER_ERROR', 500, false, 'cloud-unavailable', 0],
  ] as const)(
    'import %s (%i) retries only with Retry-After=%s and retains brain guidance',
    async (code, status, retryAfter, problem, retries) => {
      const rig = createRig();
      const fetch = rig.deps.fetch;
      let attempts = 0;
      const delays: number[] = [];
      const fetchImport: CloudConvertCoordinatorDeps['fetch'] = async (url, init) => {
        const route = IMPORT_ROUTE.exec(new URL(url).pathname);
        if (
          init.method === 'PUT' &&
          route !== null &&
          route[2] === undefined &&
          route[3] === undefined
        ) {
          attempts++;
          return importRefusal(
            status,
            code,
            'Ask a project Owner for access.',
            undefined,
            retryAfter ? { 'retry-after': '5' } : {},
          );
        }
        return fetch(url, init);
      };
      Object.assign(rig.deps, {
        fetch: fetchImport,
        sleep: async (ms: number) => {
          delays.push(ms);
        },
      });
      await rig.coordinator.start(rig.event, INPUT);
      const result = await rig.settle();
      expect(result.problem).toBe(problem);
      expect(result.message).toContain('Ask a project Owner');
      expect(attempts).toBe(retries + 1);
      expect(delays).toHaveLength(retries);
      expect(delays.every((ms) => ms >= 5000)).toBe(true);
    },
  );

  test('preview reports the account, creatable workspaces and what moves', async () => {
    const rig = createRig();
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview).toMatchObject({
      ok: true,
      projectName: 'notes',
      projectKind: 'folder',
      folder: '/work/notes',
      account: { email: 'owner@example.com', origin: ORIGIN },
      blockers: [],
    });
    if (!preview.ok) throw new Error('preview failed');
    expect(
      preview.workspaces.map((workspace) => [
        workspace.alias,
        workspace.canCreate,
        workspace.readOnly,
      ]),
    ).toEqual([
      ['acme', true, false],
      ['other', false, true],
    ]);
    expect(preview.moves.find((move) => move.key === 'history')?.count).toBe(5);
    expect(preview.moves.find((move) => move.key === 'settings')?.count).toBe(1);

    const unreadable = createRig({
      inventory: inventory({ settings: { unreadable: BROKEN_SETTINGS_FILE } }),
    });
    expect(await unreadable.coordinator.preview(unreadable.event, false)).toMatchObject({
      moves: expect.arrayContaining([{ key: 'settings', count: 0 }]),
    });
  });

  test('preview still reports a read-only workspace as read-only while a membership change in it is being applied', async () => {
    const rig = createRig({ membershipChangeUnsettled: true });
    const preview = await rig.coordinator.preview(rig.event, false);
    if (!preview.ok) throw new Error('preview failed');
    expect(
      preview.workspaces.map((workspace) => [
        workspace.alias,
        workspace.canCreate,
        workspace.readOnly,
      ]),
    ).toEqual([
      ['acme', true, false],
      ['other', false, true],
    ]);
  });

  test.each([
    {
      who: 'can manage billing',
      canManageBilling: true,
      billing: { access: 'manage', url: `${ORIGIN}/~/workspaces/ws-1/settings/billing` },
    },
    { who: 'cannot manage billing', canManageBilling: false, billing: { access: 'none' } },
  ])(
    "preview marks a workspace at its plan's brain limit for someone who $who",
    async ({ canManageBilling, billing }) => {
      const rig = createRig({ brainLimitReached: true, canManageBilling });
      const preview = await rig.coordinator.preview(rig.event, false);
      if (!preview.ok) throw new Error('preview failed');
      expect(
        preview.workspaces.map((workspace) => [
          workspace.alias,
          workspace.canCreate,
          workspace.brainLimit,
        ]),
      ).toEqual([
        ['acme', false, { billing }],
        ['other', false, undefined],
      ]);
    },
  );

  test('preview lists pages that sync as read-only files right after the documents', async () => {
    const rig = createRig({
      inventory: inventory({
        readOnlyPages: { count: 2, examples: ['huge.md', 'notes/big.md'] },
      }),
    });
    const preview = await rig.coordinator.preview(rig.event, false);
    if (!preview.ok) throw new Error('preview failed');
    expect(preview.moves.slice(0, 2)).toEqual([
      { key: 'documents', count: 2 },
      { key: 'read-only-pages', count: 2, examples: ['huge.md', 'notes/big.md'] },
    ]);
  });

  test('preview refuses windows that are not local brains and asks for sign-in', async () => {
    expect(
      await createRig({ window: null }).coordinator.preview(
        { sender: { id: WINDOW } } as IpcMainInvokeEvent,
        false,
      ),
    ).toEqual({
      ok: false,
      reason: 'not-local-project',
    });
    const signedOut = createRig({ signedIn: false });
    expect(await signedOut.coordinator.preview(signedOut.event, false)).toEqual({
      ok: false,
      reason: 'sign-in-required',
    });
  });

  test('preview whose sign-in the server refused for a deleted account says so, and any other refused sign-in stays a plain failure', async () => {
    const deleted = createRig({
      signedIn: new CloudAuthError('account-deactivated', 'This account was deleted.'),
    });
    expect(await deleted.coordinator.preview(deleted.event, true)).toEqual({
      ok: false,
      reason: 'account-deactivated',
      message: 'This account was deleted.',
    });
    const refused = createRig({ signedIn: new CloudAuthError('sign-in-failed', 'nope') });
    expect(await refused.coordinator.preview(refused.event, true)).toEqual({
      ok: false,
      reason: 'sign-in-failed',
      message: 'nope',
    });
  });

  test('preview refused because the account was deleted while its sign-in still held says so', async () => {
    const rig = createRig({ accountDeactivated: true });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'account-deactivated',
    });
  });

  test('preview names the nested repository whose ignore rules could not be checked', async () => {
    const inventory = new ConvertHostRequestError(
      {
        name: 'NestedGitIgnoreError',
        message: 'Git metadata is malformed (config)',
        code: null,
        gitFolder: 'docs/notes',
      },
      'inventory',
    );
    const rig = createRig({ inventory });
    expect(await rig.coordinator.preview(rig.event, false)).toEqual({
      ok: false,
      reason: 'git-rules-unreadable',
      folder: 'docs/notes',
    });
    expect(rig.logs).toContainEqual({
      level: 'warn',
      message: 'cloud.convert.preview-failed',
      payload: { err: inventory.message },
    });
  });

  test('preview of a folder whose first open still holds its import says so instead of calling the brain unavailable, and logs it below warn', async () => {
    const held = new LocalBrainHeldByOpenError('/work/notes');
    const rig = createRig({ inventory: held });
    expect(await rig.coordinator.preview(rig.event, false)).toEqual({
      ok: false,
      reason: 'held-by-open',
    });
    expect(rig.logs).toEqual([
      {
        level: 'info',
        message: 'cloud.convert.preview-held-by-open',
        payload: { folder: '/work/notes', err: held.message },
      },
    ]);
  });

  test('a preview with waiting pages shows them and logs how many pages wait under each cause, without naming any page or calling the preview blocked', async () => {
    const items = ['notes/plan.md', 'notes/secret-roadmap.md'];
    const waiting = [
      { cause: 'file-changed', paths: ['notes/plan.md'] },
      { cause: 'not-utf8', paths: ['notes/secret-roadmap.md'] },
    ] as const;
    const rig = createRig({ inventory: inventory({ waiting }) });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      blockers: [],
      waiting,
    });
    const logged = rig.logs.filter((log) => log.message.startsWith('cloud.convert.preview-'));
    expect(logged).toEqual([
      {
        level: 'info',
        message: 'cloud.convert.preview-waiting',
        payload: {
          waiting: [
            { cause: 'file-changed', count: 1 },
            { cause: 'not-utf8', count: 1 },
          ],
        },
      },
    ]);
    for (const item of items) expect(JSON.stringify(logged)).not.toContain(item);
  });

  test('a blocked preview logs how many items each blocker holds, without naming any item', async () => {
    const items = ['notes/Plan.md', 'notes/plan.mdx'];
    const rig = createRig({
      inventory: inventory({ blockers: [{ reason: 'name-collision', items }] }),
    });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      blockers: [{ reason: 'name-collision', items }],
    });
    const logged = rig.logs.filter((log) => log.message.startsWith('cloud.convert.preview-'));
    expect(logged).toEqual([
      {
        level: 'info',
        message: 'cloud.convert.preview-blocked',
        payload: { blockers: [{ reason: 'name-collision', count: 2 }] },
      },
    ]);
    for (const item of items) expect(JSON.stringify(logged)).not.toContain(item);
  });

  test('preview blocks a folder that is already synced and reports an already converted brain', async () => {
    const synced = createRig({ bound: ['/work/notes'] });
    const preview = await synced.coordinator.preview(synced.event, false);
    expect(preview.ok && preview.blockers).toEqual([
      { reason: 'folder-already-synced', items: ['/work/notes'] },
    ]);
    const converted = createRig({ conversion: 'converted' });
    expect(await converted.coordinator.preview(converted.event, false)).toEqual({
      ok: false,
      reason: 'already-converted',
    });
  });

  test('Move to Cloud names a synced folder inside the brain before copying anything', async () => {
    const inner = '/work/notes/OpenKnowledge/Team';
    const rig = createRig({ bound: ['/work/notes-old', inner] });
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok && preview.blockers).toEqual([
      { reason: 'folder-already-synced', items: [inner] },
    ]);
    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({ ok: false, reason: 'blocked' });
    expect(rig.cloud.log.filter((line) => line.startsWith('POST'))).toEqual([]);
    expect(rig.hostRequests.some((request) => request.kind === 'export')).toBe(false);
  });

  test('a brain in a folder that folder sync refuses is blocked at preview, naming the folder, and start makes no cloud brain', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ok-convert-home-'));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const folder = join(home, '.codex');
    await mkdir(folder);
    const rig = createRig({
      home,
      window: {
        windowId: WINDOW,
        brainId: localBrain(1).brainId,
        projectPath: folder,
        lockDir: join(folder, '.openknowledge/local'),
        project: { ...BRAIN, projectDir: folder, contentDir: folder },
      },
    });
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok && preview.blockers).toEqual([
      { reason: 'folder-location-refused', items: [folder] },
    ]);

    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({ ok: false, reason: 'blocked' });
    expect(rig.cloud.log.filter((line) => line.startsWith('POST'))).toEqual([]);
  });

  test('a folder the openknowledge command-line tool syncs is blocked at preview, naming the tool, the folder it links, the brain it links it to and the command that stops it, and start makes no cloud brain', async () => {
    const rig = createRig({
      otherApp: {
        '/work/notes': {
          channel: 'stable',
          folder: '/work',
          projectUrl: 'https://cloud.example.com/brains/terminal-notes',
        },
      },
    });
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok && preview.blockers).toEqual([
      {
        reason: 'folder-synced-by-other-app',
        items: ['/work'],
        otherApp: {
          kind: 'command-line-tool',
          command: 'openknowledge',
          brainUrl: 'https://cloud.example.com/brains/terminal-notes',
          stopCommand:
            'openknowledge folder-sync off --brain https://cloud.example.com/brains/terminal-notes',
        },
      },
    ]);

    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({ ok: false, reason: 'blocked' });
    expect(rig.cloud.log.filter((line) => line.startsWith('POST'))).toEqual([]);
  });

  test.each([
    ['beta', 'OpenKnowledge Beta', 'openknowledge-beta'],
    ['cloud', 'OpenKnowledge Cloud', 'openknowledge-cloud'],
    ['dev', 'OpenKnowledge Dev', 'openknowledge-dev'],
  ] as const)(
    'a folder the %s desktop app syncs is blocked at preview, naming %s and the command that stops it',
    async (channel, name, command) => {
      const rig = createRig({
        otherApp: {
          '/work/notes': {
            channel,
            folder: '/work/notes',
            projectUrl: 'https://cloud.example.com/brains/app-notes',
          },
        },
      });
      const preview = await rig.coordinator.preview(rig.event, false);
      expect(preview.ok && preview.blockers).toEqual([
        {
          reason: 'folder-synced-by-other-app',
          items: ['/work/notes'],
          otherApp: {
            kind: 'app',
            name,
            brainUrl: 'https://cloud.example.com/brains/app-notes',
            stopCommand: `${command} folder-sync off --brain https://cloud.example.com/brains/app-notes`,
          },
        },
      ]);
    },
  );

  test('a folder this app already syncs reads as already synced here, not as another app', async () => {
    const rig = createRig({
      bound: ['/work/notes'],
      otherApp: {
        '/work/notes': {
          channel: 'stable',
          folder: '/work/notes',
          projectUrl: 'https://cloud.example.com/brains/terminal-notes',
        },
      },
    });
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok && preview.blockers).toEqual([
      { reason: 'folder-already-synced', items: ['/work/notes'] },
    ]);
  });

  test('conversion preserves the owner without requiring a local identity claim', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.log).not.toContain('POST /v1/me/former-ids');
    expect(rig.hostRequests.find((request) => request.kind === 'export')).toMatchObject({
      ownerLocalIds: [LOCAL_ID],
    });
  });

  test('the local server stops only after every window has saved what was typed', async () => {
    const lastSave = Promise.withResolvers<string>();
    const windows = [windowShowingTheBrain(), windowShowingTheBrain(() => lastSave.promise)];
    const rig = createRig();
    vi.spyOn(rig.deps, 'framesShowing').mockReturnValue(windows);

    await rig.coordinator.start(rig.event, INPUT);
    await vi.waitFor(() => expect(windows.map((shown) => shown.held)).toEqual([[true], [true]]));
    expect(rig.calls).not.toContain('retire');
    lastSave.resolve('saved');

    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.calls).toContain('retire');
    const { brainId } = localBrain(1);
    expect(windows.map((shown) => shown.ended)).toEqual([[brainId], [brainId]]);
  });

  test.each([
    ['has unsaved work', async () => 'unsaved'],
    ['closes', () => Promise.reject(new Error('The window closed'))],
  ])('the move goes on when a window %s', async (_, save) => {
    const rig = createRig();
    vi.spyOn(rig.deps, 'framesShowing').mockReturnValue([windowShowingTheBrain(save)]);

    await rig.coordinator.start(rig.event, INPUT);

    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
  });

  test('a window that never answers holds up the move for ten seconds at most', async () => {
    const rig = createRig();
    const sleeping = windowShowingTheBrain(() => new Promise(() => {}));
    vi.spyOn(rig.deps, 'framesShowing').mockReturnValue([sleeping]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    await rig.coordinator.start(rig.event, INPUT);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sleeping.held).toEqual([true]);
    expect(rig.calls).not.toContain('retire');
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();

    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
  });

  test('typing goes on at once when somebody stops the move while a window does not answer', async () => {
    const rig = createRig();
    const shown = windowShowingTheBrain(() => new Promise(() => {}));
    vi.spyOn(rig.deps, 'framesShowing').mockReturnValue([shown]);

    await rig.coordinator.start(rig.event, INPUT);
    await vi.waitFor(() => expect(shown.held).toEqual([true]));
    await rig.coordinator.stop(rig.event, rig.attemptId);

    expect(await rig.settle()).toMatchObject({ stage: 'stopped' });
    expect(shown.held).toEqual([true, false]);
    expect(rig.calls).not.toContain('retire');
  });

  test('a window whose page is gone does not keep a failed move from ending', async () => {
    const rig = createRig({ retire: { kind: 'refused', reason: 'rejected', message: 'In use' } });
    const gone = {
      executeJavaScript: () => {
        throw new Error('Render frame was disposed before WebFrameMain could be accessed');
      },
    };
    vi.spyOn(rig.deps, 'framesShowing').mockReturnValue([gone]);

    await rig.coordinator.start(rig.event, INPUT);

    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
  });

  test('typing goes on when the local server refuses to stop', async () => {
    const rig = createRig({ retire: { kind: 'refused', reason: 'rejected', message: 'In use' } });
    const shown = windowShowingTheBrain();
    vi.spyOn(rig.deps, 'framesShowing').mockReturnValue([shown]);

    await rig.coordinator.start(rig.event, INPUT);

    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    expect(shown.held).toEqual([true, false]);
  });

  test('a full conversion creates, uploads, verifies, connects the folder and shows the cloud brain in the window that ran it', async () => {
    const rig = createRig();
    const started = await rig.coordinator.start(rig.event, INPUT);
    expect(started).toEqual({ ok: true, attemptId: '33333333-3333-4333-8333-333333333331' });
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'ready', problem: null, projectUrl: BRAIN_URL });
    expect(rig.cloud.batches).toEqual([1, 2, 3]);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.cloud.settingsChange).toEqual({ set: { 'validation.links': 'on' } });
    expect(rig.cloud.log.filter((entry) => entry.endsWith(SETTINGS_PATH))).toEqual([
      `PATCH ${SETTINGS_PATH}`,
    ]);
    const order = rig.calls.filter((call) => call !== 'host:inventory');
    expect(order).toEqual([
      'host:owner-ids',
      'retire',
      'host:mark:converting',
      'host:export',
      'host:expected-receipt',
      ...EXPORTED.batchFiles.map((file) => `remove:${file}`),
      'host:mark:converted',
      `forget:${localBrain(1).brainId}`,
      `open:${BRAIN_URL}:${WINDOW}`,
      'host:seed',
      'host:read-conversion',
      'bind:/work/notes:true',
    ]);
    expect(rig.cloud.log).not.toContain('POST /v1/me/former-ids');
    expect(convertedMove(rig)?.project.contentDir).toBe('/work/notes');
    expect(rig.hostRequests.find((request) => request.kind === 'seed')).toMatchObject({
      localOnly: ['media/huge.zip'],
      keptAttachments: [],
    });
  });

  test.each([
    { cloud: 'is busy at first', settingsRefusals: [503, 503, 503] },
    { cloud: 'asks to wait a minute', settingsRefusals: [429, 429] },
  ] as const)(
    'brain settings are sent before the cloud brain opens, and when Cloud $cloud they still move without the brain waiting for them to open and connect its folder',
    async ({ settingsRefusals }) => {
      const rig = createRig({ settingsRefusals });
      const open = rig.deps.openCloudBrain;
      vi.spyOn(rig.deps, 'openCloudBrain').mockImplementation(async (...args) => {
        expect(rig.cloud.settingsWrites()).toHaveLength(1);
        return open(...args);
      });
      const slept = vi.spyOn(rig.deps, 'sleep').mockImplementation(async () => {
        expect(rig.calls).toContain(`open:${BRAIN_URL}:${WINDOW}`);
        expect(rig.calls).toContain('bind:/work/notes:true');
      });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).not.toHaveProperty('settingsNotMoved');
      expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'ready' });
      expect(rig.cloud.settingsChange).toEqual({ set: { 'validation.links': 'on' } });
      expect(slept).toHaveBeenCalled();
      const logged = rig.logs.map((log) => log.message);
      expect(logged).toContain('cloud.convert.retry');
      expect(logged).not.toContain('cloud.convert.settings-failed');
    },
  );

  test.each([
    { others: 'nothing else', settings: { 'validation.links': 'on' }, writes: 3 },
    {
      others: 'the rest',
      settings: { 'validation.links': 'on', 'content.attachmentFolderPath': '/files' },
      writes: 4,
    },
  ] as const)(
    'brain settings that move late leave what somebody chose in the cloud brain meanwhile and send $others',
    async ({ settings, writes }) => {
      const rig = createRig({
        settingsRefusals: [503, 503],
        exported: { ...EXPORTED, settings },
      });
      vi.spyOn(rig.deps, 'sleep').mockImplementationOnce(async () => {
        await rig.cloud.fetch(`${ORIGIN}${SETTINGS_PATH}`, {
          method: 'PATCH',
          body: JSON.stringify({ set: { 'validation.links': 'off' } }),
        });
      });
      await rig.coordinator.start(rig.event, INPUT);
      const ended = await rig.settle();
      expect(ended).toMatchObject({ stage: 'ready' });
      expect(ended).not.toHaveProperty('settingsNotMoved');
      expect(rig.cloud.chosenSettings).toEqual({ ...settings, 'validation.links': 'off' });
      expect(rig.cloud.settingsWrites()).toHaveLength(writes);
    },
  );

  test.each([
    {
      why: 'Cloud refuses them',
      settingsRefusals: [403, 403],
      logged: { err: 'Moving the brain settings failed with HTTP 403' },
    },
    {
      why: 'Cloud stays unavailable',
      settingsRefusals: Array(10).fill(503),
      logged: { err: 'Moving the brain settings failed with HTTP 503' },
    },
    {
      why: 'their file cannot be read',
      exported: { ...EXPORTED, settings: { unreadable: BROKEN_SETTINGS_FILE } },
      logged: BROKEN_SETTINGS_FILE,
    },
  ])(
    'a finished move says that brain settings did not move when $why, and logs it once',
    async ({ logged, ...options }) => {
      const rig = createRig(options);
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({
        stage: 'ready',
        problem: null,
        settingsNotMoved: true,
      });
      expect(rig.cloud.settingsChange).toBeNull();
      expect(rig.calls).toContain('bind:/work/notes:true');
      expect(rig.logs.filter((log) => log.message === 'cloud.convert.settings-failed')).toEqual([
        expect.objectContaining({ payload: { attemptId: rig.attemptId, ...logged } }),
      ]);
    },
  );

  test('trying again after the folder could not connect sends no brain settings, since the screen has asked to choose them again', async () => {
    const rig = createRig({ seedFailures: 1, settingsRefusals: [503] });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      canResume: true,
      settingsNotMoved: true,
    });
    expect(rig.cloud.settingsWrites()).toHaveLength(1);
    expect(rig.logs).toContainEqual({
      level: 'warn',
      message: 'cloud.convert.failed',
      payload: expect.objectContaining({ settingsMoved: false }),
    });

    await rig.coordinator.resume(rig.event, rig.attemptId);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', settingsNotMoved: true });
    expect(rig.cloud.settingsWrites()).toHaveLength(1);
    expect(rig.cloud.settingsChange).toBeNull();
  });

  test('a moved brain keeps the description it has on this computer, and one without a description sends none', async () => {
    const described = createRig({
      inventory: inventory({ projectDescription: 'Bird counts from the north ridge' }),
    });
    await described.coordinator.start(described.event, INPUT);
    expect(await described.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(described.cloud.createBodies.map((body) => body.description)).toEqual([
      'Bird counts from the north ridge',
    ]);

    const plain = createRig({ inventory: inventory({ projectDescription: '' }) });
    await plain.coordinator.start(plain.event, INPUT);
    expect(await plain.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(plain.cloud.createBodies).toHaveLength(1);
    expect(plain.cloud.createBodies[0]).not.toHaveProperty('description');
  });

  test('a move logs how many batches, attachments and bytes each upload step handled', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });

    const steps = rig.logs
      .filter((record) => record.message === 'cloud.convert.step')
      .map(({ payload: { attemptId: _attemptId, ...counts } }) => counts);
    expect(steps).toEqual([
      { step: 'exported', batches: 3, attachments: 1, attachmentBytes: 3, folderSyncFiles: 0 },
      { step: 'pages-sent', batches: 3 },
      { step: 'attachments-sent', attachments: 1, alreadyStored: 0, attachmentBytes: 3 },
      { step: 'sealed', attachments: 1 },
    ]);
  });

  test('a finished move stops answering the window that ran it once that window shows another local brain', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });

    Object.assign(rig.deps, { shownBrainPath: () => null });
    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'ready' });

    Object.assign(rig.deps, {
      windowProject: () => ({
        windowId: WINDOW,
        brainId: localBrain(1).brainId,
        projectPath: '/work/other',
        lockDir: '/work/other/.openknowledge/local',
        project: { ...BRAIN, projectDir: '/work/other', contentDir: '/work/other' },
      }),
      shownBrainPath: () => '/work/other',
    });
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test('a move answers a window that did not run it only while that window shows the brain being moved', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    const other = { sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent;
    const remembered: ConvertWindowBrain = {
      windowId: WINDOW + 1,
      brainId: localBrain(1).brainId,
      projectPath: '/work/notes',
      lockDir: '/work/notes/.openknowledge/local',
      project: BRAIN,
    };
    let shown: string | null = '/work/notes';
    Object.assign(rig.deps, {
      windowProject: () => remembered,
      shownBrainPath: () => shown,
    });
    expect(rig.coordinator.status(other)).toMatchObject({ stage: 'ready' });

    shown = null;
    expect(rig.coordinator.status(other)).toBeNull();
  });

  test('trying a move again moves the brain of that move, also in a window that has shown another brain since', async () => {
    const rig = createRig({ sealMismatch: true });
    await rig.coordinator.start(rig.event, INPUT);
    const { attemptId, stage } = await rig.settle();
    expect(stage).toBe('failed');
    const shownSince: ConvertWindowBrain = {
      windowId: WINDOW,
      brainId: localBrain(2).brainId,
      projectPath: '/work/other',
      lockDir: '/work/other/.openknowledge/local',
      project: { ...BRAIN, projectDir: '/work/other', contentDir: '/work/other' },
    };
    Object.assign(rig.deps, {
      windowProject: () => shownSince,
      shownBrainPath: () => null,
      atHome: () => true,
    });

    expect(await rig.coordinator.preview(rig.event, false, attemptId)).toMatchObject({
      ok: true,
      folder: '/work/notes',
    });
    expect(await rig.coordinator.start(rig.event, { ...INPUT, retryOf: attemptId })).toMatchObject({
      ok: true,
    });
    await rig.settle();
    expect(
      rig.hostRequests.flatMap((request) =>
        request.kind === 'export' ? [request.project.projectDir] : [],
      ),
    ).toEqual(['/work/notes', '/work/notes']);
  });

  test('trying again is refused for a move that the window does not show', async () => {
    const rig = createRig({ sealMismatch: true });
    await rig.coordinator.start(rig.event, INPUT);
    const { attemptId } = await rig.settle();
    const elsewhere = { sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent;
    const refused = { ok: false, reason: 'not-local-project' };

    for (const [event, retryOf] of [
      [elsewhere, attemptId],
      [rig.event, 'forgotten-move'],
    ] as const) {
      expect(await rig.coordinator.preview(event, false, retryOf)).toEqual(refused);
      expect(await rig.coordinator.start(event, { ...INPUT, retryOf })).toEqual(refused);
    }
  });

  test('trying again in a second window finds the move that the first window has started again', async () => {
    const gate = Promise.withResolvers<void>();
    onTestFinished(() => gate.resolve());
    let uploading = Promise.resolve();
    const rig = createRig({ sealMismatch: true, batchDelay: () => uploading });
    await rig.coordinator.start(rig.event, INPUT);
    const ended = await rig.settle();
    const window = rig.deps.windowProject(WINDOW);
    Object.assign(rig.deps, {
      windowProject: () => window,
      shownBrainPath: () => window?.projectPath,
    });
    const second = { sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent;
    expect(rig.coordinator.status(second)).toEqual(ended);

    uploading = gate.promise;
    const again = await rig.coordinator.start(rig.event, { ...INPUT, retryOf: ended.attemptId });
    if (!again.ok) throw new Error('The second start was refused');

    expect(await rig.coordinator.preview(second, false, ended.attemptId)).toEqual({
      ok: false,
      reason: 'converting',
    });
    expect(rig.coordinator.status(second)?.attemptId).toBe(again.attemptId);
  });

  test('a cloud window that cannot open after the move keeps the address and finishes the handoff on resume without importing again', async () => {
    const rig = createRig({
      opens: [
        { ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' },
        { ok: false, reason: 'sign-in-cancelled', message: 'Sign-in was cancelled.' },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'cloud-open-failed',
      message: 'The cloud did not answer.',
      projectUrl: BRAIN_URL,
    });
    expect(rig.logs).toContainEqual(
      expect.objectContaining({
        message: 'cloud.convert.open-cloud-failed',
        payload: expect.objectContaining({ reason: 'discovery-failed' }),
      }),
    );
    expect(rig.calls).not.toContain('host:seed');
    expect(rig.calls).not.toContain(`close-window:${WINDOW}`);
    expect(rig.removedDirs).toEqual([]);
    const importRequests = () => rig.cloud.log.filter((line) => line.includes(IMPORTS_PATH));
    const imported = importRequests();

    expect(await rig.coordinator.resume(rig.event, rig.attemptId)).toEqual({ ok: true });
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'cloud-open-failed',
      message: 'Sign-in was cancelled.',
      projectUrl: BRAIN_URL,
    });
    expect(rig.removedDirs).toEqual([]);

    await rig.coordinator.resume(rig.event, rig.attemptId);
    expect(await rig.settle()).toMatchObject({
      stage: 'ready',
      problem: null,
      message: null,
      projectUrl: BRAIN_URL,
    });
    expect(importRequests()).toEqual(imported);
    expect(rig.calls.filter((call) => call.startsWith('host:mark'))).toEqual([
      'host:mark:converting',
      'host:mark:converted',
    ]);
    expect(rig.calls.slice(-4)).toEqual([
      `open:${BRAIN_URL}:${WINDOW}`,
      'host:seed',
      'host:read-conversion',
      'bind:/work/notes:true',
    ]);
    expect(rig.calls).not.toContain(`close-window:${WINDOW}`);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
  });

  test('closing after the cloud window could not open keeps the cloud brain and its converted marker', async () => {
    const rig = createRig({
      opens: [{ ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' }],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    const { attemptId } = rig;
    await rig.coordinator.dismiss(rig.event, attemptId);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.calls).not.toContain('host:clear');
    expect(rig.calls).toContain(`close-window:${WINDOW}`);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
    expect(convertedMove(rig)?.project.contentDir).toBe('/work/notes');
    expect(await rig.coordinator.resume(rig.event, attemptId)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(rig.coordinator.status(rig.event)).toBeNull();
    expect(rig.calls.filter((call) => call.startsWith('open:'))).toHaveLength(1);
  });

  test('closing after the folder could not connect keeps the window, which already shows the cloud brain', async () => {
    const rig = createRig();
    Object.assign(rig.deps, {
      bindPrepared: async () => ({ ok: false as const, reason: 'error' as const, message: 'no' }),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'needs-attention', problem: 'unexpected' });
    expect(rig.calls).toContain(`open:${BRAIN_URL}:${WINDOW}`);

    await rig.coordinator.dismiss(rig.event, rig.attemptId);

    expect(rig.calls).not.toContain(`close-window:${WINDOW}`);
    expect(rig.coordinator.status(rig.event)).toBeNull();
    expect(rig.cloud.deleted).toBe(false);
  });

  test('a resume whose window opens but whose folder cannot connect keeps the export, and the next resume retries the seed and the bind without opening the window again', async () => {
    const rig = createRig({
      opens: [{ ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' }],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    const bindPrepared = rig.deps.bindPrepared;
    Object.assign(rig.deps, {
      bindPrepared: async () => ({ ok: false as const, reason: 'error' as const, message: 'no' }),
    });
    await rig.coordinator.resume(rig.event, rig.attemptId);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'unexpected',
      projectUrl: BRAIN_URL,
    });
    expect(rig.removedDirs).toEqual([]);

    Object.assign(rig.deps, { bindPrepared });
    await rig.coordinator.resume(rig.event, rig.attemptId);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.calls.filter((call) => call.startsWith('open:'))).toHaveLength(2);
    expect(rig.calls.filter((call) => call === 'host:seed')).toHaveLength(2);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
  });

  test('a folder that is linked but could not start syncing needs attention, and a resume refused for another reason neither seeds it again nor offers to start the move over', async () => {
    const rig = createRig();
    const bindPrepared = rig.deps.bindPrepared;
    const outcomes: CloudFolderBindResult[] = [
      {
        ok: false,
        reason: 'not-started',
        folder: '/work/notes',
        message: 'spawn EAGAIN /private/detail',
      },
      { ok: false, reason: 'unavailable', message: 'Sign in first.' },
    ];
    Object.assign(rig.deps, {
      bindPrepared: async (input: Parameters<typeof bindPrepared>[0]) => {
        const bound = await bindPrepared(input);
        return outcomes.shift() ?? bound;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'folder-sync-not-started',
      message: '',
      projectUrl: BRAIN_URL,
      canResume: true,
    });
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.removedDirs).toEqual([]);

    await rig.coordinator.resume(rig.event, rig.attemptId);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'folder-sync-not-started',
      message: 'Sign in first.',
      canResume: true,
    });

    await rig.coordinator.resume(rig.event, rig.attemptId);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null, canResume: false });
    expect(rig.calls.filter((call) => call.startsWith('bind:'))).toHaveLength(3);
    expect(rig.calls.filter((call) => call === 'host:seed')).toHaveLength(1);
    expect(rig.calls.filter((call) => call.startsWith('open:'))).toHaveLength(1);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
  });

  test('a folder replaced while seeding is not attached to the moved brain', async () => {
    const rig = createRig();
    const host = rig.deps.host;
    Object.assign(rig.deps, {
      host: () => {
        const client = host();
        const request = client.request;
        client.request = async (input, ...rest) => {
          if (input.kind === 'read-conversion' && rig.calls.includes('host:seed'))
            return {
              state: 'converted',
              attemptId: 'other',
              localBrainId: localBrain(2).brainId,
              cloudProjectId: BRAIN_ID,
              projectUrl: BRAIN_URL,
            } as never;
          return request(input, ...rest);
        };
        return client;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();
    expect(failed).toMatchObject({ stage: 'needs-attention' });
    expect(rig.calls).toContain('host:seed');
    expect(rig.calls.some((call) => call.startsWith('bind:'))).toBe(false);
    expect(rig.hostRequests.find((request) => request.kind === 'seed')).toMatchObject({
      attemptId: failed.attemptId,
      localBrainId: localBrain(1).brainId,
      cloudProjectId: BRAIN_ID,
    });
  });

  test('a seed that fails after the local brain is marked moved keeps the export, and a resume retries the seed and the bind in the window that already shows the cloud brain', async () => {
    const rig = createRig({ seedFailures: 1 });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'unexpected',
      projectUrl: BRAIN_URL,
      canResume: true,
    });
    expect(rig.removedDirs).toEqual([]);
    expect(convertedMove(rig)?.project.contentDir).toBe('/work/notes');

    const uploads = () => rig.cloud.log.filter((entry) => entry.includes(IMPORTS_PATH));
    const sent = uploads();
    expect(sent.length).toBeGreaterThan(0);
    await rig.coordinator.resume(rig.event, rig.attemptId);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null, canResume: false });
    expect(rig.cloud.createKeys).toHaveLength(1);
    expect(uploads()).toEqual(sent);
    expect(rig.calls.filter((call) => call.startsWith('open:'))).toEqual([
      `open:${BRAIN_URL}:${WINDOW}`,
    ]);
    expect(rig.calls.filter((call) => call === 'host:seed')).toHaveLength(2);
    expect(rig.calls.filter((call) => call.startsWith('bind:'))).toHaveLength(1);
    expect(rig.calls).not.toContain(`close-window:${WINDOW}`);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
  });

  test('closing the local window while its handoff is unfinished releases the kept export', async () => {
    const rig = createRig({
      opens: [{ ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' }],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    rig.coordinator.windowClosed(WINDOW + 1);
    expect(rig.coordinator.status(rig.event)).toMatchObject({ problem: 'cloud-open-failed' });
    rig.coordinator.windowClosed(WINDOW);
    for (let index = 0; index < 50 && rig.removedDirs.length === 0; index++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(rig.removedDirs).toEqual(['/tmp/out']);
    expect(rig.coordinator.status(rig.event)).toBeNull();
    expect(rig.cloud.deleted).toBe(false);
    expect(convertedMove(rig)?.project.contentDir).toBe('/work/notes');
  });

  test('a local window closed while a resume is running releases the export once the resume fails again', async () => {
    const rig = createRig({
      opens: [
        { ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' },
        { ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    await rig.coordinator.resume(rig.event, rig.attemptId);
    rig.coordinator.windowClosed(WINDOW);
    for (let index = 0; index < 200 && rig.removedDirs.length === 0; index++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(rig.removedDirs).toEqual(['/tmp/out']);
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test('an unfinished handoff keeps its export for Resume until Close and blocks a new upload', async () => {
    const rig = createRig({
      opens: [{ ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' }],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({ ok: false, reason: 'blocked' });
    expect(rig.removedDirs).toEqual([]);
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
    expect(rig.cloud.createKeys).toHaveLength(1);
  });

  test('attachments the user cleared reach folder sync as kept on this computer', async () => {
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [], keptAttachments: ['media/pic.png'] },
    });
    await rig.coordinator.start(rig.event, {
      ...INPUT,
      include: { ...INPUT.include, attachments: false },
    });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.hostRequests.find((request) => request.kind === 'seed')).toMatchObject({
      assets: [],
      localOnly: ['media/huge.zip'],
      keptAttachments: ['media/pic.png'],
    });
  });

  test('a page exported as a read-only file uploads and reaches folder sync even when attachments are cleared', async () => {
    const page = {
      relPath: 'notes/big.md',
      absPath: '/work/notes/notes/big.md',
      size: 3,
      sha256: 'e'.repeat(64),
      contentType: 'text/markdown',
    };
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [page], keptAttachments: ['images/diagram.png'] },
    });
    await rig.coordinator.start(rig.event, {
      ...INPUT,
      include: { ...INPUT.include, attachments: false },
    });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/asset'))).toEqual([
      expect.stringMatching(new RegExp(`^PUT ${IMPORTS_PATH}[^/]+/asset$`)),
    ]);
    expect(rig.hostRequests.find((request) => request.kind === 'seed')).toMatchObject({
      assets: [{ relPath: 'notes/big.md', assetId: null, sha256: 'e'.repeat(64), byteLength: 3 }],
      keptAttachments: ['images/diagram.png'],
    });
  });

  test('an unreadable journal stops the move before sending a fresh key', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ok-conversion-journal-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const rig = createRig();
    Object.assign(rig.deps, { journal: createFileConversionJournal(folder) });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'journal-unreadable',
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'journal-unreadable' });
    expect(rig.cloud.createKeys).toEqual([]);

    Object.assign(rig.deps, { journal: createFileConversionJournal(join(folder, 'moves.json')) });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createKeys).toHaveLength(1);
  });

  test.each([
    ['invalid JSON', '{"version":1,"entries":['],
    ['invalid entries', JSON.stringify({ version: 1, entries: null })],
    ['an unknown version', JSON.stringify({ version: 2, entries: [] })],
  ])('a move preserves a journal with %s and sends no create', async (_, journalText) => {
    const rig = createRig({ journalText });
    const preview = await rig.coordinator.preview(rig.event, false);
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(rig.cloud.createKeys).toEqual([]);
    expect(rig.journalText).toBe(journalText);
    expect(preview).toMatchObject({ ok: false, reason: 'journal-unreadable' });
    expect(status).toMatchObject({ stage: 'failed', problem: 'journal-unreadable' });
  });

  test('a damaged acceptance blocks a fresh key only for the matching creation', async () => {
    const rig = createRig({ creationPendingWhile: () => true });
    await rig.coordinator.start(rig.event, INPUT);
    const { attemptId } = await rig.settle();
    const stored = JSON.parse(rig.journalText ?? 'null');
    expect(stored.accepted[attemptId]).toBe(BRAIN_ID);
    stored.accepted[attemptId] = '';
    const journalText = JSON.stringify(stored);
    const after = createRig({ journalText });
    Object.assign(after.deps, { randomUUID: rig.deps.randomUUID });
    expect(await after.coordinator.preview(after.event, false)).toMatchObject({
      ok: false,
      reason: 'journal-unreadable',
    });
    await after.coordinator.start(after.event, INPUT);
    expect(await after.settle()).toMatchObject({ stage: 'failed', problem: 'journal-unreadable' });
    expect(after.cloud.createKeys).toEqual([]);
    expect(after.journalText).toBe(journalText);
    const other = createRig({ journalText, userId: () => 'AnotherOwner0000000000000000AbCd' });
    Object.assign(other.deps, { randomUUID: rig.deps.randomUUID });
    expect(await other.coordinator.preview(other.event, false)).toMatchObject({ ok: true });
    await other.coordinator.start(other.event, INPUT);
    expect(await other.settle()).toMatchObject({ stage: 'ready' });
    expect(JSON.parse(other.journalText ?? 'null').accepted).toEqual(stored.accepted);
  });

  test('a taken address fails before the local brain is touched', async () => {
    const rig = createRig({ createStatus: 409 });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', problem: 'create-conflict' });
    expect(rig.calls).not.toContain('retire');
    expect(await rig.coordinator.aliasPreview(rig.event, INPUT)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.calls.some((call) => call.startsWith('reopen:'))).toBe(false);
  });

  test('a refused create that names no plan limit is still a taken address', async () => {
    const rig = createRig({
      createRefusal: {
        code: 'ALIAS_TAKEN',
        message: 'A project with this alias already exists in the workspace',
      },
      canManageBilling: true,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'create-conflict',
      planLimit: null,
    });
  });

  test('a creation key conflict asks for a check before choosing another address', async () => {
    const rig = createRig({
      createRefusal: {
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Earlier create was moved',
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'create-unconfirmed',
    });
    expect(rig.deps.journal.pendingCreates()).toEqual([]);
    expect(await rig.coordinator.aliasPreview(rig.event, INPUT)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
  });

  test('a create refused because the workspace is read-only says so instead of a taken address', async () => {
    const rig = createRig({
      createRefusal: {
        code: 'WORKSPACE_READ_ONLY',
        message:
          'This workspace is read-only until a workspace owner subscribes. Ask an owner to subscribe in Billing.',
        data: { reasons: ['workspace_read_only'] },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'workspace-read-only',
      planLimit: null,
    });
    expect(rig.calls).not.toContain('retire');
    expect(rig.deps.journal.pendingCreates()).toEqual([]);
  });

  test('a plan brain limit names the limit and its maximum instead of a taken address', async () => {
    const rig = createRig({ createRefusal: BRAIN_LIMIT });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: { limit: 'brainCount', maximum: 3, billing: { access: 'none' } },
    });
    expect(rig.calls).not.toContain('retire');
    expect(rig.cloud.createKeys).toEqual([]);
    const after = createRig({ journalText: rig.journalText, brainLimitReached: true });
    const preview = await after.coordinator.preview(after.event, false);
    expect(preview.ok && preview.workspaces[0]).toMatchObject({
      workspaceId: INPUT.workspaceId,
      canCreate: false,
    });
    expect(preview).not.toHaveProperty('pendingCreations');
  });

  test('a plan brain limit links someone who can manage billing to the billing settings of that workspace', async () => {
    const rig = createRig({ createRefusal: BRAIN_LIMIT, canManageBilling: true });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: {
        limit: 'brainCount',
        maximum: 3,
        billing: { access: 'manage', url: `${ORIGIN}/~/workspaces/ws-1/settings/billing` },
      },
    });
  });

  test('a plan brain limit is still reported when the cloud cannot say who manages billing', async () => {
    const rig = createRig({
      createRefusal: BRAIN_LIMIT,
      canManageBilling: true,
      workspacesStatus: 503,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: { limit: 'brainCount', maximum: 3, billing: { access: 'unknown' } },
    });
    expect(rig.cloud.log).toContain('GET /v1/workspaces');
  });

  const importRequests = (log: readonly string[]) =>
    log.filter((entry) => entry.startsWith(`PUT ${IMPORTS_PATH}`));

  test('a move whose pages would take the workspace past its document storage limit stops before registering, naming that limit', async () => {
    const rig = createRig({
      workspaceUsage: {
        documentStorage: { used: 999_999_970, limit: 1_000_000_000 },
        assetStorage: { used: 0, limit: 10_000_000_000 },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: { limit: 'documentStorage', maximum: 1_000_000_000, billing: { access: 'none' } },
    });
    expect(importRequests(rig.cloud.log)).toEqual([]);
  });

  test('a move whose attachments would take the workspace past its asset storage limit stops before registering, links billing, and closing leaves the empty cloud brain intact and reopens the local one', async () => {
    const rig = createRig({
      canManageBilling: true,
      workspaceUsage: {
        documentStorage: { used: 0, limit: 1_000_000_000 },
        assetStorage: { used: 9_999_999_998, limit: 10_000_000_000 },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: {
        limit: 'assetStorage',
        maximum: 10_000_000_000,
        billing: { access: 'manage', url: `${ORIGIN}/~/workspaces/ws-1/settings/billing` },
      },
    });
    expect(importRequests(rig.cloud.log)).toEqual([]);
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  test('a move whose attachments are more than one cloud brain holds stops before registering with that problem', async () => {
    const rig = createRig({
      exported: {
        ...EXPORTED,
        storageBytes: { documentStorage: 40, assetStorage: 100_000_000_001 },
      },
      workspaceUsage: {
        documentStorage: { used: 0, limit: null },
        assetStorage: { used: 0, limit: null },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'brain-attachment-limit',
      planLimit: null,
    });
    expect(importRequests(rig.cloud.log)).toEqual([]);
  });

  test('a move that fits exactly up to each limit goes ahead', async () => {
    const rig = createRig({
      workspaceUsage: {
        documentStorage: { used: 999_999_960, limit: 1_000_000_000 },
        assetStorage: { used: 9_999_999_997, limit: 10_000_000_000 },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
  });

  test('a move with no attachments goes ahead while only the workspace asset storage limit is over', async () => {
    const rig = createRig({
      exported: {
        ...EXPORTED,
        attachments: [],
        storageBytes: { documentStorage: 40, assetStorage: 0 },
      },
      workspaceUsage: {
        documentStorage: { used: 0, limit: 1_000_000_000 },
        assetStorage: { used: 11_000_000_000, limit: 10_000_000_000 },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(importRequests(rig.cloud.log)[0]).toMatch(new RegExp(`^PUT ${IMPORTS_PATH}[^/]+$`));
  });

  test('a workspace storage read that keeps failing ends as a cloud problem without registering', async () => {
    const rig = createRig({ workspaceUsageStatus: 503 });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });
    expect(rig.cloud.log.filter((entry) => entry === 'GET /v1/workspaces/ws-1')).toHaveLength(5);
    expect(importRequests(rig.cloud.log)).toEqual([]);
  });

  test('the import brain answers no other brain route until it is sealed, and a full move still finishes and applies its settings', async () => {
    const rig = createRig();
    const gated = await rig.cloud.fetch(`${ORIGIN}/v1/brains/${BRAIN_ID}/settings`, {
      method: 'GET',
      headers: { authorization: 'Bearer import-api-token' },
    });
    expect(gated.status).toBe(503);
    expect(await gated.json()).toMatchObject({ code: 'brain-importing' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.settingsChange).toEqual({ set: { 'validation.links': 'on' } });
  });

  const assetStorageLimitReached = async () =>
    importRefusal(507, 'STORAGE_LIMIT_REACHED', 'The workspace is over its asset storage limit.');

  test('an attachment refused for the asset storage limit after the check cancels the import without sealing, then names the limit the workspace has now', async () => {
    const rig = createRig({
      workspaceUsage: {
        documentStorage: { used: 0, limit: 1_000_000_000 },
        assetStorage: { used: 0, limit: 1_000_000 },
      },
      workspaceUsageLater: {
        documentStorage: { used: 0, limit: 1_000_000_000 },
        assetStorage: { used: 300_000, limit: 300_000 },
      },
      assetGate: assetStorageLimitReached,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: { limit: 'assetStorage', maximum: 300_000, billing: { access: 'none' } },
    });
    const cancelled = rig.cloud.log.findIndex((entry) => /^DELETE .*\/imports\/[^/]+$/.test(entry));
    const reread = rig.cloud.log.lastIndexOf('GET /v1/workspaces/ws-1');
    expect(cancelled).toBeGreaterThan(-1);
    expect(cancelled).toBeLessThan(reread);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
  });

  test('an attachment refused for the asset storage limit reports the plan limit without a size when the workspace can no longer be read', async () => {
    const rig = createRig({ workspaceUsageLater: 503, assetGate: assetStorageLimitReached });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: null,
    });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an attachment refused for the asset storage limit of a workspace the check found unlimited reports the plan limit without a size', async () => {
    const rig = createRig({
      workspaceUsage: {
        documentStorage: { used: 0, limit: null },
        assetStorage: { used: 0, limit: null },
      },
      assetGate: async () =>
        importRefusal(
          507,
          'STORAGE_LIMIT_REACHED',
          'The workspace is over its asset storage limit.',
        ),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: null,
    });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an attachment refused because the brain attachments would pass their total cancels the import without sealing and reports the brain attachment limit', async () => {
    const rig = createRig({
      assetGate: async () =>
        importRefusal(
          507,
          'STORAGE_FULL',
          'This 3-byte attachment would take the brain past the 2 bytes its attachments can use.',
        ),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'brain-attachment-limit',
      planLimit: null,
    });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an attachment refused because the brain storage space is at its stop is not reported as too many attachments', async () => {
    const full =
      "This import does not fit in the brain's storage space. Cancel it, then register a smaller import on this brain or import into another brain.";
    const rig = createRig({
      assetGate: async () =>
        importRefusal(507, 'STORAGE_FULL', full, {
          capacity: {
            state: 'full',
            usedBytes: 16_000_000,
            stopBytes: 15_938_356,
            resumeBelowBytes: 15_099_495,
            message: full,
          },
        }),
    });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', message: full, planLimit: null });
    expect(status.problem).not.toBe('brain-attachment-limit');
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an import refused at register because the workspace is over a storage limit reports the plan limit', async () => {
    const rig = createRig({
      registerRefusal: () =>
        importRefusal(507, 'STORAGE_LIMIT_REACHED', 'The workspace is over its storage limit.'),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: null,
    });
    expect(rig.cloud.batches).toEqual([]);
  });

  test('a cloud outage while checking the account is retried, then reported as a cloud problem', async () => {
    const rig = createRig({ accountStatusSequence: [503, 503, 503, 503, 503, 503] });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });
    expect(status.message).toContain('Checking your cloud account failed with HTTP 503');
    expect(status.message).toContain('req-outage');
    expect(rig.cloud.log.filter((entry) => entry === 'GET /v1/me')).toHaveLength(5);
    expect(rig.cloud.log).not.toContain('POST /v1/workspaces/ws-1/brains');
  });

  test('stopping during a retry wait ends the attempt without another request', async () => {
    const rig = createRig({ accountStatusSequence: [503, 503, 503, 503, 503, 503] });
    vi.spyOn(rig.deps, 'sleep').mockImplementation(async () => {
      await rig.coordinator.stop(rig.event, rig.attemptId);
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'stopped' });
    expect(rig.cloud.log.filter((entry) => entry === 'GET /v1/me')).toHaveLength(1);
    expect(rig.cloud.log).not.toContain('POST /v1/workspaces/ws-1/brains');
  });

  test('a brief cloud outage while checking the account recovers on retry', async () => {
    const rig = createRig({ accountStatusSequence: [503, 200] });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.log.filter((entry) => entry === 'GET /v1/me')).toHaveLength(2);
  });

  test('account checks wait for Retry-After on each rate limit', async () => {
    const rig = createRig({ accountStatusSequence: [429, 429, 200] });
    const reads: number[] = [];
    const fetch = rig.deps.fetch;
    const record = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
      if (new URL(url).pathname === '/v1/me') reads.push(rig.deps.now());
      return fetch(url, init);
    });
    onTestFinished(() => record.mockRestore());
    const started = rig.deps.now();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(reads).toEqual([started, started + 60_000, started + 120_000]);
  });

  test('a new brain that becomes ready is used within a quarter of a second', async () => {
    const reads: number[] = [];
    const rig = createRig({
      brainReadDelay: async () => {
        reads.push(rig.deps.now());
      },
      creationPendingWhile: () => rig.deps.now() < started + 3_100,
    });
    const started = rig.deps.now();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(reads.at(-2)).toBeLessThan(started + 3_100);
    expect(reads.at(-1)).toBe(started + 3_250);
  });

  test('a limited provisioning read waits for Retry-After and finishes the accepted creation', async () => {
    const polls: number[] = [];
    const rig = createRig({
      brainRetryAfterSeconds: [60],
      brainReadDelay: async () => {
        polls.push(rig.deps.now());
      },
    });
    const started = rig.deps.now();

    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(polls).toEqual([started, started + 60_000]);
    expect(rig.cloud.createKeys).toHaveLength(1);
    expect(rig.cloud.deleted).toBe(false);
  });

  test.each([0, 1])(
    'a rate limit with no time for another provisioning read preserves the refusal after %i ms per read',
    async (readMs) => {
      const rig = createRig({
        brainRetryAfterSeconds: [60, 60],
        brainReadDelay: () => rig.deps.sleep(readMs),
      });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({
        stage: 'failed',
        problem: 'cloud-unavailable',
        message: 'Checking the new cloud brain failed with HTTP 429 (request req-throttled)',
      });
      expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(
        2,
      );
      expect(rig.cloud.deleted).toBe(false);
      expect(rig.cloud.createKeys).toHaveLength(1);
      const [key] = rig.cloud.createKeys;
      expect(rig.deps.journal.pendingCreates()).toMatchObject([{ idempotencyKey: key }]);

      await rig.deps.sleep(60_000);
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
      expect(rig.cloud.createKeys).toEqual([key, key]);
      expect(rig.deps.journal.pendingCreates()).toEqual([]);
    },
  );

  test('a throttled create replay keeps the pending brain and creation key without a cleanup read', async () => {
    const rig = createRig({
      brainRetryAfterSeconds: [60, 60],
      createReplayStatus: 429,
      creationPendingWhile: (creates) => creates < 3,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });
    const [key] = rig.cloud.createKeys;

    await rig.deps.sleep(60_000);
    await rig.coordinator.start(rig.event, INPUT);
    const replay = await rig.settle();
    expect(rig.cloud.createKeys).toEqual([key, key]);
    expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(2);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.pendingCreates()).toMatchObject([{ idempotencyKey: key }]);
    expect(replay).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });

    await rig.deps.sleep(60_000);
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(rig.cloud.createKeys).toEqual([key, key, key]);
    expect(rig.deps.journal.pendingCreates()).toEqual([]);
  });

  test('stopping during a provisioning rate limit keeps the creation pending without another read', async () => {
    const rig = createRig({ brainRetryAfterSeconds: [60] });
    vi.spyOn(rig.deps, 'sleep').mockImplementation(async () => {
      await rig.coordinator.stop(rig.event, rig.attemptId);
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'stopped' });
    expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(1);
    expect(rig.deps.journal.pendingCreates()).toMatchObject([
      { idempotencyKey: rig.cloud.createKeys[0] },
    ]);
  });

  test('a failed creation at the provisioning deadline retires its key without cleanup', async () => {
    const rig = createRig({
      creationFailsAfterAccept: true,
      brainReadDelay: () => rig.deps.sleep(120_000),
      deleteStatus: 404,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      message: 'Cloud could not create the brain.',
    });
    expect(rig.deps.journal.pendingCreates()).toEqual([]);
    expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(1);
    expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    expect(rig.cloud.createKeys).toHaveLength(2);
    expect(rig.cloud.createKeys[1]).not.toBe(rig.cloud.createKeys[0]);
  });

  test.each([
    { timeoutMs: 30_000, reads: 2 },
    { timeoutMs: 120_000, reads: 1 },
  ])(
    'a 429 whose body times out after $timeoutMs ms defers cleanup',
    async ({ timeoutMs, reads }) => {
      const rig = createRig({ brainRetryAfterSeconds: [60, 60] });
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const timer = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => (ms === 120_000 ? deadline.signal : timeout(ms)));
      onTestFinished(() => timer.mockRestore());
      const fetch = rig.deps.fetch;
      const stall = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
        const response = await fetch(url, init);
        if (response.status === 429) {
          response.headers.set('x-request-id', 'req-headers');
          vi.spyOn(response, 'text').mockImplementation(async () => {
            await rig.deps.sleep(timeoutMs);
            const error = new DOMException('Deadline', 'TimeoutError');
            if (timeoutMs === 120_000) deadline.abort(error);
            throw error;
          });
        }
        return response;
      });
      onTestFinished(() => stall.mockRestore());
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({
        stage: 'failed',
        problem: 'cloud-unavailable',
        message: 'Checking the new cloud brain failed with HTTP 429 (request req-headers)',
      });
      expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(
        reads,
      );
      expect(rig.deps.journal.pendingCreates()).toMatchObject([
        { idempotencyKey: rig.cloud.createKeys[0] },
      ]);
    },
  );

  test('a ready response after the provisioning deadline does not start an import', async () => {
    const rig = createRig({
      brainRetryAfterSeconds: [60, 10],
      brainReadDelay: () => rig.deps.sleep(17_000),
    });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    expect(status.message).toContain('took too long');
    expect(rig.cloud.batches).toEqual([]);
  });

  test('a cloud that never finishes provisioning reports the stall, not a connection problem', async () => {
    const rig = createRig({ creationPendingWhile: () => true });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    expect(status.message).toContain('took too long');
    expect(rig.cloud.deleted).toBe(false);
  });

  test('a cloud brain whose creation failed reports the failure instead of waiting for it', async () => {
    const rig = createRig({ creationFails: true });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed' });
    expect(status.message).toContain('Cloud could not create the brain.');
  });

  test.each([
    { answered: 'in the create answer', options: { creationFails: true } },
    { answered: 'on a later read', options: { creationFailsAfterAccept: true } },
  ])(
    'trying again after a creation Cloud reported failed $answered sends a new key and removes nothing',
    async ({ options }) => {
      const rig = createRig({ ...options, deleteStatus: 409 });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'failed' });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'failed' });
      expect(rig.cloud.createKeys).toHaveLength(2);
      expect(rig.cloud.createKeys[1]).not.toBe(rig.cloud.createKeys[0]);
      expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
    },
  );

  test('a Stop while the read that reports the creation failed is in flight still retires its brain and key', async () => {
    const failedRead = Promise.withResolvers<void>();
    let reading = false;
    const rig = createRig({
      creationFailsAfterAccept: true,
      deleteStatus: 409,
      brainReadDelay: async () => {
        reading = true;
        await failedRead.promise;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    await vi.waitFor(() => expect(reading).toBe(true));
    await rig.coordinator.stop(rig.event, rig.attemptId);
    failedRead.resolve();
    expect(await rig.settle()).toMatchObject({ stage: 'stopped' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    expect(rig.cloud.createKeys).toHaveLength(2);
    expect(rig.cloud.createKeys[1]).not.toBe(rig.cloud.createKeys[0]);
    expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
  });

  test('a move cannot dispatch a create without saving its request first', async () => {
    const rig = createRig({
      writeJournal: () => {
        throw new Error('Cannot write conversion journal');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    expect(rig.cloud.createKeys).toEqual([]);
  });

  test('an expired session while retrying a lost create keeps the original key and body', async () => {
    const rig = createRig({
      createReplayStatus: 401,
      onCreated: (count) => {
        if (count === 1) throw new TypeError('Lost create reply');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createKeys).toHaveLength(3);
    expect(new Set(rig.cloud.createKeys).size).toBe(1);
    expect(rig.cloud.createBodies).toHaveLength(2);
    expect(rig.cloud.createBodies[1]).toEqual(rig.cloud.createBodies[0]);
  });

  test('a restart before the create reply restores the alias and request without another destination', async () => {
    let atSend: string | null = null;
    const rig = createRig({
      onCreated: (count) => {
        if (count !== 1) return;
        atSend = rig.journalText;
        throw new TypeError('Lost create reply');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    const restarted = createRig({ cloud: rig.cloud, journalText: atSend });
    Object.assign(restarted.deps, { randomUUID: rig.deps.randomUUID });
    await restarted.coordinator.recover();
    const preview = { workspaceId: INPUT.workspaceId, name: INPUT.name };
    expect(await restarted.coordinator.preview(restarted.event, false)).toMatchObject({
      ok: true,
      pendingCreations: [{ ...preview, alias: INPUT.alias, audience: INPUT.audience }],
    });
    await restarted.coordinator.start(restarted.event, INPUT);
    expect(await restarted.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createBodies).toHaveLength(2);
    expect(rig.cloud.createBodies[1]).toEqual(rig.cloud.createBodies[0]);
    expect(await restarted.coordinator.aliasPreview(restarted.event, preview)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
  });

  test('changing access after a lost reply leaves both creates independently resumable', async () => {
    const rig = createRig({
      onCreated: (count) => {
        if (count <= 2) throw new TypeError('Lost create reply');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    const fresh = await rig.coordinator.aliasPreview(rig.event, INPUT);
    expect(fresh).toEqual({ ok: true, alias: 'team-notes-2' });
    await rig.coordinator.start(rig.event, { ...INPUT, audience: 'team', alias: 'team-notes-2' });
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    const [original, changed] = rig.cloud.createKeys;
    expect(changed).not.toBe(original);

    const restarted = createRig({ cloud: rig.cloud, journalText: rig.journalText });
    Object.assign(restarted.deps, { randomUUID: rig.deps.randomUUID });
    await restarted.coordinator.start(restarted.event, INPUT);
    expect(await restarted.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createKeys).toEqual([original, changed, original]);
    expect(restarted.deps.journal.pendingCreates()).toMatchObject([{ idempotencyKey: changed }]);
  });

  test('a different description cannot reuse an unresolved address', async () => {
    let projectDescription = 'Team notes';
    const rig = createRig({
      get inventory() {
        return inventory({ projectDescription });
      },
      onCreated: () => {
        throw new TypeError('Lost create reply');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    projectDescription = 'Different description';
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok).toBe(true);
    expect(preview).not.toHaveProperty('pendingCreations');
    expect(await rig.coordinator.aliasPreview(rig.event, INPUT)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
  });

  test('a different signed-in account never resumes the previous move', async () => {
    let userId = OWNER;
    const rig = createRig({
      userId: () => userId,
      creationPendingWhile: (creates) => creates < 2,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    userId = 'SecondOwner';
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok).toBe(true);
    expect(preview).not.toHaveProperty('pendingCreations');
    expect(await rig.coordinator.aliasPreview(rig.event, INPUT)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(new Set(rig.cloud.createKeys).size).toBe(2);
  });

  test('retrying after a stalled create that could not be removed resumes the same cloud operation', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    expect(rig.cloud.deleted).toBe(false);
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.createKeys).toHaveLength(2);
    expect(rig.cloud.createKeys[1]).toBe(rig.cloud.createKeys[0]);
  });

  test('a resumed create that stalls again keeps sending the key the cloud first saw', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 3,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.createKeys).toHaveLength(3);
    expect(new Set(rig.cloud.createKeys).size).toBe(1);
  });

  test('a resumed create refused by a busy Cloud keeps the saved brain and the key for the next try', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      createReplayStatus: 503,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.createKeys).toHaveLength(3);
    expect(new Set(rig.cloud.createKeys).size).toBe(1);
  });

  test('a resumed create refused by a busy Cloud keeps its brain once it is ready instead of deleting it', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      createReplayStatus: 503,
      deleteRefusedWhilePending: true,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    expect(rig.cloud.deleted).toBe(false);
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.deleted).toBe(false);
    expect(new Set(rig.cloud.createKeys).size).toBe(1);
  });

  test('after a stalled create that could not be removed, a name edited only in case asks the cloud for a free address instead of reusing the stuck one', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      pendingCreations: [{ name: INPUT.name, alias: INPUT.alias, audience: INPUT.audience }],
    });
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: 'team notes' }),
    ).toEqual({ ok: true, alias: 'team-notes-2' });
    expect(rig.cloud.aliasPreviews).toEqual(['team notes']);
  });

  test('retrying a stalled create with a different destination starts a fresh create', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, { ...INPUT, alias: 'team-notes-2' });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.createKeys).toHaveLength(2);
    expect(rig.cloud.createKeys[1]).not.toBe(rig.cloud.createKeys[0]);
    expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
  });

  test('a lost register reply cancels that upload without deleting its Cloud brain on Close or restart', async () => {
    const rig = createRig();
    const fetch = rig.deps.fetch;
    Object.assign(rig.deps, {
      fetch: async (url: string, init: RequestInit) => {
        const answer = await fetch(url, init);
        if (init.method === 'PUT' && IMPORT_ROUTE.test(new URL(url).pathname))
          throw new TypeError('Reply lost');
        return answer;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    const result = await rig.settle();
    expect(result).toMatchObject({ stage: 'failed', problem: 'network' });
    expect(rig.cloud.log).toContain(`DELETE ${IMPORTS_PATH}${result.attemptId}`);
    await rig.coordinator.dismiss(rig.event, result.attemptId);
    await createRig({ cloud: rig.cloud, journalText: rig.journalText }).coordinator.recover();
    expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  describe('a restart during upload', () => {
    const LARGE = CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES + 1;
    const TWO_ATTACHMENTS: ConvertExportSummary = {
      ...EXPORTED,
      attachments: [
        { ...EXPORTED.attachments[0], size: LARGE },
        {
          relPath: 'images/photo.png',
          absPath: '/work/notes/images/photo.png',
          size: LARGE,
          sha256: 'e'.repeat(64),
          contentType: 'image/png',
        },
      ],
    };

    async function quitWhileSending(
      stopAt: string,
      exported: ConvertExportSummary = EXPORTED,
      input: CloudConvertStartInput = INPUT,
    ) {
      const reached = Promise.withResolvers<void>();
      const sent: string[] = [];
      let running = true;
      let user = OWNER;
      const cloud = createFakeCloud({
        userId: () => user,
        assetGate: ({ relPath }) => {
          if (running && relPath === stopAt) {
            reached.resolve();
            return new Promise<never>(() => {});
          }
          sent.push(relPath);
          return Promise.resolve(undefined);
        },
      });
      const first = createRig({ cloud, exported });
      await first.coordinator.start(first.event, input);
      await reached.promise;
      const attemptId = first.attemptId;
      return {
        cloud,
        sent,
        attemptId,
        first,
        relaunch(
          options: {
            exported?: ConvertExportSummary;
            receiptFailure?: Error;
            userId?: string;
            opens?: readonly CloudOpenResult[];
            readText?: (path: string) => string | undefined;
          } = {},
        ) {
          running = false;
          if (options.userId !== undefined) user = options.userId;
          return createRig({
            cloud,
            journalText: first.journalText,
            exported: options.exported ?? exported,
            window: null,
            ...(options.receiptFailure === undefined
              ? {}
              : { receiptFailure: options.receiptFailure }),
            ...(options.opens === undefined ? {} : { opens: options.opens }),
            ...(options.readText === undefined ? {} : { readText: options.readText }),
          });
        },
      };
    }

    test('after the pages were sent, the next launch resumes the same import instead of cancelling it or creating another brain', async () => {
      const move = await quitWhileSending('images/diagram.png');
      expect(move.cloud.batches).toEqual([1, 2, 3]);

      const relaunched = move.relaunch();
      await relaunched.coordinator.recover();

      expect(move.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
      expect(move.cloud.createKeys).toHaveLength(1);
      expect(move.cloud.batches).toEqual([1, 2, 3]);
      expect(move.sent).toEqual(['images/diagram.png']);
      expect(move.cloud.log).toContain(`POST ${IMPORTS_PATH}${move.attemptId}/seal`);
      expect(relaunched.coordinator.status(relaunched.event)).toMatchObject({
        attemptId: move.attemptId,
        stage: 'ready',
        projectUrl: BRAIN_URL,
      });
      expect(relaunched.calls).toContain(`open:${BRAIN_URL}:undefined`);
      expect(relaunched.calls).not.toContain('retire');
      expect(relaunched.deps.journal.get(move.attemptId)).toMatchObject({ state: 'converted' });
      expect(relaunched.logs).toContainEqual(
        expect.objectContaining({
          message: 'cloud.convert.resumed',
          payload: expect.objectContaining({ attemptId: move.attemptId, nextBatchNumber: 4 }),
        }),
      );
    });

    test('a folder moved with its branch chosen at the repository root resumes too', async () => {
      const move = await quitWhileSending('images/diagram.png', EXPORTED, {
        ...INPUT,
        branches: [{ coverageRoot: '', branchRef: 'refs/heads/work' }],
      });

      const relaunched = move.relaunch();
      const bound = vi.spyOn(relaunched.deps, 'bindPrepared');
      await relaunched.coordinator.recover();

      expect(move.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
      expect(relaunched.coordinator.status(relaunched.event)).toMatchObject({ stage: 'ready' });
      expect(bound).toHaveBeenCalledWith(
        expect.objectContaining({
          branches: [{ coverageRoot: '', branchRef: 'refs/heads/work' }],
        }),
      );
    });

    test('a window at launch sees the resumed move exporting pages', async () => {
      const move = await quitWhileSending('images/diagram.png');
      const relaunched = move.relaunch();
      const exporting = Promise.withResolvers<string>();
      const reached = Promise.withResolvers<void>();
      vi.spyOn(relaunched.deps, 'makeTempDir').mockImplementation(() => {
        reached.resolve();
        return exporting.promise;
      });

      const recovered = relaunched.coordinator.recover();
      await reached.promise;
      expect(relaunched.coordinator.status(relaunched.event)).toMatchObject({
        attemptId: move.attemptId,
        stage: 'exporting',
        canStop: true,
      });
      exporting.resolve('/tmp/out');
      await recovered;

      expect(relaunched.coordinator.status(relaunched.event)).toMatchObject({ stage: 'ready' });
    });

    test.each(['busy', 'paused', 'unreadable', 'missing'] as const)(
      'recovery when the first source is %s leaves the second upload free to resume',
      async (first) => {
        const move = await quitWhileSending('images/diagram.png');
        const next = move.relaunch();
        const entry = next.deps.journal.get(move.attemptId);
        if (!entry?.resume || !entry.move || !('request' in entry.move.owner))
          throw new Error('missing upload');
        const other = '/work/other';
        const otherId = '33333333-3333-4333-8333-333333333332';
        next.deps.journal.upsert({
          ...entry,
          attemptId: otherId,
          projectPath: other,
          project: { ...BRAIN, projectDir: other, contentDir: other },
          move: {
            ...entry.move,
            owner: {
              ...entry.move.owner,
              request: {
                ...entry.move.owner.request,
                localBrainId: localBrain(2).brainId,
                projectPath: other,
              },
            },
          },
          resume: { ...entry.resume, lockDir: other },
          projectUrl: `${ORIGIN}/brains/${OTHER_BRAIN_ID}`,
          cloudProjectId: OTHER_BRAIN_ID,
        });
        next.deps.journal.upsert(entry);
        const release = vi.fn();
        const lock = vi.spyOn(next.deps, 'holdLocalBrain').mockImplementation(async (source) => {
          if (source.projectPath !== other) return { release };
          if (first === 'paused')
            throw Object.assign(new Error('No room for the lock'), { code: 'ENOSPC' });
          return { heldBy: 1234 };
        });
        if (first === 'unreadable')
          vi.spyOn(next.deps.journal, 'get').mockImplementationOnce(() => {
            throw new Error('Cannot read journal');
          });
        if (first === 'missing')
          vi.spyOn(next.deps, 'pathExists').mockImplementation((path) => path !== other);
        const recovering = next.coordinator.recover();
        if (first === 'missing') {
          expect(next.coordinator.status(next.event)).toBeNull();
          expect(await next.coordinator.start(next.event, INPUT)).toEqual({
            ok: false,
            reason: 'busy',
          });
        }
        await recovering;
        expect(lock).toHaveBeenCalledWith(
          expect.objectContaining({ projectPath: entry.projectPath }),
        );
        if (first === 'paused') {
          expect(next.coordinator.status(next.event)).toMatchObject({
            attemptId: otherId,
            problem: 'upload-paused',
          });
          vi.spyOn(next.deps, 'atHome').mockReturnValue(false);
        }
        expect(next.coordinator.status(next.event)).toMatchObject({
          attemptId: move.attemptId,
          stage: 'ready',
        });
        expect(move.cloud.log).not.toContain(`DELETE ${IMPORTS_PATH}${move.attemptId}`);
        expect(move.cloud.batches).toEqual([1, 2, 3]);
        expect(move.sent).toEqual(['images/diagram.png']);
        expect(release).toHaveBeenCalledOnce();
      },
    );

    test('a busy source finishes the attempt Home saw while waiting for the lock', async () => {
      const move = await quitWhileSending('images/diagram.png');
      const next = move.relaunch();
      vi.spyOn(next.deps, 'holdLocalBrain').mockResolvedValue({ heldBy: 1234 });
      const recovery = next.coordinator.recover();
      expect(next.coordinator.status(next.event)?.attemptId).toBe(move.attemptId);
      await recovery;
      expect(next.coordinator.status(next.event)).toMatchObject({
        stage: 'stopped',
        destination: CHOSEN_DESTINATION,
      });
      expect(move.cloud.log).toContainEqual(IMPORT_CANCELLED);
      expect(next.calls).not.toContain('host:export');
      const retryOf = move.attemptId;
      expect(await next.coordinator.preview(next.event, false, retryOf)).toMatchObject({
        ok: true,
        folder: '/work/notes',
      });
      expect(
        await next.coordinator.aliasPreview(next.event, { ...CHOSEN_DESTINATION, retryOf }),
      ).toMatchObject({ ok: true });
    });

    test('Home sees recovery while the lock is being acquired and a full lock volume pauses it', async () => {
      const move = await quitWhileSending('images/diagram.png');
      const next = move.relaunch();
      vi.spyOn(next.deps, 'holdLocalBrain').mockRejectedValue(
        Object.assign(new Error('No space for the lock'), { code: 'ENOSPC' }),
      );
      const recovery = next.coordinator.recover();
      expect(next.coordinator.status(next.event)?.attemptId).toBe(move.attemptId);
      await recovery;
      expect(next.coordinator.status(next.event)?.problem).toBe('upload-paused');
      expect(move.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
      expect(next.deps.journal.get(move.attemptId)?.resume).toBeDefined();
    });

    test('a cancelled upload no longer offers to resume when its folder went offline', async () => {
      const move = await quitWhileSending('images/diagram.png');
      const next = move.relaunch();
      vi.spyOn(next.deps, 'availableScratchBytes').mockResolvedValue(0);
      await next.coordinator.recover();
      vi.spyOn(next.deps, 'pathExists').mockReturnValue(false);
      await expect(next.coordinator.dismiss(next.event, move.attemptId)).rejects.toThrow(
        'still needs attention',
      );
      expect(move.cloud.log).toContainEqual(IMPORT_CANCELLED);
      expect(next.deps.journal.get(move.attemptId)?.state).toBe('clearing');
      expect(next.coordinator.status(next.event)?.problem).toBe('move-unconfirmed');
    });

    test('a full disk during receipt verification after re-registration restores the local brain', async () => {
      const move = await quitWhileSending('images/diagram.png');
      const next = move.relaunch({
        receiptFailure: Object.assign(new Error('No space left'), { code: 'SQLITE_FULL' }),
      });
      await next.coordinator.recover();
      expect(next.coordinator.status(next.event)).toMatchObject({
        stage: 'failed',
        problem: 'disk-full',
      });
      expect(move.cloud.log).toContainEqual(IMPORT_CANCELLED);
      expect(move.sent).toEqual([]);
      expect(next.calls).toContain('host:clear');
      expect(next.deps.journal.get(move.attemptId)).toBeUndefined();
    });

    test.each(['app', 'temp'] as const)(
      'a low %s volume still pauses recovery when the other volume cannot be read',
      async (low) => {
        const move = await quitWhileSending('images/diagram.png');
        const next = move.relaunch();
        vi.spyOn(next.deps, 'availableScratchBytes').mockImplementation(async (volume) => {
          if (volume === low) return 0;
          throw Object.assign(new Error('No such directory'), { code: 'ENOENT' });
        });
        await next.coordinator.recover();
        expect(next.coordinator.status(next.event)?.problem).toBe('upload-paused');
        expect(next.calls).not.toContain('host:export');
        expect(move.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
      },
    );

    test('running out of disk on relaunch keeps the upload resumable until dismissed', async () => {
      const move = await quitWhileSending('images/diagram.png');
      const relaunched = move.relaunch();
      const release = vi.fn();
      vi.spyOn(relaunched.deps, 'holdLocalBrain').mockResolvedValue({ release });
      vi.spyOn(relaunched.deps, 'makeTempDir').mockRejectedValue(
        Object.assign(new Error('No space left'), { code: 'ENOSPC' }),
      );
      await relaunched.coordinator.recover();
      expect(release).toHaveBeenCalledOnce();
      expect(relaunched.coordinator.status(relaunched.event)).toMatchObject({
        stage: 'needs-attention',
        problem: 'upload-paused',
      });
      expect(move.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
      expect(relaunched.deps.journal.get(move.attemptId)?.resume).toBeDefined();
      await relaunched.coordinator.dismiss(relaunched.event, move.attemptId);
      expect(move.cloud.log).toContainEqual(IMPORT_CANCELLED);
      expect(relaunched.calls).toContain('host:clear');
    });

    test('rechecks the saved space estimate before resuming and skips uploaded pages on the next launch', async () => {
      const move = await quitWhileSending('images/diagram.png');
      const low = move.relaunch();
      vi.spyOn(low.deps, 'availableScratchBytes').mockResolvedValue(CLOUD_REQUEST_MAX_BYTES + 2048);
      await low.coordinator.recover();
      expect(low.coordinator.status(low.event)).toMatchObject({
        stage: 'needs-attention',
        problem: 'upload-paused',
      });
      expect(low.calls).not.toContain('host:export');
      const next = createRig({ cloud: move.cloud, journalText: low.journalText, window: null });
      await next.coordinator.recover();
      expect(next.coordinator.status(next.event)).toMatchObject({ stage: 'ready' });
      expect(move.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
      expect(move.cloud.batches).toEqual([1, 2, 3]);
    });

    test('a failed space reading on restart does not discard a partial upload', async () => {
      const move = await quitWhileSending('images/diagram.png');
      const next = move.relaunch();
      vi.spyOn(next.deps, 'availableScratchBytes').mockRejectedValue(
        Object.assign(new Error('no temp directory'), { code: 'ENOENT' }),
      );
      await next.coordinator.recover();
      expect(next.coordinator.status(next.event)).toMatchObject({ stage: 'ready' });
      expect(move.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
      expect(move.cloud.batches).toEqual([1, 2, 3]);
    });

    test('an older journal without a size estimate resumes with one request of space', async () => {
      const move = await quitWhileSending('images/diagram.png');
      const next = move.relaunch();
      const entry = next.deps.journal.get(move.attemptId);
      if (!entry?.resume) throw new Error('missing upload');
      const { estimatedScratchBytes, ...earlier } = entry.resume;
      expect(estimatedScratchBytes).toBe(6144);
      next.deps.journal.upsert({ ...entry, resume: earlier });
      const low = createRig({ cloud: move.cloud, journalText: next.journalText, window: null });
      vi.spyOn(low.deps, 'availableScratchBytes').mockResolvedValue(CLOUD_REQUEST_MAX_BYTES - 1);
      await low.coordinator.recover();
      expect(low.coordinator.status(low.event)?.problem).toBe('upload-paused');
      expect(low.calls).not.toContain('host:export');
      vi.spyOn(next.deps, 'availableScratchBytes').mockResolvedValue(CLOUD_REQUEST_MAX_BYTES);
      await next.coordinator.recover();
      expect(next.coordinator.status(next.event)).toMatchObject({ stage: 'ready' });
      expect(move.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
    });

    test('a Stop whose journal write fails is refused and the move keeps going', async () => {
      const move = await quitWhileSending('images/diagram.png');
      vi.spyOn(move.first.deps.journal, 'upsert').mockImplementation(() => {
        throw new Error('The disk is full.');
      });

      await expect(move.first.coordinator.stop(move.first.event, move.attemptId)).rejects.toThrow(
        'The disk is full.',
      );

      expect(move.first.coordinator.status(move.first.event)).toMatchObject({
        stage: 'uploading',
        canStop: true,
      });
    });

    test('a move stopped just before the app quit is not resumed at the next launch', async () => {
      const move = await quitWhileSending('images/diagram.png');
      await move.first.coordinator.stop(move.first.event, move.attemptId);

      const relaunched = move.relaunch();
      await relaunched.coordinator.recover();

      expect(move.sent).toEqual([]);
      expect(move.cloud.log).toContain(`DELETE ${IMPORTS_PATH}${move.attemptId}`);
      expect(relaunched.logs).toContainEqual(
        expect.objectContaining({
          message: 'cloud.convert.resume-declined',
          payload: { attemptId: move.attemptId, reason: 'no-resume-record' },
        }),
      );
    });

    test('a resumed move whose cloud window cannot open keeps Resume for the handoff', async () => {
      const move = await quitWhileSending('images/diagram.png');

      const relaunched = move.relaunch({
        opens: [
          { ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' },
          { ok: true, projectUrl: BRAIN_URL },
        ],
      });
      await relaunched.coordinator.recover();

      expect(relaunched.coordinator.status(relaunched.event)).toMatchObject({
        stage: 'needs-attention',
        problem: 'cloud-open-failed',
        canResume: true,
      });
      expect(await relaunched.coordinator.resume(relaunched.event, move.attemptId)).toEqual({
        ok: true,
      });
      expect(await relaunched.settle()).toMatchObject({ stage: 'ready' });
      expect(move.cloud.log.filter((line) => line.endsWith('/seal'))).toHaveLength(1);
    });

    test('a resumed move sends only the attachments the Cloud does not have yet', async () => {
      const move = await quitWhileSending('images/photo.png', TWO_ATTACHMENTS);
      expect(move.sent).toEqual(['images/diagram.png']);

      const relaunched = move.relaunch();
      await relaunched.coordinator.recover();

      expect(move.sent).toEqual(['images/diagram.png', 'images/photo.png']);
      expect(relaunched.coordinator.status(relaunched.event)).toMatchObject({ stage: 'ready' });
      expect(relaunched.logs).toContainEqual(
        expect.objectContaining({
          message: 'cloud.convert.step',
          payload: expect.objectContaining({
            step: 'attachments-sent',
            attachments: 2,
            alreadyStored: 1,
          }),
        }),
      );
    });

    test.each([
      {
        reason: 'source-changed',
        relaunch: {
          exported: {
            ...EXPORTED,
            attachments: [{ ...EXPORTED.attachments[0], sha256: 'f'.repeat(64) }],
          },
        },
        expire: false,
      },
      {
        reason: 'source-changed',
        relaunch: {
          readText: (path: string) =>
            path.endsWith('batch-2.json')
              ? JSON.stringify({ kind: 'document', records: ['edited'] })
              : undefined,
        },
        expire: false,
      },
      {
        reason: 'different-account',
        relaunch: { userId: 'SomeoneElse0000000000000000AbCd' },
        expire: false,
      },
      { reason: 'import-gone', relaunch: {}, expire: true },
    ])(
      'a move that cannot resume ($reason) falls back to the usual recovery and logs why',
      async ({ reason, relaunch, expire }) => {
        const move = await quitWhileSending('images/diagram.png');
        if (expire) move.cloud.expireImport();

        const relaunched = move.relaunch(relaunch);
        await relaunched.coordinator.recover();

        expect(move.sent).toEqual([]);
        expect(move.cloud.batches).toEqual([1, 2, 3]);
        expect(relaunched.coordinator.status(relaunched.event)).toMatchObject({
          attemptId: move.attemptId,
          stage: 'stopped',
          canStop: false,
        });
        expect(relaunched.logs).toContainEqual(
          expect.objectContaining({
            message: 'cloud.convert.resume-declined',
            payload: expect.objectContaining({ attemptId: move.attemptId, reason }),
          }),
        );
        if (reason !== 'different-account') {
          expect(move.cloud.log).toContain(`DELETE ${IMPORTS_PATH}${move.attemptId}`);
          expect(relaunched.deps.journal.list()).toEqual([]);
        }
      },
    );
  });

  test('Close, preview and Start use the verified local release while Cloud cancellation waits for recovery', async () => {
    let taken = false;
    const rig = createRig({
      get createStatus() {
        return taken ? 409 : 201;
      },
      registerRefusal: () =>
        importRefusal(422, 'IMPORT_VERSION_INCOMPATIBLE', 'Cannot accept this import'),
    });
    const fetch = rig.deps.fetch;
    let cancellations = 0;
    let offline = true;
    const busy = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
      if (init.method === 'DELETE' && new URL(url).pathname.startsWith(IMPORTS_PATH)) {
        cancellations++;
        if (offline) return importRefusal(503, 'SERVICE_UNAVAILABLE', 'Cloud is busy');
      }
      return fetch(url, init);
    });
    onTestFinished(() => busy.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();
    expect(failed).toMatchObject({ stage: 'failed', problem: 'schema-mismatch' });
    expect(rig.deps.journal.list()).toMatchObject([{ move: { local: 'released' } }]);
    expect(cancellations).toBe(1);
    await rig.coordinator.dismiss(rig.event, failed.attemptId);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(cancellations).toBe(1);
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
    taken = true;
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'create-conflict' });
    expect(cancellations).toBe(1);
    expect(rig.deps.journal.list()).toMatchObject([{ attemptId: failed.attemptId }]);
    offline = false;
    await rig.coordinator.recover();
    expect(cancellations).toBe(2);
    expect(rig.cloud.log).toContain(`DELETE ${IMPORTS_PATH}${failed.attemptId}`);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test.each(['register', 'seal'] as const)(
    'a stalled cancellation after %s stops waiting at 10 seconds and keeps unresolved work',
    async (stage) => {
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const timer = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => (ms === 10_000 ? deadline.signal : timeout(ms)));
      onTestFinished(() => timer.mockRestore());
      const rig = createRig(
        stage === 'seal'
          ? { sealMismatch: true }
          : {
              registerRefusal: () =>
                importRefusal(422, 'IMPORT_VERSION_INCOMPATIBLE', 'Cannot accept this import'),
            },
      );
      const fetch = rig.deps.fetch;
      const stalled = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
        if (init.method === 'DELETE' && new URL(url).pathname.startsWith(IMPORTS_PATH)) {
          deadline.abort(new DOMException('Deadline', 'TimeoutError'));
          return new Promise<Response>(() => {});
        }
        return fetch(url, init);
      });
      onTestFinished(() => stalled.mockRestore());
      await rig.coordinator.start(rig.event, INPUT);
      const failed = await rig.settle();
      expect(stalled).toHaveBeenCalledWith(
        expect.stringContaining(IMPORTS_PATH),
        expect.objectContaining({ method: 'DELETE', signal: deadline.signal }),
      );
      expect(failed).toMatchObject({
        stage: 'failed',
        problem: stage === 'seal' ? 'move-unconfirmed' : 'schema-mismatch',
      });
      expect(rig.deps.journal.list()).toMatchObject([
        { attemptId: failed.attemptId, move: { local: stage === 'seal' ? 'held' : 'released' } },
      ]);
      expect(rig.calls.includes('host:clear')).toBe(stage !== 'seal');
    },
  );

  test('a receipt mismatch keeps the brain closed, cleans up and reopens the local brain on dismiss', async () => {
    const rig = createRig({ sealMismatch: true });
    const other = windowShowingTheBrain();
    vi.spyOn(rig.deps, 'framesShowing').mockReturnValue([other]);
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({
      stage: 'failed',
      problem: 'receipt-mismatch',
      destination: CHOSEN_DESTINATION,
    });
    expect(status.message).toContain('document d2 is missing');
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.calls).toContain('host:clear');
    expect(rig.calls).not.toContain('host:mark:converted');
    expect(convertedMove(rig)).toBeUndefined();
    expect(other.ended).toEqual([]);
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(other.ended).toEqual([localBrain(1).brainId]);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test('a sealed move waits for the final local mark on Close, takes no more typing and never reopens a local copy', async () => {
    let held = true;
    const rig = createRig({
      get convertedMarkFails() {
        return held ? FOLDER_HELD : undefined;
      },
    });
    const shown = windowShowingTheBrain();
    vi.spyOn(rig.deps, 'framesShowing').mockReturnValue([shown]);
    const host = rig.deps.host();
    const dispose = vi.spyOn(host, 'dispose');
    const createHost = vi.spyOn(rig.deps, 'host').mockReturnValueOnce(host);
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();
    expect(failed).toMatchObject({
      stage: 'needs-attention',
      problem: 'local-mark-pending',
      projectUrl: BRAIN_URL,
    });
    await expect(rig.coordinator.dismiss(rig.event, failed.attemptId)).rejects.toThrow();
    expect(rig.coordinator.status(rig.event)).toEqual(failed);
    expect(rig.deps.journal.list()).toMatchObject([
      { state: 'sealed', attemptId: failed.attemptId },
    ]);
    expect(dispose).not.toHaveBeenCalled();
    expect(shown.held).toEqual([true]);
    expect(shown.ended).toEqual([]);
    held = false;
    await rig.coordinator.dismiss(rig.event, failed.attemptId);
    expect(createHost).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
      projectUrl: BRAIN_URL,
      projectName: INPUT.name,
    });
    expect(convertedMove(rig)).toMatchObject({
      attemptId: failed.attemptId,
    });
    expect(rig.calls).not.toContain('host:clear');
    expect(rig.calls).not.toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.cloud.deleted).toBe(false);
    expect(shown.held).toEqual([true]);
    expect(shown.ended).toEqual([localBrain(1).brainId]);
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test.each(['window', 'coordinator'])(
    'a sealed move releases its helper when the %s closes while the folder is locked',
    async (owner) => {
      const rig = createRig({ convertedMarkFails: FOLDER_HELD });
      const host = rig.deps.host();
      const dispose = vi.spyOn(host, 'dispose');
      vi.spyOn(rig.deps, 'host').mockReturnValueOnce(host);
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ problem: 'local-mark-pending' });
      expect(dispose).not.toHaveBeenCalled();
      if (owner === 'window') rig.coordinator.windowClosed(WINDOW);
      else rig.coordinator.dispose();
      expect(dispose).toHaveBeenCalledOnce();
      rig.coordinator.windowClosed(WINDOW);
      rig.coordinator.dispose();
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  test.each(['idle', 'marking'])(
    'a helper that exits while %s is replaced on the next Close',
    async (when) => {
      let failure: Error | undefined = FOLDER_HELD;
      const rig = createRig({
        get convertedMarkFails() {
          return failure;
        },
      });
      const host = { ...rig.deps.host(), closed: false };
      const createHost = vi.spyOn(rig.deps, 'host').mockReturnValueOnce(host);
      await rig.coordinator.start(rig.event, INPUT);
      const failed = await rig.settle();
      if (when === 'marking') {
        failure = new Error('The conversion helper stopped');
        await expect(rig.coordinator.dismiss(rig.event, failed.attemptId)).rejects.toThrow();
        expect(createHost).toHaveBeenCalledOnce();
      }
      host.closed = true;
      failure = undefined;
      await rig.coordinator.dismiss(rig.event, failed.attemptId);
      expect(createHost).toHaveBeenCalledTimes(2);
      expect(rig.coordinator.status(rig.event)).toBeNull();
    },
  );

  test('Close reopens a released brain even when the journal later becomes read only', async () => {
    let journalWritable = true;
    const rig = createRig({
      sealMismatch: true,
      writeJournal: () => {
        if (!journalWritable) throw new Error('Cannot write conversion journal');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();
    expect(failed).toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });
    journalWritable = false;
    await rig.coordinator.dismiss(rig.event, failed.attemptId);
    expect(rig.calls).toContain('host:clear');
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test('a Close that cannot free the brain reports it, keeps the move, and works once the folder is free', async () => {
    const rig = createRig({ sealMismatch: true, clearFails: [FOLDER_HELD, FOLDER_HELD, null] });
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();
    expect(failed).toMatchObject({ stage: 'failed', problem: 'move-unconfirmed' });
    await expect(rig.coordinator.dismiss(rig.event, failed.attemptId)).rejects.toThrow();
    expect(rig.calls.some((call) => /^(?:reopen|close-window):/.test(call))).toBe(false);
    expect(rig.coordinator.status(rig.event)).toEqual(failed);
    expect(rig.deps.journal.list()).toMatchObject([
      { state: 'clearing', cloudProjectId: BRAIN_ID },
    ]);

    await rig.coordinator.dismiss(rig.event, failed.attemptId);
    await rig.coordinator.dismiss(rig.event, failed.attemptId);
    expect(rig.calls.filter((call) => call === `reopen:/work/notes:${WINDOW}:folder`)).toHaveLength(
      1,
    );
    expect(rig.coordinator.status(rig.event)).toBeNull();
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a different window cannot dismiss even a known attempt unless it shows the same source', async () => {
    const rig = createRig({ sealMismatch: true });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });

    await rig.coordinator.dismiss(
      { sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent,
      rig.attemptId,
    );

    expect(rig.calls).not.toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'failed' });
    const source = rig.deps.windowProject(WINDOW);
    Object.assign(rig.deps, {
      windowProject: () => source,
      shownBrainPath: () => source?.projectPath,
    });
    await rig.coordinator.dismiss(
      { sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent,
      rig.attemptId,
    );
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  test('a delayed Close from an earlier attempt cannot dismiss its replacement', async () => {
    const rig = createRig({ sealMismatch: true });
    await rig.coordinator.start(rig.event, INPUT);
    const first = await rig.settle();
    await rig.coordinator.start(rig.event, { ...INPUT, alias: 'other' });
    const second = await rig.settle();
    expect(second.attemptId).not.toBe(first.attemptId);
    await rig.coordinator.dismiss(rig.event, first.attemptId);
    expect(rig.coordinator.status(rig.event)).toEqual(second);
    expect(rig.calls).not.toContain(`reopen:/work/notes:${WINDOW}:folder`);
    await rig.coordinator.dismiss(rig.event, second.attemptId);
    expect(rig.calls.filter((call) => call === `reopen:/work/notes:${WINDOW}:folder`)).toHaveLength(
      1,
    );
  });

  test('a retry of the same brain waits for a Close that is already reopening it', async () => {
    const rig = createRig({ sealMismatch: true });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onTestFinished(() => release.resolve());
    const reopen = rig.deps.reopenLocalBrain;
    Object.assign(rig.deps, {
      reopenLocalBrain: async (...args: Parameters<typeof reopen>) => {
        reached.resolve();
        await release.promise;
        await reopen(...args);
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    const first = await rig.settle();
    const dismissal = rig.coordinator.dismiss(rig.event, first.attemptId);
    await reached.promise;
    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({ ok: false, reason: 'busy' });
    release.resolve();
    await dismissal;
    expect(rig.calls.filter((call) => call === `reopen:/work/notes:${WINDOW}:folder`)).toHaveLength(
      1,
    );
  });

  test.each(['before', 'after'] as const)(
    'closing the displaced move %s the replacement never clears or reopens the replacement brain',
    async (order) => {
      let replacing = false;
      let pending = false;
      const rig = createRig({
        sealMismatch: true,
        clearFails: [FOLDER_HELD, null],
        get clearPending() {
          return pending;
        },
        get inventory() {
          return inventory({ localBrainId: localBrain(replacing ? 2 : 1).brainId });
        },
      });
      const window = rig.deps.windowProject(WINDOW);
      if (!window) throw new Error('Expected a device brain');
      const other = { sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent;
      Object.assign(rig.deps, {
        windowProject: (id: number) => ({
          ...window,
          windowId: id,
          brainId: localBrain(id === WINDOW ? 1 : 2).brainId,
        }),
        shownBrainPath: () => window.projectPath,
      });
      await rig.coordinator.start(rig.event, INPUT);
      const displaced = await rig.settle();
      expect(displaced.problem).toBe('move-unconfirmed');
      expect(rig.coordinator.status(other)).toBeNull();
      replacing = true;
      expect(await rig.coordinator.start(other, { ...INPUT, alias: 'replacement' })).toMatchObject({
        ok: true,
      });
      await expect.poll(() => rig.coordinator.status(other)?.stage).toBe('failed');
      const replacement = rig.coordinator.status(other);
      if (!replacement) throw new Error('Expected replacement move');
      expect(rig.coordinator.status(rig.event)).toEqual(displaced);
      pending = true;
      if (order === 'after') await rig.coordinator.dismiss(other, replacement.attemptId);
      await expect(rig.coordinator.dismiss(rig.event, displaced.attemptId)).rejects.toThrow();
      expect(rig.hostRequests.at(-1)).toMatchObject({
        kind: 'clear',
        attemptId: displaced.attemptId,
        localBrainId: window.brainId,
      });
      if (order === 'before') {
        expect(rig.coordinator.status(other)).toEqual(replacement);
        await rig.coordinator.dismiss(other, replacement.attemptId);
      }
      expect(rig.calls.filter((call) => call.startsWith('reopen:'))).toEqual([
        `reopen:/work/notes:${WINDOW + 1}:folder`,
      ]);
      expect(rig.deps.journal.list()).toMatchObject([
        { attemptId: displaced.attemptId, state: 'clearing' },
      ]);
      pending = false;
      await rig.coordinator.dismiss(rig.event, displaced.attemptId);
      expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
      expect(rig.deps.journal.list()).toEqual([]);
    },
  );

  test('a failed retry cannot adopt an earlier sealed move when the folder is still unavailable', async () => {
    const rig = createRig({ convertedMarkFails: FOLDER_HELD });
    await rig.coordinator.start(rig.event, INPUT);
    const sealed = await rig.settle();
    expect(sealed.problem).toBe('local-mark-pending');
    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({ ok: false, reason: 'blocked' });
    expect(rig.coordinator.status(rig.event)).toEqual(sealed);
    expect(rig.deps.journal.list()).toMatchObject([
      { attemptId: sealed.attemptId, state: 'sealed' },
    ]);
    expect(rig.cloud.createKeys).toHaveLength(1);
    expect(rig.calls).not.toContain('host:clear');
  });

  test('a failed attempt offers no Stop while it removes what it uploaded, and still ends as failed', async () => {
    const aborting = Promise.withResolvers<void>();
    const abortReached = Promise.withResolvers<void>();
    const rig = createRig({
      sealMismatch: true,
      abortDelay: () => {
        abortReached.resolve();
        return aborting.promise;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    await abortReached.promise;
    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'checking', canStop: false });
    await rig.coordinator.stop(rig.event, rig.attemptId);
    aborting.resolve();
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });
  });

  test.each([
    { cloud: 'offers Brotli', batchContentEncodings: ['br'], sent: 'br' },
    { cloud: 'offers no compression', batchContentEncodings: null, sent: null },
  ])(
    'a Cloud that $cloud receives every batch as $sent',
    async ({ batchContentEncodings, sent }) => {
      const rig = createRig({ batchContentEncodings });
      await rig.coordinator.start(rig.event, INPUT);
      expect((await rig.settle()).stage).toBe('ready');
      expect(rig.cloud.batches).toEqual([1, 2, 3]);
      expect(rig.cloud.batchEncodings).toEqual([sent, sent, sent]);
    },
  );

  test('an out-of-order answer resumes from the sequence the cloud expects', async () => {
    const rig = createRig({ outOfOrderOnce: true });
    await rig.coordinator.start(rig.event, INPUT);
    expect((await rig.settle()).stage).toBe('ready');
    expect(rig.cloud.batches).toEqual([1, 3]);
  });

  test('a local brain counts as moving to the Cloud only while its own move runs', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const rig = createRig({ batchDelay: () => gate });
    const moving = localBrain(1).brainId;
    expect(rig.coordinator.movingLocalBrain(moving)).toBe(false);
    await rig.coordinator.start(rig.event, INPUT);
    await expect.poll(() => rig.coordinator.status(rig.event)?.stage).toBe('uploading');

    expect(rig.coordinator.movingLocalBrain(moving)).toBe(true);
    expect(rig.coordinator.movingLocalBrain(localBrain(2).brainId)).toBe(false);

    release();
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.coordinator.movingLocalBrain(moving)).toBe(false);
  });

  test('stopping during upload cancels only the partial import and restores the local one', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const rig = createRig({ batchDelay: () => gate });
    await rig.coordinator.start(rig.event, INPUT);
    for (
      let index = 0;
      index < 200 && rig.coordinator.status(rig.event)?.stage !== 'uploading';
      index++
    )
      await new Promise((resolve) => setTimeout(resolve, 1));
    for (
      let index = 0;
      index < 200 && !rig.cloud.log.some((line) => line.endsWith('/batch'));
      index++
    )
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(rig.coordinator.status(rig.event)?.canStop).toBe(true);
    await rig.coordinator.stop(rig.event, rig.attemptId);
    release();
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'stopped', problem: null });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.calls).toContain('host:clear');
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.cloud.deleted).toBe(false);
  });

  test('stopping during creation preserves the exact request even after Close', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const rig = createRig({ brainReadDelay: () => gate, creationPendingWhile: () => true });
    await rig.coordinator.start(rig.event, INPUT);
    for (
      let index = 0;
      index < 200 && !rig.cloud.log.some((line) => line === `GET /v1/brains/${BRAIN_ID}`);
      index++
    )
      await new Promise((resolve) => setTimeout(resolve, 1));
    await rig.coordinator.stop(rig.event, rig.attemptId);
    release();
    expect(await rig.settle()).toMatchObject({ stage: 'stopped', projectUrl: BRAIN_URL });
    expect(rig.calls).not.toContain('retire');
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.pendingCreates()).toMatchObject([
      { cloudProjectId: BRAIN_ID, idempotencyKey: rig.cloud.createKeys[0] },
    ]);
  });

  test('blockers refuse to start', async () => {
    const rig = createRig({
      inventory: inventory({ blockers: [{ reason: 'name-collision', items: ['notes/plan.md'] }] }),
    });
    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({ ok: false, reason: 'blocked' });
    expect(await rig.coordinator.start(rig.event, { ...INPUT, alias: 'Bad Alias' })).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  test('pages waiting for their files never refuse a start: the move runs to ready and reports what still waits, by cause, the export, the seed and the files it kept off folder sync together, leaving out a hold the seed could not carry because its file went away', async () => {
    const rig = createRig({
      inventory: inventory({
        waiting: [
          { cause: 'refused-name', paths: ['notes/PLAN.mdx'] },
          { cause: 'write-interrupted', paths: ['notes/short.md'] },
        ],
      }),
      exported: {
        ...EXPORTED,
        waiting: [
          { cause: 'file-changed', paths: ['notes/moved-away.md', 'notes/plan.md'] },
          { cause: 'hard-link', paths: ['notes/gone.md'] },
          { cause: 'not-utf8', paths: ['notes/bytes.md'] },
        ],
      },
      seedHeld: ['notes/plan.md'],
      seedHoldsNotCarried: ['notes/gone.md', 'notes/moved-away.md'],
      seedNotConnected: [{ cause: 'file-unavailable', paths: ['notes/busy.md'] }],
      seedStranded: [{ cause: 'outside-file', paths: ['notes/old-plan.md'] }],
    });
    expect(await rig.coordinator.start(rig.event, INPUT)).toMatchObject({ ok: true });
    expect(await rig.settle()).toMatchObject({
      stage: 'ready',
      problem: null,
      waiting: [
        { cause: 'file-changed', paths: ['notes/plan.md'] },
        { cause: 'file-unavailable', paths: ['notes/busy.md'] },
        { cause: 'not-utf8', paths: ['notes/bytes.md'] },
        { cause: 'outside-file', paths: ['notes/old-plan.md'] },
      ],
    });
    expect(rig.calls).toContain('host:seed');
    expect(rig.logs.filter((log) => log.message === 'cloud.convert.waiting-outcome')).toEqual([
      {
        level: 'info',
        message: 'cloud.convert.waiting-outcome',
        payload: {
          attemptId: expect.any(String),
          changedDocuments: 0,
          holds: 2,
          waiting: [
            { cause: 'file-changed', count: 1 },
            { cause: 'file-unavailable', count: 1 },
            { cause: 'not-utf8', count: 1 },
            { cause: 'outside-file', count: 1 },
          ],
        },
      },
    ]);
  });

  test('after the folder could not connect, Try again reports what the second seed carried: a hold whose file came back is listed again and one whose file went away is not', async () => {
    const rig = createRig({
      exported: {
        ...EXPORTED,
        waiting: [{ cause: 'file-changed', paths: ['notes/back.md', 'notes/gone.md'] }],
      },
      seedOutcomes: [
        {
          held: ['notes/gone.md'],
          holdsNotCarried: ['notes/back.md'],
          notConnected: [],
          stranded: [],
        },
        {
          held: ['notes/back.md'],
          holdsNotCarried: ['notes/gone.md'],
          notConnected: [],
          stranded: [],
        },
      ],
    });
    const bindPrepared = rig.deps.bindPrepared;
    Object.assign(rig.deps, {
      bindPrepared: async () => ({ ok: false as const, reason: 'error' as const, message: 'no' }),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'unexpected',
      canResume: true,
      waiting: [{ cause: 'file-changed', paths: ['notes/gone.md'] }],
    });

    Object.assign(rig.deps, { bindPrepared });
    await rig.coordinator.resume(rig.event, rig.attemptId);
    expect(await rig.settle()).toMatchObject({
      stage: 'ready',
      problem: null,
      waiting: [{ cause: 'file-changed', paths: ['notes/back.md'] }],
    });
    expect(rig.calls.filter((call) => call === 'host:seed')).toHaveLength(2);
  });

  test('a move with nothing waiting reaches ready with an empty list and logs no waiting outcome', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null, waiting: [] });
    expect(rig.logs.map((log) => log.message)).not.toContain('cloud.convert.waiting-outcome');
  });

  test('the review and the export use the largest file the Cloud release document says the destination takes', async () => {
    const rig = createRig({
      cloudRelease: async () =>
        json({
          importFormatVersions: IMPORT_VERSIONS,
          uploadLimits: {
            maxSize: 6 * 1024 * 1024 * 1024,
            singlePartMaxSize: 20 * 1024 * 1024,
            basePartSize: 8 * 1024 * 1024,
            maxConcurrentParts: 2,
          },
        }),
    });

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      maxFileBytes: 6 * 1024 * 1024 * 1024,
    });
    await rig.coordinator.start(rig.event, { ...INPUT, maxFileBytes: 6 * 1024 * 1024 * 1024 });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });

    expect(
      rig.hostRequests.flatMap((request) =>
        request.kind === 'inventory' || request.kind === 'export'
          ? [[request.kind, request.maxFileBytes]]
          : [],
      ),
    ).toEqual([
      ['inventory', 6 * 1024 * 1024 * 1024],
      ['inventory', 6 * 1024 * 1024 * 1024],
      ['export', 6 * 1024 * 1024 * 1024],
    ]);
  });

  test.each([
    {
      release: 'a release document from a Worker that advertises no upload limits',
      cloudRelease: async () => json({ migrationHashes: LOCAL_MIGRATION_HASHES }),
    },
    {
      release: 'a release document whose largest file size is not a whole number of bytes',
      cloudRelease: async () =>
        json({ migrationHashes: LOCAL_MIGRATION_HASHES, uploadLimits: { maxSize: '100 MiB' } }),
    },
    { release: 'a release document that cannot be read', cloudRelease: async () => json({}, 503) },
  ])(
    'with $release, the review and the export keep files over 20 MiB on this computer',
    async ({ cloudRelease }) => {
      const rig = createRig({ cloudRelease });

      expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });

      expect(
        rig.hostRequests.flatMap((request) =>
          request.kind === 'inventory' || request.kind === 'export' ? [request.maxFileBytes] : [],
        ),
      ).toEqual([20 * 1024 * 1024, 20 * 1024 * 1024, 20 * 1024 * 1024]);
    },
  );

  const limitedRelease = (maxSize: number) =>
    json({
      migrationHashes: LOCAL_MIGRATION_HASHES,
      uploadLimits: {
        maxSize,
        singlePartMaxSize: 20 * 1024 * 1024,
        basePartSize: 8 * 1024 * 1024,
        maxConcurrentParts: 2,
      },
    });

  test.each([
    {
      change: 'the start read fails after the review read 100 MiB',
      atReview: () => limitedRelease(100 * 1024 * 1024),
      atStart: () => json({}, 503),
      reviewed: 100 * 1024 * 1024,
    },
    {
      change: 'the start read finds 100 MiB after the review fell back to 20 MiB',
      atReview: () => json({}, 503),
      atStart: () => limitedRelease(100 * 1024 * 1024),
      reviewed: 20 * 1024 * 1024,
    },
  ])(
    'when $change, start refuses before anything moves so the review can be shown again',
    async ({ atReview, atStart, reviewed }) => {
      let reviewing = true;
      const rig = createRig({ cloudRelease: async () => (reviewing ? atReview() : atStart()) });

      expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
        ok: true,
        maxFileBytes: reviewed,
      });
      reviewing = false;
      expect(await rig.coordinator.start(rig.event, { ...INPUT, maxFileBytes: reviewed })).toEqual({
        ok: false,
        reason: 'blocked',
      });
      expect(rig.hostRequests.map((request) => request.kind)).not.toContain('export');
      expect(rig.calls).not.toContain('retire');
      expect(rig.cloud.createKeys).toEqual([]);
    },
  );

  test.each([
    {
      history: 'Cloud ahead',
      migrationHashes: [...LOCAL_MIGRATION_HASHES, 'backfill'],
      importFormatVersions: { min: IMPORT_FORMAT_VERSION - 1, max: IMPORT_FORMAT_VERSION },
    },
    {
      history: 'Desktop ahead',
      migrationHashes: LOCAL_MIGRATION_HASHES.slice(0, -1),
      importFormatVersions: { min: IMPORT_FORMAT_VERSION, max: IMPORT_FORMAT_VERSION + 1 },
    },
  ])(
    'a compatible import range admits preview and start with $history',
    async ({ migrationHashes, importFormatVersions }) => {
      const rig = createRig({
        cloudRelease: async () => json({ migrationHashes, importFormatVersions }),
      });

      expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
        ok: true,
        blockers: [],
      });
      expect(await rig.coordinator.start(rig.event, INPUT)).toMatchObject({ ok: true });
      expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    },
  );

  test.each([
    {
      reason: 'a legacy Cloud is ahead of Desktop',
      release: { migrationHashes: [...LOCAL_MIGRATION_HASHES, 'cloud-ahead-migration'] },
    },
    {
      reason: 'Cloud only reads older exports despite matching migrations',
      release: {
        migrationHashes: LOCAL_MIGRATION_HASHES,
        importFormatVersions: { min: 1, max: IMPORT_FORMAT_VERSION - 1 },
      },
    },
    {
      reason: 'Cloud requires newer exports and publishes no migrations',
      release: {
        importFormatVersions: { min: IMPORT_FORMAT_VERSION + 1, max: IMPORT_FORMAT_VERSION + 1 },
      },
    },
    {
      reason: 'Cloud publishes an invalid range',
      release: { migrationHashes: LOCAL_MIGRATION_HASHES, importFormatVersions: null },
    },
  ])('preview and start block before side effects when $reason', async ({ release }) => {
    const rig = createRig({ cloudRelease: async () => json(release) });

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      blockers: [{ reason: 'schema-mismatch', items: [] }],
    });
    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({
      ok: false,
      reason: 'blocked',
    });
    expect(rig.calls).not.toContain('host:export');
    expect(rig.calls).not.toContain('retire');
    expect(rig.cloud.createKeys).toEqual([]);
  });

  test('start rechecks format support when Cloud deploys after preview', async () => {
    let version: number = IMPORT_FORMAT_VERSION;
    const rig = createRig({
      cloudRelease: async () => json({ importFormatVersions: { min: version, max: version } }),
    });

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      blockers: [],
    });
    version += 1;
    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({
      ok: false,
      reason: 'blocked',
    });
    expect(rig.calls).not.toContain('host:export');
    expect(rig.calls).not.toContain('retire');
    expect(rig.cloud.createKeys).toEqual([]);
  });

  function formatRefusal() {
    return importRefusal(
      422,
      'IMPORT_VERSION_INCOMPATIBLE',
      'Update OpenKnowledge and try again.',
      {
        incompatibility: 'format_version',
      },
    );
  }

  test('a deploy that refuses registration after start prevents uploads and conversion', async () => {
    const rig = createRig({ registerRefusal: formatRefusal });
    expect(await rig.coordinator.start(rig.event, INPUT)).toMatchObject({ ok: true });
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'schema-mismatch' });
    expect(rig.cloud.batches).toEqual([]);
    expect(rig.calls).not.toContain('host:mark:converted');
  });

  test('losing format support during upload cancels the import without sealing it', async () => {
    const rig = createRig({ assetGate: async () => formatRefusal() });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'schema-mismatch' });
    expect(rig.cloud.batches).toEqual([1, 2, 3]);
    const importCalls = rig.cloud.log.filter((entry) => entry.includes(IMPORTS_PATH));
    const registered = importCalls[0]?.replace(/^PUT /, '');
    expect(registered).toMatch(new RegExp(`^${IMPORTS_PATH}[^/]+$`));
    expect(importCalls.filter((entry) => entry.startsWith('DELETE '))).toEqual([
      `DELETE ${registered}`,
    ]);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
    expect(rig.calls).not.toContain('host:mark:converted');
  });

  test('equal migration fingerprints preserve admission on a legacy Cloud', async () => {
    const rig = createRig({
      cloudRelease: async () => json({ migrationHashes: LOCAL_MIGRATION_HASHES }),
    });

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      blockers: [],
    });
  });

  test.each([
    { outcome: 'a non-OK status', reason: 503, release: async () => json({}, 503) },
    {
      outcome: 'a release document without migration hashes',
      reason: 'no-fingerprint',
      release: async () => json({ buildSha: 'older-cloud', minAppVersion: '1.0.0', appMajor: 1 }),
    },
    {
      outcome: 'a body that is not JSON',
      reason: 'invalid-body',
      release: async () =>
        new Response('<html>Bad gateway</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    },
    {
      outcome: 'a rejected fetch',
      reason: 'network',
      release: async (): Promise<Response> => {
        throw new TypeError('fetch failed');
      },
    },
  ])(
    'an unreadable Cloud release ($outcome) leaves conversion admitted and logs its reason',
    async ({ reason, release }) => {
      const rig = createRig({ cloudRelease: release });

      expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
        ok: true,
        blockers: [],
      });
      expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({
        ok: true,
        attemptId: '33333333-3333-4333-8333-333333333331',
      });
      expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
      expect(rig.logs).toContainEqual({
        level: 'warn',
        message: 'cloud.convert.release-fingerprint-unread',
        payload: expect.objectContaining({ reason }),
      });
    },
  );

  test('insufficient scratch space leaves local editing running and creates no cloud brain', async () => {
    const rig = createRig();
    vi.spyOn(rig.deps, 'availableScratchBytes').mockResolvedValue(CLOUD_REQUEST_MAX_BYTES + 2047);
    await rig.coordinator.start(rig.event, {
      ...INPUT,
      include: { ...INPUT.include, history: false },
    });
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'disk-full' });
    expect(rig.calls).not.toContain('retire');
    expect(rig.cloud.log.some((line) => line.startsWith('POST '))).toBe(false);
  });

  test.each([true, false])(
    'reserves retained updates only when history is selected (%s)',
    async (history) => {
      const rig = createRig();
      vi.spyOn(rig.deps, 'availableScratchBytes').mockResolvedValue(CLOUD_REQUEST_MAX_BYTES + 2048);
      await rig.coordinator.start(rig.event, { ...INPUT, include: { ...INPUT.include, history } });
      expect(await rig.settle()).toMatchObject(
        history ? { stage: 'failed', problem: 'disk-full' } : { stage: 'ready' },
      );
    },
  );

  test('an export still preparing files reports no upload and recovers from a full disk', async () => {
    const rig = createRig();
    const staging = Promise.withResolvers<string>();
    const reached = Promise.withResolvers<void>();
    vi.spyOn(rig.deps, 'makeTempDir').mockImplementation(() => {
      reached.resolve();
      return staging.promise;
    });
    await rig.coordinator.start(rig.event, INPUT);
    await reached.promise;
    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'exporting', progress: null });
    staging.reject(Object.assign(new Error('No space left'), { code: 'ENOSPC' }));
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'disk-full' });
    expect(rig.calls).toContain('host:clear');
    expect(rig.cloud.batches).toEqual([]);
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  test('frees staged files before writing the journal to restore editing on a full disk', async () => {
    const full = Object.assign(new Error('No space left'), { code: 'ENOSPC' });
    const rig = createRig({
      readText: () => {
        throw full;
      },
      writeJournal: () => {
        if (rig.calls.includes('host:export') && !rig.removedDirs.includes('/tmp/out')) throw full;
      },
    });
    const remove = rig.deps.removeDir;
    vi.spyOn(rig.deps, 'removeDir').mockImplementation(async (path) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await remove(path);
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'disk-full' });
    expect(rig.removedDirs).toEqual(['/tmp/out']);
    expect(rig.calls).toContain('host:clear');
    expect(rig.cloud.batches).toEqual([]);
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  test.each(['frees', 'cannot free'])(
    'a sealed move that %s its uploaded batches still connects the folder',
    async (outcome) => {
      const rig = createRig();
      if (outcome === 'cannot free')
        vi.spyOn(rig.deps, 'removeFile').mockRejectedValue(new Error('EPERM'));
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'ready' });

      const removed = EXPORTED.batchFiles.map((file) => `remove:${file}`);
      const steps = rig.calls.filter((call) => removed.includes(call) || call === 'host:seed');
      expect(steps).toEqual(outcome === 'frees' ? [...removed, 'host:seed'] : ['host:seed']);
      expect(rig.cloud.batches).toHaveLength(EXPORTED.batchFiles.length);
    },
  );

  test('an immediate receipt failure stops uploads before sending a batch', async () => {
    const rig = createRig({
      receiptFailure: Object.assign(new Error('No space left'), { code: 'SQLITE_FULL' }),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'disk-full' });
    expect(rig.cloud.batches).toEqual([]);
    expect(rig.calls).toContain('host:clear');
  });

  test('a receipt failure while reading an attachment prevents that upload', async () => {
    const assetGate = vi.fn(async () => undefined);
    const rig = createRig({
      assetGate,
      receiptFailure: Object.assign(new Error('No space left'), { code: 'SQLITE_FULL' }),
      exported: { ...EXPORTED, batchFiles: [] },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'disk-full' });
    expect(assetGate).not.toHaveBeenCalled();
    expect(rig.calls).toContain('host:clear');
  });

  test('an unclean local shutdown fails safely without uploading', async () => {
    const rig = createRig({
      retire: { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    expect(rig.calls).not.toContain('host:export');
    expect(rig.cloud.deleted).toBe(false);
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  test('the brain is created with the access chosen in the dialog', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, { ...INPUT, audience: 'team' });
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createAudiences).toEqual(['team']);
  });

  test('a start with an access value the cloud does not know is refused before anything moves', async () => {
    const rig = createRig();
    const refused = await rig.coordinator.start(rig.event, {
      ...INPUT,
      audience: 'everyone' as CloudConvertStartInput['audience'],
    });
    expect(refused).toEqual({ ok: false, reason: 'invalid' });
    expect(rig.cloud.createKeys).toEqual([]);
  });

  test('the URL preview asks the cloud for a free address in the chosen workspace', async () => {
    const rig = createRig();
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: ' Team notes ' }),
    ).toEqual({ ok: true, alias: 'team-notes-2' });
    expect(rig.cloud.aliasPreviews).toEqual(['Team notes']);
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: '   ' }),
    ).toEqual({ ok: false, reason: 'failed' });
  });

  test.each([
    [
      'an ended sign-in asks to sign in again',
      401,
      { code: 'UNAUTHORIZED', message: 'Sign in again' },
      { ok: false, reason: 'sign-in-required' },
    ],
    [
      'a deleted account asks to sign in again so the preview can say so',
      403,
      {
        code: 'FORBIDDEN',
        message: 'deleted',
        data: { reason: 'account_deactivated' },
      },
      { ok: false, reason: 'sign-in-required' },
    ],
    [
      'a workspace that refuses new brains says so',
      403,
      { code: 'FORBIDDEN', message: 'Forbidden' },
      { ok: false, reason: 'forbidden' },
    ],
    [
      'a workspace that no longer lists you says it is no longer available',
      404,
      {
        code: 'NOT_FOUND',
        message: 'Workspace not found',
        data: { resource: 'workspace' },
      },
      { ok: false, reason: 'unavailable' },
    ],
    [
      'an outage is a failure and is logged',
      503,
      { code: 'SERVICE_UNAVAILABLE', message: 'down', data: { requestId: 'r' } },
      { ok: false, reason: 'failed' },
    ],
  ])('a refused URL preview: %s', async (_case, status, body, expected) => {
    const rig = createRig({ aliasPreviewRefusal: { status, body } });
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: 'Team notes' }),
    ).toEqual(expected);
    expect(rig.logs.some((log) => log.message === 'cloud.convert.alias-preview-failed')).toBe(
      expected.reason === 'failed',
    );
  });

  test('a URL preview whose sign-in could not refresh is a failure to try again, not a request to sign in', async () => {
    const rig = createRig({ signedIn: new CloudAuthError('sign-in-failed', 'refresh failed') });
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: 'Team notes' }),
    ).toEqual({ ok: false, reason: 'failed' });
    expect(rig.cloud.aliasPreviews).toEqual([]);
  });

  test.each([
    ['same name', {}],
    ['different case and spacing', { name: 'TEAM  NOTES' }],
    ['different name', { name: 'Edited' }],
    ['different audience', { audience: 'team' }],
    ['different alias', { alias: 'other' }],
    ['different description', { description: 'New description' }],
  ] as const)(
    'after a failed move a retry with a %s gets a fresh Cloud request and never renames or deletes the old destination',
    async (_, changes) => {
      let description = '';
      const rig = createRig({
        get inventory() {
          return inventory({ projectDescription: description });
        },
        retire: [
          { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
          { kind: 'retired', clean: true, phaseErrors: [] },
        ],
      });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
      description = 'description' in changes ? changes.description : '';
      const name = 'name' in changes ? changes.name : INPUT.name;
      const preview = await rig.coordinator.aliasPreview(rig.event, {
        workspaceId: INPUT.workspaceId,
        name,
      });
      expect(rig.cloud.aliasPreviews).toEqual([name]);
      if (!preview.ok) throw new Error('The Cloud did not offer an address');
      const alias = 'alias' in changes ? changes.alias : preview.alias;
      const audience = 'audience' in changes ? changes.audience : INPUT.audience;
      await rig.coordinator.start(rig.event, { ...INPUT, name, alias, audience });
      expect(await rig.settle()).toMatchObject({ stage: 'ready' });
      expect(new Set(rig.cloud.createKeys).size).toBe(2);
      expect(rig.cloud.createBodies[1]).toMatchObject({
        name,
        alias,
        audience,
        ...(description && { description }),
      });
      expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
      expect(rig.cloud.log).not.toContain(`PATCH /v1/brains/${BRAIN_ID}`);
    },
  );

  test('a retry of a stopped upload uses a new upload ID and creation key', async () => {
    let stop = true;
    const rig = createRig({
      batchDelay: async () => {
        if (stop) await rig.coordinator.stop(rig.event, rig.attemptId);
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    const stopped = await rig.settle();
    expect(stopped.stage).toBe('stopped');
    stop = false;
    await rig.coordinator.start(rig.event, { ...INPUT, alias: 'team-notes-2' });
    const retry = await rig.settle();
    expect(retry.stage).toBe('ready');
    expect(rig.cloud.createKeys).toEqual([stopped.attemptId, retry.attemptId]);
    expect(rig.cloud.log).toContain(`DELETE ${IMPORTS_PATH}${stopped.attemptId}`);
    expect(rig.cloud.log).toContain(`PUT ${IMPORTS_PATH}${retry.attemptId}`);
    expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
    expect(rig.cloud.log).not.toContain(`PATCH /v1/brains/${BRAIN_ID}`);
  });

  test.each([403, 409, 503])(
    'a retry refused with HTTP %i does not mutate a previously created brain',
    async (status) => {
      const rig = createRig({
        retire: { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
      });
      await rig.coordinator.start(rig.event, INPUT);
      await rig.settle();
      const fetch = rig.deps.fetch;
      const target = '/v1/workspaces/ws-1/brains';
      const retryRequests: string[] = [];
      Object.assign(rig.deps, {
        fetch: async (url: string, init: RequestInit) => {
          const path = new URL(url).pathname;
          retryRequests.push(`${init.method} ${path}`);
          if (path === target)
            return json(
              {
                code:
                  status === 409
                    ? 'CONFLICT'
                    : status === 403
                      ? 'FORBIDDEN'
                      : 'SERVICE_UNAVAILABLE',
                message: 'refused',
              },
              status,
            );
          return fetch(url, init);
        },
      });
      await rig.coordinator.start(rig.event, { ...INPUT, name: 'New name' });
      expect(await rig.settle()).toMatchObject({ stage: 'failed' });
      expect(retryRequests).toContain(`POST ${target}`);
      expect(retryRequests).not.toContain(`PATCH /v1/brains/${BRAIN_ID}`);
      expect(retryRequests).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
      expect(rig.calls.filter((call) => call === 'retire')).toHaveLength(1);
      await rig.coordinator.dismiss(rig.event, rig.attemptId);
      expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    },
  );

  test('a local brain stopped by an earlier attempt reopens even when the retry fails before stopping it', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
      accountStatusSequence: [200, 503, 503, 503, 503, 503],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });
    expect(rig.calls.filter((call) => call === 'retire')).toHaveLength(1);
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  test('after its cloud brain is deleted, a kept moved folder has its move markers cleared and is forgotten', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    rig.calls.length = 0;
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({ ok: true, folder: '/work/notes' });
    expect(rig.calls).toEqual(['host:clear']);
    expect(rig.hostRequests.at(-1)).toMatchObject({
      kind: 'clear',
      project: BRAIN,
      cloudProjectId: BRAIN_ID,
      localBrainId: localBrain(1).brainId,
      attemptId: rig.cloud.createKeys[0],
    });
    expect(convertedMove(rig)).toBeUndefined();
  });

  test('a moved folder that is not on this computer keeps its release recorded until a recovery finds it back and clears it', async () => {
    const rig = createRig({ missing: ['/work/notes'] });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    rig.calls.length = 0;
    expect(await rig.coordinator.release(BRAIN_URL)).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
    expect(rig.calls).toEqual([]);
    expect(convertedMove(rig)).toBeUndefined();
    const [released] = rig.deps.journal.list();
    if (released === undefined) throw new Error('the release was not recorded');

    const stillMissing = createRig({ missing: ['/work/notes'] });
    stillMissing.deps.journal.upsert(released);
    await stillMissing.coordinator.recover();
    expect(stillMissing.calls).toEqual([]);
    expect(stillMissing.deps.journal.list()).toEqual([released]);

    const restored = createRig({ markedBy: released.attemptId });
    restored.deps.journal.upsert(released);
    await restored.coordinator.recover();
    expect(restored.calls).toEqual(['host:clear']);
    expect(restored.hostRequests.at(-1)).toEqual({
      kind: 'clear',
      project: BRAIN,
      cloudProjectId: BRAIN_ID,
      localBrainId: localBrain(1).brainId,
      attemptId: released.attemptId,
    });
    expect(restored.deps.journal.list()).toEqual([]);
    expect(restored.showRecoveredBrain).not.toHaveBeenCalled();
  });

  test('a recorded release never clears a different moved folder that now sits at the same path', async () => {
    const rig = createRig({ missing: ['/work/notes'] });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    await rig.coordinator.release(BRAIN_URL);
    const [released] = rig.deps.journal.list();
    if (released === undefined) throw new Error('the release was not recorded');

    const replaced = createRig({ markedBy: 'a-later-move' });
    replaced.deps.journal.upsert(released);
    await replaced.coordinator.recover();

    expect(replaced.hostRequests).toMatchObject([
      { kind: 'clear', attemptId: released.attemptId, localBrainId: localBrain(1).brainId },
    ]);
    expect(replaced.deps.journal.list()).toEqual([released]);
  });

  test('recovery of an already released hold retires its record after the service verifies the same brain', async () => {
    const rig = createRig({ missing: ['/work/notes'] });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    await rig.coordinator.release(BRAIN_URL);
    const [released] = rig.deps.journal.list();
    if (released === undefined) throw new Error('the release was not recorded');

    const unmarked = createRig();
    unmarked.deps.journal.upsert(released);
    await unmarked.coordinator.recover();

    expect(unmarked.calls).toEqual(['host:clear']);
    expect(unmarked.deps.journal.list()).toEqual([]);
  });

  test('a brain this computer never moved has nothing to release', async () => {
    const rig = createRig();
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({ ok: true, folder: null });
    expect(rig.calls).toEqual([]);
  });

  test('a brain moved without a folder keeps its local data when its cloud brain is deleted', async () => {
    const rig = createRig();
    rig.deps.journal.upsert({
      attemptId: 'app-only',
      state: 'converted',
      projectPath: '/apps/ok/projects/notes',
      project: {
        kind: 'app-only',
        projectDir: '/apps/ok/projects/notes',
        contentDir: null,
        name: 'notes',
      },
      projectUrl: BRAIN_URL,
      cloudProjectId: BRAIN_ID,
      projectName: 'notes',
      at: 1,
    });
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({ ok: true, folder: null });
    expect(rig.calls).toEqual([]);
    expect(convertedMove(rig)?.attemptId).toBe('app-only');
  });

  test('a release that cannot clear the markers says so, and the next recovery clears them', async () => {
    const clearFails = new Error('locator is read-only');
    const rig = createRig({ clearFails });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(convertedMove(rig)).toBeUndefined();

    const [released] = rig.deps.journal.list();
    if (released === undefined) throw new Error('the release was not recorded');
    const later = createRig({ markedBy: released.attemptId });
    later.deps.journal.upsert(released);
    await later.coordinator.recover();
    expect(later.calls).toEqual(['host:clear']);
    expect(later.deps.journal.list()).toEqual([]);
  });

  test('a recorded release leaves the journal readable by builds that know only the states they shipped with', async () => {
    const shippedStates = ['converting', 'sealed', 'converted'];
    const rig = createRig({ clearFails: new Error('locator is read-only') });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    await rig.coordinator.release(BRAIN_URL);

    const written = JSON.parse(rig.journalText ?? 'null') as {
      readonly entries: readonly { readonly state: string }[];
    };
    expect(written.entries).toHaveLength(1);
    for (const entry of written.entries) expect(shippedStates).toContain(entry.state);
  });

  const INTERRUPTED = {
    attemptId: 'interrupted',
    state: 'converting',
    projectPath: '/work/notes',
    project: BRAIN,
    projectUrl: BRAIN_URL,
    cloudProjectId: BRAIN_ID,
    projectName: 'notes',
    at: 1,
  } as const satisfies ConversionJournalEntry;

  const UPLOADING = {
    ...INTERRUPTED,
    move: { owner: { localBrainId: localBrain(1).brainId }, local: 'held', upload: 'uploading' },
  } as const;
  const SEALING = {
    ...UPLOADING,
    move: { ...UPLOADING.move, upload: { expectedDigest: RECEIPT.digest } },
  } as const;
  const SEALED = { ...SEALING, state: 'sealed' } as const;

  test('deletion records a release for a damaged move but waits for its owner before clearing', async () => {
    const broken = { ...SEALED.move, local: 'elsewhere' };
    const rig = createRig({
      markedBy: SEALED.attemptId,
      journalText: JSON.stringify({
        version: 1,
        entries: [{ ...INTERRUPTED, state: 'converted' }],
        moves: { [SEALED.attemptId]: broken },
      }),
    });
    rig.deps.journal.upsert(sealedIn('/work/other', 'other'));
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({
      ok: false,
      reason: 'journal-unreadable',
    });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'journal-unreadable',
    });
    expect(rig.calls).not.toContain('host:clear');
    expect(await rig.coordinator.release(OTHER_OFFERED.projectUrl)).toMatchObject({ ok: true });
    expect(rig.hostRequests.filter(({ kind }) => kind === 'clear')).toMatchObject([
      { attemptId: 'other', localBrainId: localBrain(2).brainId },
    ]);
    const stored = JSON.parse(rig.journalText ?? 'null');
    expect(stored.moves[SEALED.attemptId]).toEqual(broken);
    stored.moves[SEALED.attemptId] = SEALED.move;
    const repaired = createRig({ markedBy: SEALED.attemptId, journalText: JSON.stringify(stored) });
    await repaired.coordinator.recover();
    expect(repaired.calls).toEqual(['host:clear']);
    expect(repaired.deps.journal.list()).toEqual([]);
    expect(repaired.showRecoveredBrain).not.toHaveBeenCalled();
  });

  test('a legacy journal entry adopts only an exact marker and cancels that import', async () => {
    const rig = createRig({ markedBy: 'interrupted' });
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(rig.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(rig.hostRequests.at(-1)).toMatchObject({
      localBrainId: localBrain(1).brainId,
      attemptId: 'interrupted',
      cloudProjectId: BRAIN_ID,
    });
    expect(rig.cloud.log).toContain(`DELETE ${IMPORTS_PATH}interrupted`);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a legacy sealed conflict keeps the hold without a receipt and blocks a fresh move from its original source', async () => {
    const rig = createRig({ markedBy: 'interrupted', importSealed: true });
    rig.deps.journal.upsert(INTERRUPTED);
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
    expect(rig.deps.journal.list()).toMatchObject([
      {
        move: { owner: { localBrainId: localBrain(1).brainId }, local: 'held', upload: 'unknown' },
      },
    ]);
    expect(rig.calls).not.toContain('host:clear');
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
  });

  test.each(['new-owner', undefined])(
    'a legacy record with marker %s never adopts a folder by path alone',
    async (markedBy) => {
      const rig = createRig({ markedBy });
      rig.deps.journal.upsert(INTERRUPTED);
      await rig.coordinator.recover();
      expect(rig.calls).toEqual(['host:read-conversion']);
      expect(rig.cloud.log).toEqual([]);
      expect(rig.deps.journal.list()).toEqual([INTERRUPTED]);
    },
  );

  test('recovery restores a pre-seal folder while signed out and cancels its import at a later recovery', async () => {
    const signedOut = createRig({ markedBy: 'interrupted', signedIn: false });
    signedOut.deps.journal.upsert(UPLOADING);
    await signedOut.coordinator.recover();
    expect(signedOut.calls).toEqual(['host:clear']);
    expect(signedOut.cloud.log).toEqual([]);
    expect(signedOut.deps.journal.list()).toMatchObject([{ move: { local: 'released' } }]);

    const later = createRig({ journalText: signedOut.journalText });
    await later.coordinator.recover();
    expect(later.calls).toEqual([]);
    expect(later.cloud.log).toContain(`DELETE ${IMPORTS_PATH}interrupted`);
    expect(later.cloud.deleted).toBe(false);
    expect(later.deps.journal.list()).toEqual([]);
  });

  test('a missing folder returns after import cancellation and retries only the local release', async () => {
    const away = createRig({ markedBy: 'interrupted', missing: [BRAIN.projectDir] });
    away.deps.journal.upsert(UPLOADING);
    await away.coordinator.recover();
    expect(away.calls).toEqual([]);
    expect(away.cloud.log).toContain(`DELETE ${IMPORTS_PATH}interrupted`);
    expect(away.deps.journal.list()).toMatchObject([
      { state: 'clearing', move: { local: 'releasing' } },
    ]);

    const back = createRig({
      markedBy: 'interrupted',
      brainGone: true,
      journalText: away.journalText,
    });
    await back.coordinator.recover();
    expect(back.calls).toEqual(['host:clear']);
    expect(back.cloud.log).toEqual([]);
    expect(back.deps.journal.list()).toEqual([]);
    expect(back.showRecoveredBrain).not.toHaveBeenCalled();
  });

  test('recovery requires the recorded import and expected receipt before offering a lost seal', async () => {
    const rig = createRig({ markedBy: 'interrupted', importSealed: true });
    rig.deps.journal.upsert(SEALING);
    await rig.coordinator.recover();
    expect(rig.calls).toEqual(['host:mark:converted']);
    expect(rig.cloud.log).toContain(`POST ${IMPORTS_PATH}interrupted/seal`);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
      projectUrl: BRAIN_URL,
      projectName: INPUT.name,
    });
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test.each(['converting', 'converted'] as const)(
    'after a sealed move with a %s marker, relaunch preserves the move and offers the same cloud brain once',
    async (markerState) => {
      const rig = createRig({ markedBy: SEALED.attemptId, markerState });
      rig.deps.journal.upsert(SEALED);
      await rig.coordinator.recover();
      await rig.coordinator.recover();
      expect(rig.calls).toEqual(['host:mark:converted']);
      expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
      expect(rig.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
      expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
        projectUrl: BRAIN_URL,
        projectName: INPUT.name,
      });
      expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
    },
  );

  test('a signed-out relaunch marks the folder and keeps the sealed destination for a later launch', async () => {
    const signedOut = createRig({ markedBy: SEALED.attemptId, signedIn: false });
    signedOut.deps.journal.upsert(SEALED);
    await signedOut.coordinator.recover();
    expect(signedOut.calls).toEqual(['host:mark:converted']);
    expect(signedOut.showRecoveredBrain).not.toHaveBeenCalled();
    expect(signedOut.deps.journal.list()).toMatchObject([{ state: 'sealed' }]);

    const later = createRig({ journalText: signedOut.journalText });
    await later.coordinator.recover();
    expect(later.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
      projectUrl: BRAIN_URL,
      projectName: INPUT.name,
    });
    expect(later.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test('signing in after a signed-out relaunch offers the sealed brain before the same folder is moved again', async () => {
    const access: { markedBy: string; signedIn: boolean } = {
      markedBy: SEALED.attemptId,
      signedIn: false,
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(SEALED);
    await rig.coordinator.recover();
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();

    access.signedIn = true;
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'already-converted',
    });
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
      projectUrl: BRAIN_URL,
      projectName: INPUT.name,
    });
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);

    await rig.coordinator.preview(rig.event, false);
    expect(rig.showRecoveredBrain).toHaveBeenCalledOnce();
  });

  test('a sealed brain the account cannot find stays recorded and blocks a new move of the folder', async () => {
    const access: { markedBy: string; signedIn: boolean; brainGone: boolean } = {
      markedBy: SEALED.attemptId,
      signedIn: false,
      brainGone: true,
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(SEALED);
    await rig.coordinator.recover();
    access.signedIn = true;
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'already-converted',
    });
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'sealed' }]);
  });

  function tracked<T>(promise: Promise<T>) {
    let settled = false;
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    return { promise, settled: () => settled };
  }

  async function expectStillWaiting(previewing: { settled: () => boolean }) {
    await expect(
      vi.waitFor(() => expect(previewing.settled()).toBe(true), { timeout: 250, interval: 10 }),
    ).rejects.toThrow();
  }

  const OFFERED = { projectUrl: BRAIN_URL, projectName: INPUT.name };

  test('signing in after a signed-out relaunch offers a brain Cloud sealed before Desktop recorded it, and the preview waits for the answer', async () => {
    const access: { markedBy: string; importSealed: boolean; signedIn: boolean } = {
      markedBy: INTERRUPTED.attemptId,
      importSealed: true,
      signedIn: false,
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(SEALING);
    await rig.coordinator.recover();
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.deps.journal.list()).toEqual([SEALING]);

    access.signedIn = true;
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED));
    expect(previewing.settled()).toBe(false);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: false, reason: 'already-converted' });
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test('overlapping previews after sign-in cancel an interrupted import only once', async () => {
    const lookup = Promise.withResolvers<void>();
    const access = {
      markedBy: INTERRUPTED.attemptId,
      signedIn: false,
      abortDelay: () => lookup.promise,
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(SEALING);
    await rig.coordinator.recover();
    expect(rig.deps.journal.list()).toEqual([SEALING]);

    access.signedIn = true;
    const first = rig.coordinator.preview(rig.event, false);
    const cancel = `DELETE ${IMPORTS_PATH}interrupted`;
    await vi.waitFor(() => expect(rig.cloud.log).toContain(cancel));
    const second = rig.coordinator.preview(rig.event, false);
    lookup.resolve();
    expect(await Promise.all([first, second])).toMatchObject([{ ok: true }, { ok: true }]);
    expect(rig.cloud.log.filter((entry) => entry === cancel)).toHaveLength(1);
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a recovery notice that fails at launch is offered again when the folder is next moved', async () => {
    const rig = createRig({ markedBy: SEALED.attemptId });
    rig.deps.journal.upsert(SEALED);
    rig.showRecoveredBrain.mockRejectedValueOnce(new Error('window closed'));
    await rig.coordinator.recover();
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'sealed' }]);

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'already-converted',
    });
    expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2);
    expect(rig.showRecoveredBrain).toHaveBeenLastCalledWith(OFFERED);
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test('deletion during a launch lookup survives a crash and suppresses the late offer', async () => {
    const reached = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<void>();
    onTestFinished(() => lookup.resolve());
    const rig = createRig({
      markedBy: SEALED.attemptId,
      brainReadDelay: () => {
        reached.resolve();
        return lookup.promise;
      },
    });
    rig.deps.journal.upsert(SEALED);
    const recovering = rig.coordinator.recover();
    await reached.promise;
    const release = rig.coordinator.release(BRAIN_URL);
    const after = createRig({ markedBy: SEALED.attemptId, journalText: rig.journalText });
    await after.coordinator.recover();
    expect(after.calls).toEqual(['host:clear']);
    expect(after.deps.journal.list()).toEqual([]);
    lookup.resolve();
    await Promise.all([recovering, release]);
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.calls.filter((call) => call === 'host:clear')).toHaveLength(1);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a preview opened while the launch check is still looking up the sealed brain waits for its one notice', async () => {
    const lookup = Promise.withResolvers<void>();
    const rig = createRig({ markedBy: SEALED.attemptId, brainReadDelay: () => lookup.promise });
    rig.deps.journal.upsert(SEALED);
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.cloud.log).toContain(`GET /v1/brains/${BRAIN_ID}`));

    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    lookup.resolve();
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledOnce());
    await expectStillWaiting(previewing);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: false, reason: 'already-converted' });
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED);
    expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(1);
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test('a preview opened while the launch notice is waiting for an answer waits for it instead of moving on', async () => {
    const rig = createRig({ markedBy: SEALED.attemptId });
    rig.deps.journal.upsert(SEALED);
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledOnce());

    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    await expectStillWaiting(previewing);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: false, reason: 'already-converted' });
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED);
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test('two overlapping previews after sign-in show the recovered brain once', async () => {
    const lookup = Promise.withResolvers<void>();
    let hold: Promise<void> | undefined;
    const access: { markedBy: string; signedIn: boolean; brainReadDelay: () => Promise<void> } = {
      markedBy: SEALED.attemptId,
      signedIn: false,
      brainReadDelay: async () => {
        const held = hold;
        hold = undefined;
        await held;
      },
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(SEALED);
    await rig.coordinator.recover();

    access.signedIn = true;
    hold = lookup.promise;
    const first = rig.coordinator.preview(rig.event, false);
    await vi.waitFor(() => expect(rig.cloud.log).toContain(`GET /v1/brains/${BRAIN_ID}`));
    const second = rig.coordinator.preview(rig.event, false);
    lookup.resolve();
    expect(await Promise.all([first, second])).toMatchObject([
      { ok: false, reason: 'already-converted' },
      { ok: false, reason: 'already-converted' },
    ]);
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED);
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test('an unanswered recovery notice does not hold up the cloud check of a later interrupted move', async () => {
    const laterBrainId = '33333333-3333-4333-8333-333333333333';
    const rig = createRig({ markedBy: SEALED.attemptId });
    rig.deps.journal.upsert(SEALED);
    rig.deps.journal.upsert({
      ...SEALED,
      move: { ...SEALED.move, owner: { localBrainId: localBrain(2).brainId } },
      attemptId: 'later',
      projectPath: '/work/other',
      project: { ...BRAIN, projectDir: '/work/other', contentDir: '/work/other' },
      projectUrl: `${ORIGIN}/brains/${laterBrainId}`,
      cloudProjectId: laterBrainId,
    });
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledOnce());
    expect(rig.cloud.log).toContain(`GET /v1/brains/${laterBrainId}`);
    notice.resolve();
    await recovering;
    expect(rig.deps.journal.list().map((entry) => entry.attemptId)).toEqual([
      'later',
      'interrupted',
    ]);
  });

  const OTHER_BRAIN_ID = '44444444-4444-4444-8444-444444444444';
  const OTHER_OFFERED = {
    projectUrl: `${ORIGIN}/brains/${OTHER_BRAIN_ID}`,
    projectName: 'Other notes',
  };

  function sealedIn(folder: string, attemptId: string) {
    return {
      ...SEALED,
      move: { ...SEALED.move, owner: { localBrainId: localBrain(2).brainId } },
      attemptId,
      projectPath: folder,
      project: { ...BRAIN, projectDir: folder, contentDir: folder },
      projectUrl: OTHER_OFFERED.projectUrl,
      cloudProjectId: OTHER_BRAIN_ID,
    };
  }

  test("a preview gets its own folder's offer while launch recovery is still restoring another folder", async () => {
    const restoring = Promise.withResolvers<void>();
    const rig = createRig({
      markedBy: SEALED.attemptId,
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
      markDelay: (project) =>
        project.projectDir === '/work/other' ? restoring.promise : undefined,
    });
    rig.deps.journal.upsert(sealedIn('/work/other', 'other'));
    rig.deps.journal.upsert(SEALED);
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockImplementation((brain) =>
      brain.projectUrl === BRAIN_URL ? notice.promise : Promise.resolve(),
    );
    const recovering = rig.coordinator.recover();

    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED));
    await expectStillWaiting(previewing);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: false, reason: 'already-converted' });
    expect(rig.showRecoveredBrain).toHaveBeenCalledOnce();

    restoring.resolve();
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2);
    expect(rig.showRecoveredBrain).toHaveBeenLastCalledWith(OTHER_OFFERED);
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }, { state: 'converted' }]);
  });

  test('a preview of a folder with no interrupted move does not wait for another folder that is still restoring', async () => {
    const restoring = Promise.withResolvers<void>();
    const rig = createRig({
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
      markDelay: (project) =>
        project.projectDir === '/work/other' ? restoring.promise : undefined,
    });
    rig.deps.journal.upsert(sealedIn('/work/other', 'other'));
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.calls).toEqual(['host:mark:converted']));

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();

    restoring.resolve();
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OTHER_OFFERED);
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test('a preview need not wait for a former occupant of the same path', async () => {
    const restoring = Promise.withResolvers<void>();
    const rig = createRig({
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
      markDelay: () => restoring.promise,
    });
    rig.deps.journal.upsert(sealedIn('/work/notes', 'other'));
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.calls).toEqual(['host:mark:converted']));
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
    restoring.resolve();
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OTHER_OFFERED);
  });

  test("a preview gets its folder's offer while the cloud check of a missing folder's move is still running", async () => {
    const lookup = Promise.withResolvers<void>();
    const rig = createRig({
      markedBy: 'notes',
      missing: ['/work/away'],
      abortDelay: () => lookup.promise,
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
    });
    rig.deps.journal.upsert({
      ...UPLOADING,
      move: { ...UPLOADING.move, owner: { localBrainId: localBrain(2).brainId } },
      attemptId: 'away',
      projectPath: '/work/away',
      project: { ...BRAIN, projectDir: '/work/away', contentDir: '/work/away' },
    });
    rig.deps.journal.upsert({ ...sealedIn('/work/notes', 'notes'), move: SEALED.move });
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.cloud.log).toContain(`DELETE ${IMPORTS_PATH}away`));

    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    await vi.waitFor(() =>
      expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OTHER_OFFERED),
    );
    expect(previewing.settled()).toBe(false);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: false, reason: 'already-converted' });
    lookup.resolve();
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OTHER_OFFERED);
    expect(rig.deps.journal.list().map((entry) => entry.attemptId)).toEqual(
      expect.arrayContaining(['away', 'notes']),
    );
  });

  test('two restored moves with sealed brains each offer their brain, one notice at a time', async () => {
    const rig = createRig({
      markedBy: SEALED.attemptId,
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
    });
    rig.deps.journal.upsert(SEALED);
    rig.deps.journal.upsert(sealedIn('/work/other', 'other'));
    const first = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(first.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledOnce());
    await vi.waitFor(() => {
      expect(rig.cloud.log).toContain(`GET /v1/brains/${BRAIN_ID}`);
      expect(rig.cloud.log).toContain(`GET /v1/brains/${OTHER_BRAIN_ID}`);
    });
    await expect(
      vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2), {
        timeout: 250,
        interval: 10,
      }),
    ).rejects.toThrow();

    first.resolve();
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2);
    expect(rig.showRecoveredBrain).toHaveBeenCalledWith(OFFERED);
    expect(rig.showRecoveredBrain).toHaveBeenCalledWith(OTHER_OFFERED);
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }, { state: 'converted' }]);
  });

  test('a preview retries the original hold after an unavailable launch recovery', async () => {
    let unavailable = true;
    const rig = createRig({
      get convertedMarkFails() {
        return unavailable ? FOLDER_HELD : undefined;
      },
    });
    rig.deps.journal.upsert(SEALED);
    await rig.coordinator.recover();
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    unavailable = false;
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'already-converted',
    });
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED);
  });

  test('recovery cancels only the unfinished import on its own server after a launcher switch', async () => {
    const rig = createRig({ markedBy: 'interrupted', launcherOrigin: 'https://other.example' });
    rig.deps.journal.upsert(UPLOADING);
    await rig.coordinator.recover();
    expect(rig.cloud.log).toContain(`DELETE ${IMPORTS_PATH}interrupted`);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a sealed destination on another server stays recoverable and prevents a second move', async () => {
    const rig = createRig({ markedBy: SEALED.attemptId });
    const earlier = { ...SEALED, projectUrl: `https://other.example/brains/${BRAIN_ID}` };
    rig.deps.journal.upsert(earlier);
    await rig.coordinator.recover();
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.cloud.log).toEqual([]);
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'already-converted',
    });
    expect(rig.deps.journal.list()).toEqual([earlier]);
  });

  test('a sealed move stays recorded until the recovery notice completes', async () => {
    const rig = createRig({ markedBy: SEALED.attemptId });
    rig.deps.journal.upsert(SEALED);
    rig.showRecoveredBrain.mockRejectedValueOnce(new Error('window closed'));
    await rig.coordinator.recover();
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'sealed' }]);
    await rig.coordinator.recover();
    expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2);
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test('recovery of a move recorded without what a resume needs cancels the open import and preserves the cloud brain', async () => {
    const uploading = Promise.withResolvers<void>();
    const quit = createRig({
      batchDelay: () => {
        uploading.resolve();
        return new Promise<void>(() => {});
      },
    });
    await quit.coordinator.start(quit.event, INPUT);
    await uploading.promise;
    expect(quit.cloud.log).toContainEqual(
      expect.stringMatching(new RegExp(`^PUT ${IMPORTS_PATH}[^/]+$`)),
    );
    const [recorded] = quit.deps.journal.list();
    if (recorded === undefined) throw new Error('the interrupted move was not recorded');
    const { resume: _resume, ...withoutResume } = recorded;

    const relaunched = createRig({ cloud: quit.cloud, markedBy: recorded.attemptId });
    relaunched.deps.journal.upsert(withoutResume);
    await relaunched.coordinator.recover();
    expect(relaunched.calls).toEqual(['host:clear']);
    expect(relaunched.cloud.deleted).toBe(false);
    expect(relaunched.deps.journal.list()).toEqual([]);
    expect(relaunched.logs).toContainEqual(
      expect.objectContaining({
        message: 'cloud.convert.resume-declined',
        payload: { attemptId: recorded.attemptId, reason: 'no-resume-record' },
      }),
    );
  });

  test('recovery keeps the cloud brain and its record when the open import cannot be cancelled', async () => {
    const rig = createRig({ markedBy: 'interrupted' });
    const fetch = rig.deps.fetch;
    const busy = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) =>
      init.method === 'DELETE' && new URL(url).pathname.startsWith(IMPORTS_PATH)
        ? Promise.resolve(
            importRefusal(503, 'SERVICE_UNAVAILABLE', 'Cloud is busy', {
              type: 'urn:openknowledge:error:api-unavailable',
            }),
          )
        : fetch(url, init),
    );
    onTestFinished(() => busy.mockRestore());
    rig.deps.journal.upsert(UPLOADING);
    await rig.coordinator.recover();
    expect(rig.calls).toEqual(['host:clear']);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toMatchObject([{ move: { local: 'released' } }]);
  });

  test('recovery retries a 503 STORAGE_ERROR with Retry-After when cancelling an open import', async () => {
    const rig = createRig({ markedBy: 'interrupted' });
    const fetch = rig.deps.fetch;
    let deletes = 0;
    const transient = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) => {
      if (init.method === 'DELETE' && new URL(url).pathname.startsWith(IMPORTS_PATH)) {
        deletes += 1;
        if (deletes === 1)
          return Promise.resolve(
            Response.json(
              { code: 'STORAGE_ERROR', message: 'Uploaded attachments could not be removed' },
              { status: 503, headers: { 'retry-after': '1' } },
            ),
          );
      }
      return fetch(url, init);
    });
    onTestFinished(() => transient.mockRestore());
    rig.deps.journal.upsert(UPLOADING);
    await rig.coordinator.recover();
    expect(deletes).toBe(2);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('register retries 409 IMPORT_CLEANUP_PENDING with Retry-After and completes the move', async () => {
    const rig = createRig();
    const fetch = rig.deps.fetch;
    let registers = 0;
    const cleanupPending = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (
        init.method === 'PUT' &&
        path.startsWith(IMPORTS_PATH) &&
        !path.includes('/batches/') &&
        !path.endsWith('/asset')
      ) {
        registers += 1;
        if (registers === 1)
          return Promise.resolve(
            Response.json(
              { code: 'IMPORT_CLEANUP_PENDING', message: 'Previous import cleanup is running.' },
              { status: 409, headers: { 'retry-after': '1' } },
            ),
          );
      }
      return fetch(url, init);
    });
    onTestFinished(() => cleanupPending.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(registers).toBe(2);
  });

  test('recovery restores the folder without waiting on the cloud', async () => {
    const cloudAnswers = Promise.withResolvers<void>();
    const rig = createRig({ markedBy: 'interrupted', abortDelay: () => cloudAnswers.promise });
    onTestFinished(() => cloudAnswers.resolve());
    rig.deps.journal.upsert(UPLOADING);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.calls).toEqual(['host:clear']));
    cloudAnswers.resolve();
    await recovering;
    expect(rig.cloud.deleted).toBe(false);
  });

  test('a move the app quits during while the local brain stops is recorded, and recovery preserves its cloud brain', async () => {
    const rig = createRig();
    const stopping = vi
      .spyOn(rig.deps, 'retire')
      .mockImplementation(() => new Promise<RetireOutcome>(() => {}));
    onTestFinished(() => stopping.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    await vi.waitFor(() => expect(stopping).toHaveBeenCalled());
    const [recorded] = rig.deps.journal.list();
    expect(recorded).toMatchObject({ state: 'converting', cloudProjectId: BRAIN_ID });
    if (recorded === undefined) throw new Error('the move was not recorded');

    const relaunched = createRig();
    relaunched.deps.journal.upsert(recorded);
    await relaunched.coordinator.recover();
    expect(relaunched.cloud.deleted).toBe(false);
    expect(relaunched.deps.journal.list()).toEqual([]);
  });

  test('a competing seal is never offered as this move, even for the same receipt digest', async () => {
    const rig = createRig({ markedBy: 'interrupted', importSealed: true });
    rig.deps.journal.upsert(SEALING);
    const fetch = rig.deps.fetch;
    const competing = vi
      .spyOn(rig.deps, 'fetch')
      .mockImplementation((url, init) =>
        new URL(url).pathname === `${IMPORTS_PATH}interrupted/seal`
          ? Promise.resolve(
              importRefusal(404, 'NOT_FOUND', 'No import with this ID', { resource: 'import' }),
            )
          : fetch(url, init),
      );
    onTestFinished(() => competing.mockRestore());
    await rig.coordinator.recover();
    expect(rig.calls).toEqual(['host:clear']);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a lost seal and unavailable receipt keep the hold across Close and restart until Cloud confirms this attempt', async () => {
    const rig = createRig();
    const fetch = rig.deps.fetch;
    const lost = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
      const response = await fetch(url, init);
      if (new URL(url).pathname.endsWith('/seal')) throw new TypeError('Receipt lost');
      return response;
    });
    onTestFinished(() => lost.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();
    expect(failed).toMatchObject({ stage: 'failed', problem: 'move-unconfirmed' });
    await expect(rig.coordinator.dismiss(rig.event, failed.attemptId)).rejects.toThrow();
    expect(await rig.coordinator.start(rig.event, INPUT)).toMatchObject({
      ok: false,
      reason: 'blocked',
    });
    expect(rig.calls).not.toContain('host:clear');
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.deps.journal.list()).toMatchObject([
      {
        attemptId: failed.attemptId,
        move: { local: 'held', upload: { expectedDigest: RECEIPT.digest } },
      },
    ]);
    const again = createRig({
      cloud: rig.cloud,
      markedBy: failed.attemptId,
      journalText: rig.journalText,
    });
    await again.coordinator.recover();
    expect(again.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED);
    expect(again.calls).toEqual(['host:mark:converted']);
    expect(again.cloud.createKeys).toHaveLength(1);
    expect(again.cloud.deleted).toBe(false);
    expect(convertedMove(again)).toMatchObject({
      attemptId: failed.attemptId,
    });
  });

  test.each([
    { failure: 'a held folder', action: 'retry' },
    { failure: 'a held folder', action: 'close' },
    { failure: 'an offline seal', action: 'retry' },
    { failure: 'an offline seal', action: 'close' },
  ])(
    'after $failure, a preview that released the brain lets the window $action',
    async (example) => {
      const rig = createRig(
        example.failure === 'a held folder'
          ? { sealMismatch: true, clearFails: [FOLDER_HELD, null] }
          : {},
      );
      const fetch = rig.deps.fetch;
      let offline = example.failure === 'an offline seal';
      const outage = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
        if (offline && (new URL(url).pathname.endsWith('/seal') || init.method === 'DELETE'))
          throw new TypeError('offline');
        return fetch(url, init);
      });
      onTestFinished(() => outage.mockRestore());
      await rig.coordinator.start(rig.event, INPUT);
      const failed = await rig.settle();
      expect(failed).toMatchObject({ stage: 'failed', problem: 'move-unconfirmed' });
      offline = false;
      expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
      expect(rig.deps.journal.list()).toEqual([]);
      if (example.action === 'close') {
        await rig.coordinator.dismiss(rig.event, failed.attemptId);
        expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
        expect(rig.coordinator.status(rig.event)).toBeNull();
        return;
      }
      expect(await rig.coordinator.start(rig.event, { ...INPUT, alias: 'other' })).toMatchObject({
        ok: true,
      });
      expect((await rig.settle()).attemptId).not.toBe(failed.attemptId);
    },
  );

  test('deleting a sealed cloud brain whose folder was never marked lets its window reopen the local brain', async () => {
    const rig = createRig({ convertedMarkFails: FOLDER_HELD });
    await rig.coordinator.start(rig.event, INPUT);
    const sealed = await rig.settle();
    expect(sealed.problem).toBe('local-mark-pending');
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({ ok: true, folder: '/work/notes' });
    expect(rig.coordinator.status(rig.event)).toMatchObject({
      stage: 'stopped',
      projectUrl: null,
      canResume: false,
    });
    await rig.coordinator.dismiss(rig.event, sealed.attemptId);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test('deletion retires a kept export immediately and Close still reopens its local window', async () => {
    const rig = createRig({ opens: [{ ok: false, reason: 'setting-up', message: 'No window' }] });
    await rig.coordinator.start(rig.event, INPUT);
    const kept = await rig.settle();
    expect(kept).toMatchObject({ canResume: true, projectUrl: BRAIN_URL });
    expect(rig.removedDirs).toEqual([]);
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({ ok: true, folder: '/work/notes' });
    expect(rig.removedDirs).toEqual(['/tmp/out']);
    expect(rig.coordinator.status(rig.event)).toMatchObject({
      stage: 'stopped',
      projectUrl: null,
      canResume: false,
    });
    await rig.coordinator.dismiss(rig.event, kept.attemptId);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
  });

  test('a deleted destination cannot be offered when the final local mark arrives with the drive offline', async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    onTestFinished(() => finish.resolve());
    const missing: string[] = [];
    const rig = createRig({
      missing,
      markDelay: () => {
        entered.resolve();
        return finish.promise;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    await entered.promise;
    missing.push('/work/notes');
    await rig.coordinator.release(BRAIN_URL);
    finish.resolve();
    await rig.exportRemoved;
    expect(rig.coordinator.status(rig.event)).toMatchObject({
      stage: 'needs-attention',
      problem: 'folder-release-pending',
      projectUrl: null,
      canResume: false,
    });
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'clearing' }]);
    missing.length = 0;
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.markedBy).toBeUndefined();
  });

  test('Close and deletion share the clear even while the export is being removed', async () => {
    const rig = createRig({ opens: [{ ok: false, reason: 'setting-up', message: 'No window' }] });
    await rig.coordinator.start(rig.event, INPUT);
    const kept = await rig.settle();
    const removing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    onTestFinished(() => finish.resolve());
    vi.spyOn(rig.deps, 'removeDir').mockImplementation(async () => {
      removing.resolve();
      await finish.promise;
    });
    const released = rig.coordinator.release(BRAIN_URL);
    await removing.promise;
    await rig.coordinator.dismiss(rig.event, kept.attemptId);
    finish.resolve();
    expect(await released).toEqual({ ok: true, folder: '/work/notes' });
    expect(rig.calls.filter((call) => call === 'host:clear')).toHaveLength(1);
    expect(rig.markedBy).toBeUndefined();
  });

  test('a clear acknowledged during deletion retires the hold without another clear', async () => {
    let deletion: Promise<unknown> | undefined;
    const rig = createRig({
      batchDelay: async () => {
        throw new Error('Lost batch');
      },
      get clearPending() {
        deletion ??= rig.coordinator.release(BRAIN_URL);
        return false;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.exportRemoved;
    expect(deletion).toBeDefined();
    await deletion;
    expect(rig.markedBy).toBeUndefined();
    expect(rig.calls.filter((call) => call === 'host:clear')).toHaveLength(1);
    expect(rig.deps.journal.list()).toEqual([]);
    await rig.coordinator.dismiss(rig.event, rig.attemptId);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  test.each(['entry', 'metadata', 'id'])(
    'deletion retires the live handoff even with a damaged %s',
    async (damage) => {
      const rig = createRig({ opens: [{ ok: false, reason: 'setting-up', message: 'No window' }] });
      await rig.coordinator.start(rig.event, INPUT);
      const { attemptId } = await rig.settle();
      const original = JSON.parse(rig.journalText ?? 'null');
      const stored = structuredClone(original);
      if (damage === 'entry') delete stored.entries[0].at;
      else if (damage === 'id') delete stored.entries[0].attemptId;
      else stored.moves[attemptId].local = 'invalid';
      rig.replaceJournal(JSON.stringify(stored));
      const release = await rig.coordinator.release(BRAIN_URL);
      expect(rig.coordinator.status(rig.event)).toMatchObject({
        canResume: false,
        projectUrl: null,
        problem: 'journal-unreadable',
      });
      expect(await rig.coordinator.resume(rig.event, attemptId)).toEqual({
        ok: false,
        reason: 'unavailable',
      });
      expect(rig.removedDirs).toEqual(['/tmp/out']);
      expect(release).toEqual({ ok: false, reason: 'journal-unreadable' });
      expect(rig.calls).not.toContain('host:clear');
      expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
        ok: false,
        reason: 'journal-unreadable',
      });
      const damaged = JSON.parse(rig.journalText ?? 'null');
      if (damage === 'id') {
        expect(damaged.clearing).toEqual([]);
        expect(damaged.entries).toEqual(stored.entries);
        return;
      }
      expect(damaged.clearing).toContain(attemptId);
      const after = createRig({
        markedBy: rig.markedBy,
        journalText: JSON.stringify({ ...original, clearing: damaged.clearing }),
      });
      await after.coordinator.recover();
      expect(after.markedBy).toBeUndefined();
      expect(after.showRecoveredBrain).not.toHaveBeenCalled();
    },
  );

  test.each(['succeeds', 'fails'])(
    'a deletion survives every journal write when the outstanding converted mark %s',
    async (mark) => {
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      onTestFinished(() => finish.resolve());
      const history: { journalText: string; markedBy: string | undefined }[] = [];
      const resumeOffered: boolean[] = [];
      const rig = createRig({
        markDelay: () => {
          entered.resolve();
          return finish.promise;
        },
        convertedMarkFails: mark === 'fails' ? FOLDER_HELD : undefined,
        writeJournal: (text) => {
          history.push({ journalText: text, markedBy: rig.markedBy });
          const status = rig.coordinator.status(rig.event);
          if (status) resumeOffered.push(status.canResume);
        },
      });
      await rig.coordinator.start(rig.event, INPUT);
      await entered.promise;
      history.length = 0;
      resumeOffered.length = 0;
      expect(await rig.coordinator.release(BRAIN_URL)).toEqual({
        ok: false,
        reason: 'unavailable',
      });
      expect(history).not.toHaveLength(0);
      expect(rig.calls).not.toContain('host:clear');
      finish.resolve();
      await rig.exportRemoved;
      expect(resumeOffered).not.toContain(true);
      for (const { journalText, markedBy } of history) {
        const after = createRig({ markedBy, journalText });
        await after.coordinator.recover();
        expect(after.showRecoveredBrain).not.toHaveBeenCalled();
        expect(after.deps.journal.list()).toEqual([]);
        expect(
          await after.deps.host().request({ kind: 'read-conversion', project: BRAIN }),
        ).toBeNull();
      }
      expect(rig.calls).toContain('host:clear');
      expect(rig.calls).not.toContain(`open:${BRAIN_URL}:${WINDOW}`);
      expect(rig.deps.journal.list()).toEqual([]);
      expect(rig.coordinator.status(rig.event)).toMatchObject({
        stage: 'stopped',
        projectUrl: null,
        destination: CHOSEN_DESTINATION,
      });
    },
  );

  test.each(['finishes', 'quits'] as const)(
    'a cloud brain deleted during folder setup frees its folder when the app %s',
    async (ending) => {
      const rig = createRig();
      const reached = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      onTestFinished(() => finish.resolve());
      const bind = rig.deps.bindPrepared;
      Object.assign(rig.deps, {
        bindPrepared: async (...args: Parameters<typeof bind>) => {
          reached.resolve();
          await finish.promise;
          return bind(...args);
        },
      });
      await rig.coordinator.start(rig.event, INPUT);
      await reached.promise;
      expect(await rig.coordinator.release(BRAIN_URL)).toMatchObject({
        ok: false,
        reason: 'unavailable',
      });
      expect(rig.calls).not.toContain('host:clear');
      const attemptId = rig.attemptId;
      if (ending === 'quits') {
        const relaunched = createRig({ markedBy: attemptId, journalText: rig.journalText });
        await relaunched.coordinator.recover();
        expect(relaunched.calls).toEqual(['host:clear']);
        expect(relaunched.deps.journal.list()).toEqual([]);
        return;
      }
      finish.resolve();
      await expect.poll(() => rig.deps.journal.list()).toEqual([]);
      expect(rig.calls).toContain('host:clear');
    },
  );

  test('a finished upload keeps offering to finish local setup until the folder is available', async () => {
    let held = true;
    const rig = createRig({
      get convertedMarkFails() {
        return held ? FOLDER_HELD : undefined;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect((await rig.settle()).problem).toBe('local-mark-pending');
    expect(await rig.coordinator.preview(rig.event, false)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(rig.cloud.createKeys).toHaveLength(1);
    held = false;
    expect(await rig.coordinator.preview(rig.event, false)).toEqual({
      ok: false,
      reason: 'already-converted',
    });
    expect(rig.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
    expect(rig.showRecoveredBrain).toHaveBeenCalledOnce();
  });

  test.each(['the same', 'a different'] as const)(
    'a sign-in renewed to %s account during a move decides whether the move continues',
    async (account) => {
      const rig = createRig();
      let accessToken = 'first';
      const fetch = rig.deps.fetch;
      const tokens: string[] = [];
      const cloud = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
        const bearer = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? '';
        const { pathname } = new URL(url);
        if (pathname === '/v1/workspaces/ws-1') tokens.push(bearer);
        const response = await fetch(url, init);
        if (pathname !== '/v1/me' || bearer !== 'second' || account === 'the same') return response;
        return json({ ...(await response.json()), id: 'AnotherOwner0000000000000000AbCd' });
      });
      onTestFinished(() => cloud.mockRestore());
      const retire = rig.deps.retire;
      Object.assign(rig.deps, {
        apiToken: async () => ({ accessToken, expiresAt: 0, issuer: ISSUER }),
        retire: async (lockDir: string) => {
          accessToken = 'second';
          return retire(lockDir);
        },
      });
      await rig.coordinator.start(rig.event, INPUT);
      const ended = await rig.settle();
      if (account === 'the same') {
        expect(ended.stage).toBe('ready');
        expect(tokens).toEqual(['second']);
        return;
      }
      expect(ended).toMatchObject({ stage: 'failed', problem: 'sign-in-required' });
      expect(tokens).toEqual([]);
      expect(rig.cloud.batches).toEqual([]);
    },
  );

  test('a sealed move still asks for its original account until it can offer the brain', async () => {
    const rig = createRig({ convertedMarkFails: FOLDER_HELD });
    await rig.coordinator.start(rig.event, INPUT);
    const sealed = await rig.settle();
    expect(sealed.problem).toBe('local-mark-pending');
    let userId = 'AnotherOwner0000000000000000AbCd';
    const after = createRig({
      userId: () => userId,
      markedBy: sealed.attemptId,
      journalText: rig.journalText,
    });
    await after.coordinator.recover();
    expect(await after.coordinator.preview(after.event, false)).toEqual({
      ok: false,
      reason: 'different-account',
    });
    expect(after.showRecoveredBrain).not.toHaveBeenCalled();
    expect(after.deps.journal.list()).toMatchObject([{ state: 'sealed' }]);
    expect(after.cloud.createKeys).toEqual([]);
    userId = OWNER;
    expect(await after.coordinator.preview(after.event, false)).toEqual({
      ok: false,
      reason: 'already-converted',
    });
    expect(after.showRecoveredBrain).toHaveBeenCalledOnce();
    expect(after.deps.journal.list()).toMatchObject([{ state: 'converted' }]);
  });

  test('recovery under another account says to switch accounts, and works after switching back', async () => {
    let userId = OWNER;
    const rig = createRig({ userId: () => userId });
    const fetch = rig.deps.fetch;
    const lost = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
      const response = await fetch(url, init);
      if (!new URL(url).pathname.endsWith('/seal')) return response;
      userId = 'AnotherOwner0000000000000000AbCd';
      throw new TypeError('Receipt lost');
    });
    onTestFinished(() => lost.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'sign-in-required' });
    expect(await rig.coordinator.preview(rig.event, false)).toEqual({
      ok: false,
      reason: 'different-account',
    });
    lost.mockRestore();
    userId = OWNER;
    expect(await rig.coordinator.preview(rig.event, false)).toEqual({
      ok: false,
      reason: 'already-converted',
    });
  });

  test('rechecking a renewed token respects the account retry delay before reading storage', async () => {
    const rig = createRig();
    const fetch = rig.deps.fetch;
    const retire = rig.deps.retire;
    const checks: number[] = [];
    let accessToken = 'first';
    const cloud = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
      if (new URL(url).pathname === '/v1/me' && accessToken === 'second') {
        checks.push(rig.deps.now());
        if (checks.length === 1) return rateLimitResponse(60);
      }
      return fetch(url, init);
    });
    onTestFinished(() => cloud.mockRestore());
    Object.assign(rig.deps, {
      apiToken: async () => ({ accessToken, expiresAt: 0, issuer: ISSUER }),
      retire: async (lockDir: string) => {
        accessToken = 'second';
        return retire(lockDir);
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(checks).toEqual([expect.any(Number), checks[0] + 60_000]);
  });

  test('a stalled release stops its helper after ten seconds and keeps the move for retry', async () => {
    const rig = createRig({ sealMismatch: true, clearFails: [FOLDER_HELD, null] });
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const timer = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) =>
        ms === 10_000 && !deadline.signal.aborted ? deadline.signal : timeout(ms),
      );
    onTestFinished(() => timer.mockRestore());
    const clearing = Promise.withResolvers<void>();
    const kill = vi.fn(() => true);
    const stalled = hostClient.createConvertHostClient({
      fork: () => ({
        on: () => undefined,
        postMessage: (message) => {
          if (message.type === 'request' && message.request.kind === 'clear') clearing.resolve();
        },
        kill,
      }),
      nativeBindingRoot: null,
      randomUUID: () => 'pending',
    });
    const host = vi.spyOn(rig.deps, 'host').mockReturnValueOnce(stalled);
    onTestFinished(() => host.mockRestore());
    const dismissed = rig.coordinator.dismiss(rig.event, failed.attemptId);
    await clearing.promise;
    expect(kill).not.toHaveBeenCalled();
    deadline.abort(new DOMException('Deadline', 'TimeoutError'));
    await expect(dismissed).rejects.toThrow();
    expect(kill).toHaveBeenCalledOnce();
    expect(rig.deps.journal.list()).toMatchObject([{ attemptId: failed.attemptId }]);
    await rig.coordinator.dismiss(rig.event, failed.attemptId);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  test('resuming a finished upload while another brain moves is refused instead of reported as started', async () => {
    const gate = Promise.withResolvers<void>();
    onTestFinished(() => gate.resolve());
    const rig = createRig({
      opens: [{ ok: false, reason: 'setting-up', message: 'No window' }],
    });
    const window = rig.deps.windowProject(WINDOW);
    if (!window) throw new Error('Expected a device brain');
    await rig.coordinator.start(rig.event, INPUT);
    const kept = await rig.settle();
    expect(kept.canResume).toBe(true);
    const otherEvent = { sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent;
    const other = { ...window, windowId: WINDOW + 1, brainId: localBrain(2).brainId };
    const host = rig.deps.host;
    Object.assign(rig.deps, {
      windowProject: (id: number) => (id === WINDOW ? window : other),
      shownBrainPath: () => window.projectPath,
      host: (): ConvertHostClient => ({
        ...host(),
        request: async (request) =>
          (request.kind === 'inventory'
            ? inventory({ localBrainId: other.brainId })
            : await host().request(request)) as never,
      }),
      retire: async () => {
        await gate.promise;
        return { kind: 'retired', clean: true, phaseErrors: [] };
      },
    });
    expect(await rig.coordinator.start(otherEvent, { ...INPUT, alias: 'other' })).toMatchObject({
      ok: true,
    });
    expect(await rig.coordinator.resume(rig.event, kept.attemptId)).toEqual({
      ok: false,
      reason: 'busy',
    });
    expect(rig.coordinator.status(rig.event)).toEqual(kept);
  });

  test('a Close waiting for its folder reopens its own window once while another brain starts moving', async () => {
    const rig = createRig({ sealMismatch: true, clearFails: [FOLDER_HELD] });
    const window = rig.deps.windowProject(WINDOW);
    if (!window) throw new Error('Expected a device brain');
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();
    const clearReached = Promise.withResolvers<void>();
    const clearGate = Promise.withResolvers<void>();
    const retireReached = Promise.withResolvers<void>();
    const retireGate = Promise.withResolvers<void>();
    onTestFinished(() => {
      clearGate.resolve();
      retireGate.resolve();
    });
    const otherEvent = { sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent;
    const other = { ...window, windowId: WINDOW + 1, brainId: localBrain(2).brainId };
    const host = rig.deps.host;
    Object.assign(rig.deps, {
      windowProject: (id: number) => (id === WINDOW ? window : other),
      shownBrainPath: () => window.projectPath,
      host: (): ConvertHostClient => ({
        ...host(),
        request: async (request) => {
          if (request.kind === 'clear') {
            clearReached.resolve();
            await clearGate.promise;
          }
          return (
            request.kind === 'inventory'
              ? inventory({ localBrainId: other.brainId })
              : await host().request(request)
          ) as never;
        },
      }),
      retire: async () => {
        retireReached.resolve();
        await retireGate.promise;
        return { kind: 'retired', clean: true, phaseErrors: [] };
      },
    });
    let closed = false;
    const closing = rig.coordinator.dismiss(rig.event, failed.attemptId).then(() => {
      closed = true;
    });
    await clearReached.promise;
    expect(await rig.coordinator.start(otherEvent, { ...INPUT, alias: 'other' })).toMatchObject({
      ok: true,
    });
    await retireReached.promise;
    expect(closed).toBe(false);
    clearGate.resolve();
    await closing;
    expect(rig.calls.filter((call) => /^(?:reopen|close-window):/.test(call))).toEqual([
      `reopen:/work/notes:${WINDOW}:folder`,
    ]);
    expect(rig.coordinator.status(otherEvent)?.stage).toBe('exporting');
  });

  test('a failed move that lost its journal entry never treats the missing record as release evidence', async () => {
    const rig = createRig({ sealMismatch: true, clearFails: FOLDER_HELD });
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();
    expect(failed.problem).toBe('move-unconfirmed');
    rig.deps.journal.remove(failed.attemptId);
    const reopen = vi.spyOn(rig.deps, 'reopenLocalBrain');
    await expect(rig.coordinator.dismiss(rig.event, failed.attemptId)).rejects.toThrow();
    expect(reopen).not.toHaveBeenCalled();
    expect(rig.coordinator.status(rig.event)).toEqual(failed);
  });
});

function exportedAttachment(
  relPath: string,
  size: number,
  content: string = relPath,
): ConvertExportSummary['attachments'][number] {
  return {
    relPath,
    absPath: `/work/notes/${relPath}`,
    size,
    sha256: createHash('sha256').update(content).digest('hex'),
    contentType: 'image/png',
  };
}

function rateLimited(): Response {
  return importRefusal(
    429,
    'TOO_MANY_REQUESTS',
    'Too many attachments are uploading; retry shortly',
    { type: 'urn:openknowledge:error:rate-limited' },
    { 'retry-after': '1' },
  );
}

function slotExpired(): Response {
  return importRefusal(408, 'REQUEST_TIMEOUT', 'The asset body did not arrive in time', undefined, {
    'retry-after': '5',
  });
}

function pathTaken(path: string): Response {
  return importRefusal(409, 'ASSET_NAME_REFUSED', 'Another attachment already uses this path', {
    nameReason: 'name_taken',
    clashesWith: path,
  });
}

function createAssetGate() {
  const held = new Map<
    string,
    {
      readonly sha256: string;
      readonly answer: (response: Response | undefined) => void;
      readonly overlaps: Set<string>;
    }
  >();
  const overlaps = new Map<string, ReadonlySet<string>>();
  const sameBytesInFlight: (readonly [string, string])[] = [];
  const arrived: string[] = [];
  const waiters: { readonly count: number; readonly resolve: () => void }[] = [];
  let peak = 0;
  let opened = false;
  function release(relPath: string, response?: Response): void {
    const entry = held.get(relPath);
    if (entry === undefined) throw new Error(`${relPath} is not in flight`);
    held.delete(relPath);
    entry.answer(response);
  }
  function releaseAll(): void {
    for (const relPath of held.keys()) release(relPath);
  }
  return {
    arrived,
    sameBytesInFlight,
    get held(): readonly string[] {
      return [...held.keys()];
    },
    get peak(): number {
      return peak;
    },
    overlapsWith(relPath: string): readonly string[] {
      const seen = overlaps.get(relPath);
      if (seen === undefined) throw new Error(`${relPath} never arrived`);
      return [...seen];
    },
    answer({
      relPath,
      sha256,
    }: {
      readonly relPath: string;
      readonly sha256: string;
    }): Promise<Response | undefined> {
      const turn = Promise.withResolvers<Response | undefined>();
      const entry = { sha256, answer: turn.resolve, overlaps: new Set(held.keys()) };
      for (const [other, inFlight] of held) {
        inFlight.overlaps.add(relPath);
        if (inFlight.sha256 === sha256) sameBytesInFlight.push([other, relPath]);
      }
      held.set(relPath, entry);
      overlaps.set(relPath, entry.overlaps);
      arrived.push(relPath);
      peak = Math.max(peak, held.size);
      for (const waiter of waiters) if (arrived.length >= waiter.count) waiter.resolve();
      if (opened) release(relPath);
      return turn.promise;
    },
    arrivals(count: number): Promise<void> {
      const reached = Promise.withResolvers<void>();
      if (arrived.length >= count) reached.resolve();
      else waiters.push({ count, resolve: reached.resolve });
      return reached.promise;
    },
    release,
    releaseAll,
    open(): void {
      opened = true;
      releaseAll();
    },
  };
}

describe('attachments moving to the cloud', () => {
  test('small attachments upload as many at once as the client allows itself, and each one that lands lets the next start', async () => {
    const smalls = Array.from({ length: 2 * CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS + 1 }, (_, index) =>
      exportedAttachment(`media/small-${index}.png`, CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES),
    );
    const batches = EXPORTED.batchFiles.length;
    const total = batches + smalls.length;
    const gate = createAssetGate();
    const rig = createRig({
      exported: { ...EXPORTED, attachments: smalls },
      assetGate: gate.answer,
    });
    await rig.coordinator.start(rig.event, INPUT);

    for (let landed = 0; landed <= smalls.length - CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS; landed++) {
      await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS + landed);
      expect(gate.held).toHaveLength(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS);
      expect(rig.coordinator.status(rig.event)?.progress).toEqual({
        done: batches + landed,
        total,
      });
      gate.release(gate.held[0]);
    }
    gate.releaseAll();
    await rig.exportRemoved;

    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'ready', problem: null });
    expect(gate.peak).toBe(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS);
    expect(gate.arrived.toSorted()).toEqual(smalls.map((small) => small.relPath).toSorted());
  });

  test('an attachment too large to share the uplink inside the upload window uploads with nothing else in flight', async () => {
    const tooLarge = CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES + 1;
    const largeFirst = exportedAttachment('media/large-first.mov', tooLarge);
    const largeMiddle = exportedAttachment('media/large-middle.mov', tooLarge);
    const atLimit = exportedAttachment('media/at-limit.png', CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES);
    const smalls = Array.from({ length: CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS - 1 }, (_, index) =>
      exportedAttachment(`media/small-${index}.png`, 3),
    );
    const attachments = [largeFirst, atLimit, largeMiddle, ...smalls];
    const gate = createAssetGate();
    const rig = createRig({
      exported: { ...EXPORTED, attachments },
      assetGate: gate.answer,
    });
    await rig.coordinator.start(rig.event, INPUT);

    await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS);
    expect(gate.held.toSorted()).toEqual(
      [atLimit, ...smalls].map((attachment) => attachment.relPath).toSorted(),
    );
    gate.releaseAll();
    await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS + 1);
    expect(gate.held).toHaveLength(1);
    gate.releaseAll();
    await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS + 2);
    expect(gate.held).toHaveLength(1);
    gate.releaseAll();
    await rig.exportRemoved;

    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'ready', problem: null });
    expect(gate.overlapsWith(largeFirst.relPath)).toEqual([]);
    expect(gate.overlapsWith(largeMiddle.relPath)).toEqual([]);
    expect(gate.overlapsWith(atLimit.relPath)).not.toEqual([]);
    expect(gate.arrived.toSorted()).toEqual(
      attachments.map((attachment) => attachment.relPath).toSorted(),
    );
  });

  test('attachments with the same bytes never upload at the same time, and each one still arrives', async () => {
    const attachments = [
      exportedAttachment('media/logo.png', 3, 'logo'),
      exportedAttachment('media/one.png', 3),
      exportedAttachment('docs/logo.png', 3, 'logo'),
      exportedAttachment('media/two.png', 3),
      exportedAttachment('notes/logo.png', 3, 'logo'),
      exportedAttachment('media/three.png', 3),
    ];
    const gate = createAssetGate();
    const rig = createRig({
      exported: { ...EXPORTED, attachments },
      assetGate: gate.answer,
    });
    await rig.coordinator.start(rig.event, INPUT);

    await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS);
    while (gate.arrived.length < attachments.length) {
      const sent = gate.arrived.length;
      gate.releaseAll();
      await gate.arrivals(sent + 1);
    }
    gate.releaseAll();
    await rig.exportRemoved;

    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'ready', problem: null });
    expect(gate.overlapsWith('media/logo.png')).not.toEqual([]);
    expect(gate.sameBytesInFlight).toEqual([]);
    expect(gate.arrived.toSorted()).toEqual(
      attachments.map((attachment) => attachment.relPath).toSorted(),
    );
  });

  test('uploads the cloud turns away while a dropped connection still holds its slots keep waiting past the usual retries and land once the slots free', async () => {
    const attachments = Array.from({ length: CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS }, (_, index) =>
      exportedAttachment(`media/small-${index}.png`, 3),
    );
    const [admitted, ...turnedAway] = attachments.map((attachment) => attachment.relPath);
    const slotsHeldMs = 60_000;
    let slotsFreeAt = Number.POSITIVE_INFINITY;
    const refusals = new Map<string, number>();
    const landedAt = new Map<string, number>();
    const rig = createRig({
      exported: { ...EXPORTED, attachments },
      assetGate: async ({ relPath }) => {
        const now = rig.deps.now();
        if (slotsFreeAt === Number.POSITIVE_INFINITY) slotsFreeAt = now + slotsHeldMs;
        if (relPath !== admitted && now < slotsFreeAt) {
          refusals.set(relPath, (refusals.get(relPath) ?? 0) + 1);
          return rateLimited();
        }
        landedAt.set(relPath, now);
        return undefined;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect([...landedAt.keys()].toSorted()).toEqual(
      attachments.map((attachment) => attachment.relPath).toSorted(),
    );
    for (const relPath of turnedAway) {
      expect(refusals.get(relPath), relPath).toBeGreaterThan(0);
      expect(landedAt.get(relPath), relPath).toBeGreaterThanOrEqual(slotsFreeAt);
    }
  });

  test("an upload the cloud keeps rate-limiting for longer than one slot hold fails the move with the cloud's message", async () => {
    const attachment = exportedAttachment('media/busy.png', 3);
    const refusalCap = 500;
    let refusals = 0;
    let firstRefusalAt: number | undefined;
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [attachment] },
      assetGate: async () => {
        if (refusals >= refusalCap) return undefined;
        refusals++;
        firstRefusalAt ??= rig.deps.now();
        return rateLimited();
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      message: 'Too many attachments are uploading; retry shortly',
    });
    expect(refusals).toBeLessThan(refusalCap);
    expect(rig.deps.now() - (firstRefusalAt ?? 0)).toBeGreaterThanOrEqual(
      CLOUD_UPLOAD_SLOT_HOLD_SECONDS * 1000,
    );
    expect(rig.cloud.log).not.toContainEqual(expect.stringMatching(/\/seal$/));
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
  });

  test('an attachment whose upload slot expired before its bytes arrived is sent again and the move finishes', async () => {
    const attachment = exportedAttachment('media/stalled.png', 3);
    let sends = 0;
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [attachment] },
      assetGate: async () => {
        sends++;
        if (sends > 1) return undefined;
        return slotExpired();
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(sends).toBe(2);
  });

  test.each([
    { waitingOut: 'rate limits', answer: rateLimited },
    { waitingOut: 'an expired upload slot', answer: slotExpired },
  ])(
    'a lane waiting out $waitingOut sends nothing more once another attachment is refused, and the move fails with that refusal',
    async ({ answer }) => {
      const waiting = exportedAttachment('media/waiting.png', 3);
      const refused = exportedAttachment('media/refused.png', 3);
      const backoffEntered = Promise.withResolvers<void>();
      const backoffEnds = Promise.withResolvers<void>();
      onTestFinished(() => backoffEnds.resolve());
      let inBackoff = false;
      let waitingSends = 0;
      const rig = createRig({
        exported: { ...EXPORTED, attachments: [waiting, refused] },
        assetGate: async ({ relPath }) => {
          if (relPath === waiting.relPath) {
            waitingSends++;
            return answer();
          }
          await backoffEntered.promise;
          return pathTaken(refused.relPath);
        },
      });
      const advanceClock = rig.deps.sleep;
      vi.spyOn(rig.deps, 'sleep').mockImplementation(async (ms) => {
        inBackoff = true;
        backoffEntered.resolve();
        await backoffEnds.promise;
        inBackoff = false;
        await advanceClock(ms);
      });
      await rig.coordinator.start(rig.event, INPUT);

      await vi.waitFor(() => {
        expect(rig.logs).toContainEqual(
          expect.objectContaining({ message: 'cloud.convert.attachment-upload-failed' }),
        );
      });
      expect(inBackoff).toBe(true);
      expect(waitingSends).toBe(1);
      backoffEnds.resolve();

      expect(await rig.settle()).toMatchObject({
        stage: 'failed',
        problem: 'unexpected',
        message: 'Another attachment already uses this path',
      });
      expect(waitingSends).toBe(1);
      expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    },
  );

  test('the move fails with the first attachment refusal when an upload already in flight is refused after it', async () => {
    const inFlight = exportedAttachment('media/in-flight.png', 3);
    const refused = exportedAttachment('media/refused.png', 3);
    const inFlightArrived = Promise.withResolvers<void>();
    const inFlightAnswer = Promise.withResolvers<Response>();
    const contentMismatch = () =>
      importRefusal(400, 'CONTENT_MISMATCH', 'The asset bytes do not match openknowledge-sha256');
    onTestFinished(() => inFlightAnswer.resolve(contentMismatch()));
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [inFlight, refused] },
      assetGate: async ({ relPath }) => {
        if (relPath === inFlight.relPath) {
          inFlightArrived.resolve();
          return inFlightAnswer.promise;
        }
        await inFlightArrived.promise;
        return pathTaken(refused.relPath);
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    await vi.waitFor(() => {
      expect(rig.logs).toContainEqual(
        expect.objectContaining({
          message: 'cloud.convert.attachment-upload-failed',
          payload: expect.objectContaining({ sha256: refused.sha256 }),
        }),
      );
    });
    inFlightAnswer.resolve(contentMismatch());

    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'unexpected',
      message: 'Another attachment already uses this path',
    });
  });

  test('an attachment refused for the asset storage limit cancels the import only after the upload beside it has landed', async () => {
    const inFlight = exportedAttachment('media/in-flight.png', 3);
    const refused = exportedAttachment('media/refused.png', 3);
    const inFlightArrived = Promise.withResolvers<void>();
    const inFlightAnswer = Promise.withResolvers<Response | undefined>();
    onTestFinished(() => inFlightAnswer.resolve(undefined));
    let uploading = false;
    let cancelledWhileUploading = false;
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [inFlight, refused] },
      assetGate: async ({ relPath }) => {
        if (relPath === inFlight.relPath) {
          uploading = true;
          inFlightArrived.resolve();
          const answer = await inFlightAnswer.promise;
          uploading = false;
          return answer;
        }
        await inFlightArrived.promise;
        return importRefusal(507, 'STORAGE_LIMIT_REACHED', 'The workspace is over its limit.');
      },
      abortDelay: async () => {
        cancelledWhileUploading ||= uploading;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    await vi.waitFor(() => {
      expect(rig.logs).toContainEqual(
        expect.objectContaining({
          message: 'cloud.convert.attachment-upload-failed',
          payload: expect.objectContaining({ sha256: refused.sha256 }),
        }),
      );
    });
    inFlightAnswer.resolve(undefined);

    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'plan-limit' });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(cancelledWhileUploading).toBe(false);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an attachment the cloud refuses fails the move once the uploads beside it finish, sends nothing more and cleans up', async () => {
    const refused = exportedAttachment('media/refused.png', 3);
    const sameBytes = ['media/logo.png', 'docs/logo.png', 'notes/logo.png'].map((relPath) =>
      exportedAttachment(relPath, 3, 'logo'),
    );
    const beside = exportedAttachment('media/beside.png', 3);
    const attachments = [
      refused,
      ...sameBytes,
      beside,
      exportedAttachment('media/large.mov', CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES + 1),
    ];
    const inFlight = [refused, sameBytes[0], beside].map((attachment) => attachment.relPath);
    const gate = createAssetGate();
    const rig = createRig({
      exported: { ...EXPORTED, attachments },
      assetGate: gate.answer,
    });
    await rig.coordinator.start(rig.event, INPUT);

    await gate.arrivals(inFlight.length);
    expect(gate.held.toSorted()).toEqual(inFlight.toSorted());
    gate.release(refused.relPath, pathTaken(refused.relPath));
    await vi.waitFor(() => {
      expect(
        rig.logs.filter((record) => record.message === 'cloud.convert.attachment-upload-failed'),
      ).toEqual([
        {
          level: 'warn',
          message: 'cloud.convert.attachment-upload-failed',
          payload: expect.objectContaining({
            sha256: refused.sha256,
            err: 'Another attachment already uses this path',
          }),
        },
      ]);
    });
    expect(rig.coordinator.status(rig.event)?.stage).toBe('uploading');
    gate.open();
    await rig.exportRemoved;

    expect(rig.coordinator.status(rig.event)).toMatchObject({
      stage: 'failed',
      problem: 'unexpected',
      message: 'Another attachment already uses this path',
    });
    expect(gate.arrived.toSorted()).toEqual(inFlight.toSorted());
    expect(rig.cloud.log).not.toContainEqual(expect.stringMatching(/\/seal$/));
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.calls).toContain('host:clear');
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toEqual([]);
  });
});

describe('Git branches in the Move to cloud review', () => {
  const BRANCHES = {
    confirmable: true,
    repositories: [
      {
        coverageRoot: '',
        relation: 'root' as const,
        layout: 'main' as const,
        worktreeRoot: '/work/notes',
        head: { kind: 'branch' as const, ref: 'refs/heads/work', resolved: true },
        suggestedRef: 'refs/heads/work',
        chosenRef: null,
        selectableRefs: ['refs/heads/work'],
        omittedRefs: 0,
      },
    ],
    blockers: [],
  };
  const SELECTIONS = [{ coverageRoot: '', branchRef: 'refs/heads/work' }];

  test('the preview of a folder brain carries the branch proposal for its content folder', async () => {
    const rig = createRig();
    const asked: string[] = [];
    Object.assign(rig.deps, {
      branchProposal: async (folder: string) => {
        asked.push(folder);
        return BRANCHES;
      },
    });

    const preview = await rig.coordinator.preview(rig.event, false);

    expect(preview).toMatchObject({ ok: true, branches: BRANCHES });
    expect(asked).toEqual(['/work/notes']);
  });

  test('an app-only brain or a failed proposal previews no branches', async () => {
    const appOnly = createRig({
      window: {
        windowId: WINDOW,
        brainId: localBrain(1).brainId,
        projectPath: '/work/notes',
        lockDir: '/work/notes/.openknowledge/local',
        project: { kind: 'app-only', projectDir: '/work/notes', contentDir: null, name: 'notes' },
      },
    });
    const asked: string[] = [];
    Object.assign(appOnly.deps, {
      branchProposal: async (folder: string) => {
        asked.push(folder);
        return BRANCHES;
      },
    });
    expect(await appOnly.coordinator.preview(appOnly.event, false)).toMatchObject({
      ok: true,
      branches: null,
    });
    expect(asked).toEqual([]);

    const failing = createRig();
    Object.assign(failing.deps, {
      branchProposal: async () => {
        throw new Error('git is gone');
      },
    });
    expect(await failing.coordinator.preview(failing.event, false)).toMatchObject({
      ok: true,
      branches: null,
    });
  });

  test('chosen branches reach the prepared bind of the converted folder', async () => {
    const rig = createRig();
    const bound: unknown[] = [];
    Object.assign(rig.deps, {
      bindPrepared: async (input: { folder: string; branches?: unknown }) => {
        bound.push(input.branches);
        return { ok: true, folder: input.folder };
      },
    });

    expect(
      await rig.coordinator.start(rig.event, { ...INPUT, branches: SELECTIONS }),
    ).toMatchObject({ ok: true });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(bound).toEqual([SELECTIONS]);
  });

  test('a start without branches binds without them', async () => {
    const rig = createRig();
    const bound: unknown[] = [];
    Object.assign(rig.deps, {
      bindPrepared: async (input: { folder: string; branches?: unknown }) => {
        bound.push('branches' in input ? input.branches : 'absent');
        return { ok: true, folder: input.folder };
      },
    });

    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(bound).toEqual(['absent']);
  });

  test('a Git operation in progress in the folder refuses a start before the local brain is stopped or anything reaches the cloud, while pages waiting for their files never do', async () => {
    const rig = createRig({
      inventory: inventory({ waiting: [{ cause: 'file-changed', paths: ['notes/plan.md'] }] }),
    });
    let merging = true;
    Object.assign(rig.deps, {
      branchProposal: async () =>
        merging
          ? {
              confirmable: false,
              repositories: BRANCHES.repositories,
              blockers: [
                {
                  kind: 'unverified' as const,
                  cause: 'operation-in-progress',
                  coverageRoot: '',
                  path: '/work/notes/.git/MERGE_HEAD',
                },
              ],
            }
          : BRANCHES,
    });

    expect(await rig.coordinator.start(rig.event, { ...INPUT, branches: SELECTIONS })).toEqual({
      ok: false,
      reason: 'blocked',
    });
    expect(rig.calls).not.toContain('retire');
    expect(rig.cloud.log.filter((line) => line.startsWith('POST'))).toEqual([]);
    expect(rig.coordinator.status(rig.event)).toBeNull();

    merging = false;
    expect(
      await rig.coordinator.start(rig.event, { ...INPUT, branches: SELECTIONS }),
    ).toMatchObject({ ok: true });
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
  });

  test('malformed branches are refused before anything starts', async () => {
    const rig = createRig();

    expect(
      await rig.coordinator.start(rig.event, {
        ...INPUT,
        branches: [{ coverageRoot: '', branchRef: '' }],
      }),
    ).toEqual({ ok: false, reason: 'invalid' });
    expect(rig.calls.filter((call) => call !== 'host:inventory')).toEqual([]);
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });
});

const CONVERTED_BRAIN = {
  state: 'converted',
  projectUrl: 'https://cloud.example/brains/b1',
  cloudProjectId: BRAIN_ID,
  attemptId: 'attempt-1',
  at: '2026-12-01T00:00:00.000Z',
} as const;

describe('convert error classification and receipts', () => {
  test('maps transport and schema failures to problems', () => {
    expect(classifyConvertError(new TypeError('fetch failed')).problem).toBe('network');
    expect(
      classifyConvertError(Object.assign(new Error('x'), { code: 'source-schema-newer' })).problem,
    ).toBe('schema-mismatch');
    expect(
      classifyConvertError(
        new CloudImportHttpError(
          422,
          'IMPORT_VERSION_INCOMPATIBLE',
          'This import is in format version 1, but OpenKnowledge Cloud reads format version 2. Update OpenKnowledge and try again.',
          { incompatibility: 'format_version' },
        ),
      ),
    ).toEqual({
      problem: 'schema-mismatch',
      message:
        'This import is in format version 1, but OpenKnowledge Cloud reads format version 2. Update OpenKnowledge and try again.',
    });
    for (const name of ['FolderLockedError', 'BrainFileHeldError'])
      expect(classifyConvertError(Object.assign(new Error('x'), { name })).problem).toBe(
        'local-busy',
      );
    for (const produced of [
      new BrainConvertedError('/work/notes', CONVERTED_BRAIN),
      new NamedBrainConvertedError('notes', '/brains/notes', CONVERTED_BRAIN),
    ])
      expect(
        classifyConvertError(
          Object.assign(new Error(produced.message), {
            name: produced.name,
            code: produced.code,
          }),
        ).problem,
      ).toBe('local-busy');
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 503 })).problem).toBe(
      'cloud-unavailable',
    );
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 429 })).problem).toBe(
      'cloud-unavailable',
    );
    expect(
      classifyConvertError(Object.assign(new Error('x'), { code: 'ECONNRESET' })).problem,
    ).toBe('network');
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 401 })).problem).toBe(
      'sign-in-required',
    );
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 403 })).problem).toBe(
      'permission-denied',
    );
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 422 })).problem).toBe(
      'unexpected',
    );
  });

  test('names the documents that differ', () => {
    expect(compareConvertReceipts(RECEIPT, RECEIPT)).toEqual([]);
    expect(
      compareConvertReceipts(RECEIPT, {
        ...RECEIPT,
        digest: 'e'.repeat(64),
        documents: [{ documentId: 'd1', digest: 'x' }],
      }),
    ).toEqual(['document d1 differs', 'document d2 is missing']);
  });
});
