import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { SaveFileRequest } from '@inkeep/openknowledge-core/desktop-bridge';
import { LOCAL_ENDPOINT_STATE_HEADER } from '@inkeep/openknowledge-core/local-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api/contract-client';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { isTransientName } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { type AppWindowSender, createAppWindowRegistry } from './app-windows/registry.ts';
import type { CloudBrainIdentity } from './cloud/local-render.ts';
import { createDownloadQuarantine } from './cloud/quarantine.ts';
import { createShownCloudWindows } from './cloud/shown-cloud-windows.ts';
import type { SignedInAccount } from './endpoint-client/account-read.ts';
import { createCloudFileLinks, createFileSaver } from './save-file.ts';

const BYTES = new Uint8Array([80, 75, 3, 4, 0, 1, 2, 3]);
const WINDOWS_INTERNET_ZONE = Buffer.from('[ZoneTransfer]\r\nZoneId=3\r\n');
const LOCAL_ORIGIN = 'http://127.0.0.1:54321';
const SIGNED_LINK = 'https://content.example/signed';
const ACCOUNT_ID = 'usr_signed_in';
const APP_ADDRESS = 'ok-app://localhost/brains/b1';

const CLOUD_BRAIN: CloudBrainIdentity = {
  host: 'cloud',
  server: parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
  brainId:
    parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
    expect.unreachable('the brain id parses'),
};

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

type ShownBrain =
  | { readonly host: 'cloud'; readonly brain: CloudBrainIdentity }
  | { readonly host: 'device'; readonly origin: string };

interface SaveRigOptions {
  readonly offline?: () => boolean;
  readonly account?: SignedInAccount;
  readonly kind?: 'main' | 'note' | 'lone-file';
  readonly reportedAccount?: string;
  readonly answer?: (signal: AbortSignal) => Response | Promise<Response>;
  readonly mark?: (path: string) => Promise<void>;
  readonly choose?: (path: string | null) => Promise<string | null>;
  readonly cloudLink?: ReturnType<typeof createCloudFileLinks>;
}

function sender(frameTreeNodeId = 1): AppWindowSender {
  return {
    sender: { id: 7, mainFrame: { frameTreeNodeId: 1 } },
    senderFrame: { frameTreeNodeId, url: APP_ADDRESS, origin: 'ok-app://localhost' },
  };
}

function saveRig(shown: ShownBrain | null, options: SaveRigOptions = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'ok-save-file-'));
  folders.push(folder);
  const steps: string[] = [];
  const warnings: unknown[] = [];
  const marked: string[] = [];
  let chosen: string | null = join(folder, 'chosen.zip');
  const { registry, add } = createAppWindowRegistry();
  const added = add(
    {
      id: 3,
      webContents: { id: 7, getURL: () => APP_ADDRESS, isDestroyed: () => false, send: () => {} },
      isDestroyed: () => false,
    },
    options.kind ?? 'main',
    null,
  );
  const shownCloudWindows = createShownCloudWindows({
    windowByContents: registry.byWebContents,
    view: (id) =>
      id === added.id && added.kind === 'main' && shown?.host === 'cloud'
        ? {
            kind: 'brain',
            name: 'Plans',
            brain: {
              host: 'cloud',
              brainId: shown.brain.brainId,
              account: {
                server: shown.brain.server,
                accountId: options.reportedAccount ?? ACCOUNT_ID,
              },
              workspaceId: 'workspace',
            },
          }
        : undefined,
    noteBrain: (id) => (id === added.id && shown?.host === 'cloud' ? shown.brain : undefined),
    showing: () => [],
  });
  const save = createFileSaver({
    windowOf: registry.windowOf,
    offline: options.offline ?? (() => false),
    shownCloudBrain: shownCloudWindows.brain,
    localServerShownBy: (window) => (window === added && shown?.host === 'device' ? shown : null),
    account: () =>
      options.account ?? {
        status: 'signed-in',
        cloudOrigin: CLOUD_BRAIN.server,
        accountId: ACCOUNT_ID,
      },
    chooseLocation: async (_window, name) => {
      steps.push(`dialog ${name}`);
      return options.choose === undefined ? chosen : options.choose(chosen);
    },
    cloudLink:
      options.cloudLink ??
      (async (brain, file) => {
        steps.push(`link ${brain.brainId} ${file.path} ${file.version ?? '-'}`);
        return SIGNED_LINK;
      }),
    fetchFile: async (address, signal) => {
      steps.push(`read ${address}`);
      return options.answer === undefined ? new Response(BYTES) : options.answer(signal);
    },
    quarantine: async (path) => {
      marked.push(path);
      await options.mark?.(path);
    },
    logger: { warn: (fields) => warnings.push(fields) },
  });
  return {
    folder,
    steps,
    warnings,
    marked,
    save: (request: unknown, event = sender()) => save(event, request),
    cancelDialog: () => {
      chosen = null;
    },
  };
}

const ASSET_ID = generateResourceId('asset');
const VERSION_ID = generateResourceId('assetVersion');
const VERSION_LINK = 'https://content.example/signed-version';
const BRAIN_ROUTE = `/v1/brains/${CLOUD_BRAIN.brainId}`;

function assetItem(path: string, fields: Record<string, unknown> = {}) {
  return {
    kind: 'asset',
    id: ASSET_ID,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path,
    createdAt: '2026-11-17T08:00:00.000Z',
    updatedAt: '2026-11-17T08:00:00.000Z',
    size: BYTES.byteLength,
    contentType: 'application/zip',
    assetClass: 'archive',
    mediaKind: null,
    sha256: null,
    etag: '"current-bytes"',
    executable: false,
    status: 'complete',
    assetReason: null,
    link: SIGNED_LINK,
    expiresAt: '2026-11-18T08:00:00.000Z',
    ...fields,
  };
}

function assetAnswer(path: string): Response {
  return Response.json(assetItem(path));
}

function versionAnswer(name: string, route: string): Response {
  const linked = new URLSearchParams(route.split('?')[1]).get('includeDownloadLink') === 'true';
  return Response.json({
    brainId: CLOUD_BRAIN.brainId,
    assetId: ASSET_ID,
    version: VERSION_ID,
    name,
    etag: '"earlier-bytes"',
    size: BYTES.byteLength,
    contentType: 'application/zip',
    assetClass: 'archive',
    source: 'upload',
    createdBy: { id: ACCOUNT_ID, name: 'Ada', image: null, email: 'ada@example.com' },
    actor: null,
    createdAt: '2026-11-17T08:00:00.000Z',
    current: false,
    restoredFrom: null,
    ...(linked ? { link: VERSION_LINK, expiresAt: '2026-11-18T08:00:00.000Z' } : {}),
  });
}

function notFound(resource: string, type: string): Response {
  return Response.json(
    {
      code: 'NOT_FOUND',
      message: 'Not found.',
      data: { resource, type: `urn:openknowledge:error:${type}` },
    },
    { status: 404 },
  );
}

function refusal(status: number, code: string): Response {
  return Response.json({ code, message: 'Refused.' }, { status });
}

function localState(status: number, code: string, state: string): Response {
  const answer = refusal(status, code);
  answer.headers.set(LOCAL_ENDPOINT_STATE_HEADER, state);
  return answer;
}

const NO_ASSET = () => notFound('asset', 'asset-not-found');
const TEXT = '\uFEFFregion,total\r\nZürich,12\n';

function textAnswer(path: string, content: string): Response {
  return Response.json({
    document: {
      kind: 'document',
      id: generateResourceId('document'),
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      path,
      createdAt: '2026-11-17T08:00:00.000Z',
      updatedAt: '2026-11-17T08:00:00.000Z',
      title: path,
      documentType: 'text',
      size: Buffer.byteLength(content),
      version: '1.1',
      executable: false,
    },
    content,
    etag: '"current-text"',
  });
}

function cloudLinkRig(answer: (route: string) => Response) {
  const requests: string[] = [];
  const cloudLink = createCloudFileLinks(async (url, init) => {
    const target = new URL(url);
    const route = `${target.pathname.slice(BRAIN_ROUTE.length)}${target.search}`;
    requests.push(`${init.method ?? 'GET'} ${route}`);
    return answer(route);
  });
  return { requests, cloudLink };
}

function heldBody() {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  return { response: new Response(stream.readable), writer: stream.writable.getWriter() };
}

function partialContents(folder: string): string[] {
  return readdirSync(folder)
    .filter((name) => name !== 'chosen.zip')
    .map((name) => readFileSync(join(folder, name), 'utf8'));
}

describe('saving a file a desktop window asked for', () => {
  test("on a Cloud brain, asks where to save under the file's name, then reads the brain file's link and saves its bytes there", async () => {
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN });

    const result = await rig.save({
      name: 'Q3 deck.zip',
      source: { host: 'cloud', path: 'exports/Q3 deck.zip', version: 'v7' },
    });

    expect(result).toEqual({ status: 'saved' });
    expect(rig.steps).toEqual([
      'dialog Q3 deck.zip',
      `link ${CLOUD_BRAIN.brainId} exports/Q3 deck.zip v7`,
      'read https://content.example/signed',
    ]);
    expect(new Uint8Array(readFileSync(join(rig.folder, 'chosen.zip')))).toEqual(BYTES);
  });

  test('offline, a Cloud download skips the dialog and can be tried again on reconnect', async () => {
    let offline = true;
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { offline: () => offline });
    const request = { name: 'budget.csv', source: { host: 'cloud', path: 'budget.csv' } };

    const result = await rig.save(request);
    expect(rig.steps).toEqual([]);
    expect(result).toEqual({ status: 'failed', reason: 'offline' });

    offline = false;
    expect(await rig.save(request)).toEqual({ status: 'saved' });
    expect(rig.steps[0]).toBe('dialog budget.csv');
  });

  test("on a brain on this computer, saves the bytes at the address on that brain's server", async () => {
    const rig = saveRig({ host: 'device', origin: LOCAL_ORIGIN }, { offline: () => true });

    const result = await rig.save({
      name: 'report.docx',
      source: { host: 'device', address: `${LOCAL_ORIGIN}/docs/report.docx` },
    });

    expect(result).toEqual({ status: 'saved' });
    expect(rig.steps).toEqual(['dialog report.docx', `read ${LOCAL_ORIGIN}/docs/report.docx`]);
    expect(new Uint8Array(readFileSync(join(rig.folder, 'chosen.zip')))).toEqual(BYTES);
    expect(rig.marked).toEqual([]);
  });

  test('writes the Windows internet zone on a complete Cloud download before replacing the chosen file', async () => {
    let bytesAtMark: { downloaded: Uint8Array; chosen: string } | undefined;
    let zoneAtMark: Buffer | undefined;
    const mark = createDownloadQuarantine({ agent: 'OpenKnowledge', platform: 'win32' });
    const rig = saveRig(
      { host: 'cloud', brain: CLOUD_BRAIN },
      {
        mark: async (partial) => {
          bytesAtMark = {
            downloaded: new Uint8Array(readFileSync(partial)),
            chosen: readFileSync(join(rig.folder, 'chosen.zip'), 'utf8'),
          };
          await mark(partial);
          zoneAtMark = readFileSync(`${partial}:Zone.Identifier`);
        },
      },
    );
    const target = join(rig.folder, 'chosen.zip');
    writeFileSync(target, 'the earlier file');

    const result = await rig.save({
      name: 'plan.zip',
      source: { host: 'cloud', path: 'plan.zip' },
    });

    expect(bytesAtMark).toEqual({ downloaded: BYTES, chosen: 'the earlier file' });
    expect(result).toEqual({ status: 'saved' });
    expect(new Uint8Array(readFileSync(target))).toEqual(BYTES);
    expect(zoneAtMark, 'the partial carries the Windows internet zone').toEqual(
      WINDOWS_INTERNET_ZONE,
    );
  });

  test.runIf(process.platform === 'win32')(
    'a Cloud file saved on Windows carries the Internet zone stream at the chosen path',
    async () => {
      const mark = createDownloadQuarantine({ agent: 'OpenKnowledge' });
      const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { mark });
      const target = join(rig.folder, 'chosen.zip');
      writeFileSync(target, 'the earlier file');

      const result = await rig.save({
        name: 'plan.zip',
        source: { host: 'cloud', path: 'plan.zip' },
      });

      expect(result).toEqual({ status: 'saved' });
      expect(new Uint8Array(readFileSync(target))).toEqual(BYTES);
      expect(readFileSync(`${target}:Zone.Identifier`)).toEqual(WINDOWS_INTERNET_ZONE);
    },
  );

  test('the partial names the chosen file and is recognized as temporary', async () => {
    const targetName = `quarterly-report-${'a'.repeat(207)}.zip`;
    const rig = saveRig(
      { host: 'cloud', brain: CLOUD_BRAIN },
      {
        choose: async (path) =>
          join(dirname(path ?? expect.unreachable('a default path is offered')), targetName),
      },
    );

    const result = await rig.save({
      name: 'plan.zip',
      source: { host: 'cloud', path: 'plan.zip' },
    });

    expect(result).toEqual({ status: 'saved' });
    const partialName = basename(
      rig.marked[0] ?? expect.unreachable('the save marked its partial'),
    );
    expect(isTransientName(partialName), partialName).toBe(true);
    expect(partialName).toMatch(/^\.ok-download\.quarterly-report-/u);
    expect(readdirSync(rig.folder)).toEqual([targetName]);
  });

  test('saves the Cloud file and logs the refusal when its download mark fails', async () => {
    const mark = createDownloadQuarantine({
      agent: 'OpenKnowledge',
      platform: 'darwin',
      execFile: (_program, _args, complete) => {
        complete(
          Object.assign(new Error('attribute helper unavailable'), { code: 'ENOENT' }),
          '',
          '',
        );
      },
    });
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { mark });

    const result = await rig.save({
      name: 'plan.zip',
      source: { host: 'cloud', path: 'plan.zip' },
    });

    expect(result).toEqual({ status: 'saved' });
    expect(new Uint8Array(readFileSync(join(rig.folder, 'chosen.zip')))).toEqual(BYTES);
    expect(rig.warnings).toEqual([
      {
        event: 'desktop-cloud-download-quarantine-failed',
        errName: 'Error',
        errCode: 'spawn-ENOENT',
      },
    ]);
  });

  test('saves the Cloud file and records a bounded cause when writing the Windows mark fails', async () => {
    const mark = createDownloadQuarantine({ agent: 'OpenKnowledge', platform: 'win32' });
    const rig = saveRig(
      { host: 'cloud', brain: CLOUD_BRAIN },
      { mark: (partial) => mark(join(dirname(partial), 'missing', basename(partial))) },
    );

    const result = await rig.save({
      name: 'plan.zip',
      source: { host: 'cloud', path: 'plan.zip' },
    });

    expect(result).toEqual({ status: 'saved' });
    expect(new Uint8Array(readFileSync(join(rig.folder, 'chosen.zip')))).toEqual(BYTES);
    expect(rig.warnings).toEqual([
      { event: 'desktop-cloud-download-quarantine-failed', errName: 'Error', errCode: 'ENOENT' },
    ]);
  });

  test('a name with folder parts is offered to the dialog as its last part only', async () => {
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN });

    await rig.save({ name: '../../outside/plan.zip', source: { host: 'cloud', path: 'plan.zip' } });

    expect(rig.steps[0]).toBe('dialog plan.zip');
  });

  test('a lone-file window saves from its own server and is refused another origin', async () => {
    const rig = saveRig({ host: 'device', origin: LOCAL_ORIGIN }, { kind: 'lone-file' });

    const own = await rig.save({
      name: 'notes.pdf',
      source: { host: 'device', address: `${LOCAL_ORIGIN}/notes.pdf` },
    });
    const other = await rig.save({
      name: 'notes.pdf',
      source: { host: 'device', address: 'http://127.0.0.1:9999/notes.pdf' },
    });

    expect([own, other]).toEqual([{ status: 'saved' }, { status: 'failed' }]);
    expect(rig.steps).toEqual(['dialog notes.pdf', `read ${LOCAL_ORIGIN}/notes.pdf`]);
    expect(rig.marked).toEqual([]);
  });

  test('a Cloud main window needs its reported account and a Cloud note can use the signed-in account', async () => {
    const linkAccounts: (string | null)[] = [];
    const linkUrls: URL[] = [];
    const cloudLink = createCloudFileLinks(async (url, init) => {
      linkUrls.push(new URL(url));
      linkAccounts.push(new Headers(init.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId));
      return Response.json(assetItem('plan.zip'));
    });
    const shown = { host: 'cloud', brain: CLOUD_BRAIN } as const;
    const stale = { reportedAccount: 'usr_previous', cloudLink };
    const main = saveRig(shown, stale);
    const note = saveRig(shown, { ...stale, kind: 'note' });
    const request = { name: 'plan.zip', source: { host: 'cloud', path: 'plan.zip' } };

    expect(await main.save(request)).toEqual({ status: 'failed', reason: 'access-refused' });
    expect(main.steps).toEqual([]);
    expect(await note.save(request)).toEqual({ status: 'saved' });
    expect(linkAccounts).toEqual([ACCOUNT_ID]);
    expect(
      linkUrls.map((url) => ({ pathname: url.pathname, path: url.searchParams.getAll('path') })),
    ).toEqual([
      { pathname: `/v1/brains/${CLOUD_BRAIN.brainId}/assets/lookup`, path: ['plan.zip'] },
    ]);
    expect(new Uint8Array(readFileSync(join(note.folder, 'chosen.zip')))).toEqual(BYTES);
  });

  test.each([
    { status: 'signed-out', expected: { status: 'failed', reason: 'access-refused' } },
    { status: 'unknown', expected: { status: 'failed' } },
  ] as const)(
    'a Cloud download while the account is $status skips the dialog',
    async ({ status, expected }) => {
      const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { account: { status } });

      const result = await rig.save({
        name: 'plan.zip',
        source: { host: 'cloud', path: 'plan.zip' },
      });

      expect(result).toStrictEqual(expected);
      expect(rig.steps).toEqual([]);
    },
  );

  test("an earlier version of a Cloud file is read at its file's asset ID with a link and saved from that link", async () => {
    const api = cloudLinkRig((route) =>
      route.startsWith('/assets/lookup')
        ? assetAnswer('exports/Q3 deck.zip')
        : versionAnswer('Q3 deck.zip', route),
    );
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { cloudLink: api.cloudLink });

    const result = await rig.save({
      name: 'Q3 deck.zip',
      source: { host: 'cloud', path: 'exports/Q3 deck.zip', version: VERSION_ID },
    });

    expect(result).toEqual({ status: 'saved' });
    expect(api.requests).toEqual([
      `GET /assets/lookup?path=exports%2FQ3+deck.zip&includeDownloadLink=true`,
      `GET /assets/${ASSET_ID}/versions/${VERSION_ID}?includeDownloadLink=true`,
    ]);
    expect(rig.steps).toEqual(['dialog Q3 deck.zip', `read ${VERSION_LINK}`]);
    expect(new Uint8Array(readFileSync(join(rig.folder, 'chosen.zip')))).toEqual(BYTES);
  });

  test('the current version of a Cloud file is saved from the link of its one file read', async () => {
    const api = cloudLinkRig(() => assetAnswer('plan.zip'));
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { cloudLink: api.cloudLink });

    const result = await rig.save({
      name: 'plan.zip',
      source: { host: 'cloud', path: 'plan.zip' },
    });

    expect(result).toEqual({ status: 'saved' });
    expect(api.requests).toEqual(['GET /assets/lookup?path=plan.zip&includeDownloadLink=true']);
    expect(rig.steps).toEqual(['dialog plan.zip', `read ${SIGNED_LINK}`]);
  });

  test('a Cloud file kept as text is saved from its text byte for byte', async () => {
    const api = cloudLinkRig((route) =>
      route.startsWith('/assets/lookup') ? NO_ASSET() : textAnswer('report.csv', TEXT),
    );
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { cloudLink: api.cloudLink });

    const result = await rig.save({
      name: 'report.csv',
      source: { host: 'cloud', path: 'report.csv' },
    });

    expect(result).toEqual({ status: 'saved' });
    expect(readFileSync(join(rig.folder, 'chosen.zip'))).toEqual(Buffer.from(TEXT, 'utf8'));
    expect(api.requests).toEqual([
      'GET /assets/lookup?path=report.csv&includeDownloadLink=true',
      'GET /documents/content?path=report.csv',
    ]);
    expect(rig.steps).toEqual(['dialog report.csv']);
    expect(rig.marked).toHaveLength(1);
  });

  test.each([
    {
      state: 'is neither a stored file nor text',
      lookup: NO_ASSET,
      next: () => notFound('document', 'document-not-found'),
      reads: 2,
      result: { status: 'failed', reason: 'source-not-found' },
    },
    {
      state: 'may be text that could not be read',
      lookup: NO_ASSET,
      next: () => new Response('busy', { status: 503 }),
      reads: 2,
      result: { status: 'failed', reason: 'cloud-unavailable' },
    },
    {
      state: 'loses its connection while reading the text',
      lookup: NO_ASSET,
      next: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
      reads: 2,
      result: { status: 'failed', reason: 'interrupted' },
    },
    {
      state: 'cannot be looked up because the cloud timed out',
      lookup: () => new Response(null, { status: 504 }),
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed', reason: 'cloud-unavailable' },
    },
    {
      state: 'cannot be looked up because the background process never reached the cloud',
      lookup: () => localState(503, 'SERVICE_UNAVAILABLE', 'cloud_unreachable'),
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed', reason: 'cloud-unreachable' },
    },
    {
      state: 'loses its connection before the cloud answers the text read',
      lookup: NO_ASSET,
      next: () => localState(504, 'GATEWAY_TIMEOUT', 'outcome_unknown'),
      reads: 2,
      result: { status: 'failed', reason: 'cloud-unreachable' },
    },
    {
      state: 'cannot be looked up because the background process is not running',
      lookup: () => {
        throw publicApiCallNotSent(new Error('not sent'));
      },
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed' },
    },
    {
      state: 'has no download link because the cloud cannot make one',
      lookup: () => refusal(503, 'ASSET_LINK_UNAVAILABLE'),
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed', reason: 'cloud-unavailable' },
    },
    {
      state: 'is blocked by a firewall',
      lookup: () =>
        new Response('<html>Blocked by policy</html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed' },
    },
    {
      state: 'is requested after signing out',
      lookup: () => localState(401, 'UNAUTHORIZED', 'signed_out'),
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed', reason: 'access-refused' },
    },
    {
      state: 'requires sign-in',
      lookup: () => refusal(401, 'UNAUTHORIZED'),
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed', reason: 'access-refused' },
    },
    {
      state: 'cannot be read as text without permission',
      lookup: NO_ASSET,
      next: () => refusal(403, 'FORBIDDEN'),
      reads: 2,
      result: { status: 'failed', reason: 'access-refused' },
    },
    {
      state: 'has a version that cannot be read without permission',
      lookup: () => assetAnswer('plan.zip'),
      next: () => refusal(403, 'FORBIDDEN'),
      version: VERSION_ID,
      reads: 2,
      result: { status: 'failed', reason: 'access-refused' },
    },
    {
      state: 'is text now, asked for as an earlier version,',
      lookup: NO_ASSET,
      next: () => textAnswer('plan.zip', TEXT),
      version: VERSION_ID,
      reads: 2,
      result: { status: 'failed' },
    },
    {
      state: 'is refused after switching accounts',
      lookup: () =>
        Response.json(
          { code: 'PRINCIPAL_MISMATCH', message: 'Different account.' },
          { status: 409 },
        ),
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed', reason: 'access-refused' },
    },
    {
      state: 'is refused while the brain is busy',
      lookup: () => new Response(null, { status: 429 }),
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed', reason: 'busy' },
    },
    {
      state: 'is in a brain that is hidden or gone',
      lookup: () => notFound('brain', 'unknown-brain'),
      next: () => textAnswer('plan.zip', TEXT),
      reads: 1,
      result: { status: 'failed', reason: 'brain-unavailable' },
    },
  ])('a Cloud file that $state is not saved', async ({ lookup, next, version, reads, result }) => {
    const api = cloudLinkRig((route) => (route.startsWith('/assets/lookup') ? lookup() : next()));
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { cloudLink: api.cloudLink });

    const saved = await rig.save({
      name: 'plan.zip',
      source: { host: 'cloud', path: 'plan.zip', ...(version === undefined ? {} : { version }) },
    });

    expect(saved).toStrictEqual(result);
    expect(api.requests).toHaveLength(reads);
    expect(rig.steps).toEqual(['dialog plan.zip']);
    expect(readdirSync(rig.folder)).toEqual([]);
  });

  test('a missing asset on the version read after a successful lookup stays generic', async () => {
    const api = cloudLinkRig((route) =>
      route.startsWith('/assets/lookup') ? assetAnswer('plan.zip') : NO_ASSET(),
    );
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { cloudLink: api.cloudLink });

    const saved = await rig.save({
      name: 'plan.zip',
      source: { host: 'cloud', path: 'plan.zip', version: VERSION_ID },
    });

    expect(api.requests).toEqual([
      'GET /assets/lookup?path=plan.zip&includeDownloadLink=true',
      `GET /assets/${ASSET_ID}/versions/${VERSION_ID}?includeDownloadLink=true`,
    ]);
    expect(rig.steps).toEqual(['dialog plan.zip']);
    expect(saved).toStrictEqual({ status: 'failed' });
  });

  test.each(['uploading', 'incomplete'])(
    'a Cloud file that is %s fails the save as a link read and reads no bytes',
    async (status) => {
      const api = cloudLinkRig(() =>
        Response.json(
          assetItem('plan.zip', {
            status,
            contentType: null,
            etag: null,
            link: null,
            expiresAt: null,
          }),
        ),
      );
      const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { cloudLink: api.cloudLink });
      writeFileSync(join(rig.folder, 'chosen.zip'), 'the earlier file');

      const result = await rig.save({
        name: 'plan.zip',
        source: { host: 'cloud', path: 'plan.zip' },
      });

      expect(result).toEqual({ status: 'failed' });
      expect(rig.steps).toEqual(['dialog plan.zip']);
      expect(readFileSync(join(rig.folder, 'chosen.zip'), 'utf8')).toBe('the earlier file');
      expect(rig.warnings).toContainEqual(
        expect.objectContaining({
          event: 'desktop-save-file-failed',
          phase: 'link-read',
          host: 'cloud',
        }),
      );
    },
  );

  test.each([
    { case: 'file lookup', refused: '/assets/lookup', reads: 1, phase: 'file-lookup' },
    {
      case: 'version read',
      refused: `/assets/${ASSET_ID}/versions`,
      reads: 2,
      phase: 'link-read',
    },
  ])(
    'a refused $case of an earlier version fails the save in phase $phase with its status and reads no bytes',
    async ({ refused, reads, phase }) => {
      const api = cloudLinkRig((route) =>
        route.startsWith(refused)
          ? Response.json(
              { code: 'NOT_FOUND', status: 404, message: 'No such file.', defined: false },
              { status: 404 },
            )
          : route.startsWith('/assets/lookup')
            ? assetAnswer('plan.zip')
            : versionAnswer('plan.zip', route),
      );
      const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { cloudLink: api.cloudLink });
      writeFileSync(join(rig.folder, 'chosen.zip'), 'the earlier file');

      const result = await rig.save({
        name: 'plan.zip',
        source: { host: 'cloud', path: 'plan.zip', version: VERSION_ID },
      });

      expect(result).toEqual({ status: 'failed' });
      expect(api.requests).toHaveLength(reads);
      expect(rig.steps).toEqual(['dialog plan.zip']);
      expect(readFileSync(join(rig.folder, 'chosen.zip'), 'utf8')).toBe('the earlier file');
      expect(rig.warnings).toContainEqual(
        expect.objectContaining({
          event: 'desktop-save-file-failed',
          phase,
          host: 'cloud',
          status: 404,
        }),
      );
    },
  );

  test('a version read that gets no answer after the file lookup succeeded is logged as a link read with no status', async () => {
    const api = cloudLinkRig((route) => {
      if (route.startsWith('/assets/lookup')) return assetAnswer('plan.zip');
      throw new TypeError('fetch failed');
    });
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { cloudLink: api.cloudLink });

    const result = await rig.save({
      name: 'plan.zip',
      source: { host: 'cloud', path: 'plan.zip', version: VERSION_ID },
    });

    expect(result).toEqual({ status: 'failed', reason: 'cloud-unreachable' });
    expect(api.requests).toHaveLength(2);
    expect(rig.warnings).toContainEqual(
      expect.objectContaining({
        event: 'desktop-save-file-failed',
        phase: 'link-read',
        host: 'cloud',
        status: undefined,
      }),
    );
  });

  test.each([
    {
      outcome: 'gets no answer after the file lookup answered 404 is logged with no status',
      text: () => {
        throw new TypeError('fetch failed');
      },
      status: undefined,
      reason: 'cloud-unreachable',
    },
    {
      outcome: 'is refused is logged with its own status',
      text: () => new Response('busy', { status: 503 }),
      status: 503,
      reason: 'cloud-unavailable',
    },
  ])('a text read that $outcome', async ({ text, status, reason }) => {
    const api = cloudLinkRig((route) => (route.startsWith('/assets/lookup') ? NO_ASSET() : text()));
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { cloudLink: api.cloudLink });

    const result = await rig.save({
      name: 'report.csv',
      source: { host: 'cloud', path: 'report.csv' },
    });

    expect(result).toEqual({ status: 'failed', reason });
    expect(api.requests).toHaveLength(2);
    expect(rig.warnings).toContainEqual(
      expect.objectContaining({
        event: 'desktop-save-file-failed',
        phase: 'link-read',
        host: 'cloud',
        status,
      }),
    );
  });

  test('a sender outside the window main frame is refused before the save dialog', async () => {
    const rig = saveRig({ host: 'device', origin: LOCAL_ORIGIN });
    const request = {
      name: 'plan.zip',
      source: { host: 'device', address: `${LOCAL_ORIGIN}/plan.zip` },
    };

    expect(await rig.save(request, sender(2))).toEqual({ status: 'failed' });
    expect(rig.steps).toEqual([]);
    expect(rig.warnings).toContainEqual({
      event: 'desktop-save-file-failed',
      phase: 'sender',
      host: 'unknown',
    });
  });

  test('a malformed save request is reported before the dialog opens', async () => {
    const rig = saveRig({ host: 'device', origin: LOCAL_ORIGIN });

    expect(
      await rig.save({ source: { host: 'device', address: `${LOCAL_ORIGIN}/plan.zip` } }),
    ).toEqual({ status: 'failed' });
    expect(rig.steps).toEqual([]);
    expect(rig.warnings).toContainEqual({
      event: 'desktop-save-file-failed',
      phase: 'request',
      host: 'unknown',
    });
  });

  test('a failed save dialog returns a logged failure without reading the file', async () => {
    const rig = saveRig(
      { host: 'device', origin: LOCAL_ORIGIN },
      {
        choose: async () => {
          throw new Error('the system dialog failed');
        },
      },
    );

    expect(
      await rig.save({
        name: 'plan.zip',
        source: { host: 'device', address: `${LOCAL_ORIGIN}/plan.zip` },
      }),
    ).toEqual({ status: 'failed' });
    expect(rig.steps).toEqual(['dialog plan.zip']);
    expect(rig.warnings).toContainEqual({
      event: 'desktop-save-file-failed',
      phase: 'dialog',
      host: 'device',
      errName: 'Error',
    });
  });

  test('a cancelled dialog reads nothing and saves nothing', async () => {
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN });
    rig.cancelDialog();

    const result = await rig.save({ name: 'a.zip', source: { host: 'cloud', path: 'a.zip' } });

    expect(result).toEqual({ status: 'cancelled' });
    expect(rig.steps).toEqual(['dialog a.zip']);
    expect(readdirSync(rig.folder)).toEqual([]);
  });

  test('one failed save leaves the other save to the same destination intact', async () => {
    const first = heldBody();
    const second = heldBody();
    const answers = [first.response, second.response];
    const rig = saveRig(
      { host: 'device', origin: LOCAL_ORIGIN },
      {
        answer: () => answers.shift() ?? expect.unreachable('only two files are requested'),
      },
    );
    const request = {
      name: 'plan.zip',
      source: { host: 'device', address: `${LOCAL_ORIGIN}/plan.zip` },
    } satisfies SaveFileRequest;
    const bytes = new TextEncoder();
    const firstSave = rig.save(request);
    let secondSave: Promise<unknown> | undefined;

    try {
      await first.writer.write(bytes.encode('first'));
      await expect.poll(() => partialContents(rig.folder)).toContain('first');

      secondSave = rig.save(request);
      await second.writer.write(bytes.encode('second'));
      await expect.poll(() => partialContents(rig.folder)).toContain('second');
      await second.writer.abort(new Error('the second transfer broke'));

      expect(await secondSave).toEqual({ status: 'failed' });
      expect(partialContents(rig.folder)).toEqual(['first']);
      await first.writer.close();
      expect(await firstSave).toEqual({ status: 'saved' });
      expect(readFileSync(join(rig.folder, 'chosen.zip'), 'utf8')).toBe('first');
      expect(readdirSync(rig.folder)).toEqual(['chosen.zip']);
    } finally {
      await Promise.allSettled([first.writer.abort(), second.writer.abort()]);
      await Promise.allSettled([firstSave, secondSave]);
    }
  });

  test.each([
    {
      case: 'an address on another origin than the shown brain server',
      shown: { host: 'device', origin: LOCAL_ORIGIN } as const,
      source: { host: 'device', address: 'http://127.0.0.1:9999/docs/report.docx' } as const,
    },
    {
      case: 'a Cloud file asked by a window showing a brain on this computer',
      shown: { host: 'device', origin: LOCAL_ORIGIN } as const,
      source: { host: 'cloud', path: 'report.docx' } as const,
    },
    {
      case: 'an address asked by a window showing a Cloud brain',
      shown: { host: 'cloud', brain: CLOUD_BRAIN } as const,
      source: { host: 'device', address: `${LOCAL_ORIGIN}/docs/report.docx` } as const,
    },
    {
      case: 'a window that shows no brain',
      shown: null,
      source: { host: 'cloud', path: 'a.zip' } as const,
    },
  ])('refuses $case before any dialog opens', async ({ shown, source }) => {
    const rig = saveRig(shown);

    await expect(rig.save({ name: 'report.docx', source })).resolves.toEqual({
      status: 'failed',
    });
    expect(rig.steps).toEqual([]);
  });

  test.each([
    { status: 404, expected: { status: 'failed' } },
    { status: 403, expected: { status: 'failed', reason: 'link-refused' } },
    { status: 503, expected: { status: 'failed', reason: 'cloud-unavailable' } },
  ])('a $status response preserves the chosen file', async ({ status, expected }) => {
    const rig = saveRig(
      { host: 'cloud', brain: CLOUD_BRAIN },
      {
        answer: () => new Response('gone', { status }),
      },
    );
    writeFileSync(join(rig.folder, 'chosen.zip'), 'the earlier file');

    const result = await rig.save({
      name: 'gone.zip',
      source: { host: 'cloud', path: 'gone.zip' },
    });

    expect(result).toEqual(expected);
    expect(readdirSync(rig.folder)).toEqual(['chosen.zip']);
    expect(readFileSync(join(rig.folder, 'chosen.zip'), 'utf8')).toBe('the earlier file');
    expect(rig.warnings).toEqual([
      { event: 'desktop-save-file-failed', phase: 'file-read', host: 'cloud', status },
    ]);
  });

  test.each([
    'net::ERR_INTERNET_DISCONNECTED',
    'net::ERR_NAME_NOT_RESOLVED',
    'net::ERR_CONNECTION_RESET',
  ])('a failed download records the network cause %s', async (errCode) => {
    const rig = saveRig(
      { host: 'cloud', brain: CLOUD_BRAIN },
      { answer: () => Promise.reject(new Error(errCode)) },
    );

    const result = await rig.save({
      name: 'plan.zip',
      source: { host: 'cloud', path: 'plan.zip' },
    });

    expect(result).toEqual({ status: 'failed', reason: 'cloud-unreachable' });
    expect(rig.warnings).toEqual([
      {
        event: 'desktop-save-file-failed',
        phase: 'file-read',
        host: 'cloud',
        errName: 'Error',
        errCode,
      },
    ]);
  });

  test('a file request that never sends headers ends without leaving a partial', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const requested = Promise.withResolvers<AbortSignal>();
    const headers = Promise.withResolvers<Response>();
    const rig = saveRig(
      { host: 'device', origin: LOCAL_ORIGIN },
      {
        answer: (signal) => {
          requested.resolve(signal);
          signal.addEventListener('abort', () => headers.reject(signal.reason), { once: true });
          return headers.promise;
        },
      },
    );
    const save = rig.save({
      name: 'plan.zip',
      source: { host: 'device', address: `${LOCAL_ORIGIN}/plan.zip` },
    });

    try {
      const signal = await requested.promise;
      await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS - 1);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect(await save).toEqual({ status: 'failed' });
      expect(rig.warnings).toContainEqual({
        event: 'desktop-save-file-failed',
        phase: 'file-read',
        host: 'device',
        errName: 'DownloadIdleTimeout',
        errCode: 'ETIMEDOUT',
      });
      expect(readdirSync(rig.folder)).toEqual([]);
    } finally {
      headers.resolve(new Response(BYTES));
      await save;
    }
  });

  test('a progressing transfer can pass the idle interval and is cleaned up when it later stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const requested = Promise.withResolvers<AbortSignal>();
    const controller = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const firstPull = Promise.withResolvers<void>();
    const secondPull = Promise.withResolvers<void>();
    const stalledPull = Promise.withResolvers<void>();
    const pulls = [firstPull, secondPull, stalledPull];
    const response = new Response(
      new ReadableStream<Uint8Array>(
        {
          start: controller.resolve,
          pull: () => pulls.shift()?.resolve(),
        },
        { highWaterMark: 0 },
      ),
    );
    const rig = saveRig(
      { host: 'device', origin: LOCAL_ORIGIN },
      {
        answer: (signal) => {
          requested.resolve(signal);
          return response;
        },
      },
    );
    const save = rig.save({
      name: 'plan.zip',
      source: { host: 'device', address: `${LOCAL_ORIGIN}/plan.zip` },
    });
    const body = await controller.promise;

    try {
      const signal = await requested.promise;
      await firstPull.promise;
      await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS - 1);
      body.enqueue(new TextEncoder().encode('first'));
      await secondPull.promise;
      await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS - 1);
      expect(signal.aborted).toBe(false);
      body.enqueue(new TextEncoder().encode('second'));
      await stalledPull.promise;
      expect(partialContents(rig.folder)).toEqual(['firstsecond']);

      await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS);
      expect(signal.aborted).toBe(true);
      expect(await save).toEqual({ status: 'failed' });
      expect(rig.warnings).toContainEqual({
        event: 'desktop-save-file-failed',
        phase: 'file-read',
        host: 'device',
        status: 200,
        errName: 'DownloadIdleTimeout',
        errCode: 'ETIMEDOUT',
      });
      expect(readdirSync(rig.folder)).toEqual([]);
    } finally {
      body.error(new Error('test transfer ended'));
      await save;
    }
  });

  test('an interrupted body preserves the chosen file and logs a read failure without file details', async () => {
    const body = heldBody();
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { answer: () => body.response });
    const target = join(rig.folder, 'chosen.zip');
    const name = 'plan.zip';
    const detail = `transfer broke at https://content.example/signed for ${name} at ${target}`;
    writeFileSync(target, 'the earlier file');
    const save = rig.save({ name, source: { host: 'cloud', path: name } });

    try {
      await body.writer.write(new TextEncoder().encode('the partial data'));
      await expect
        .poll(() => [readFileSync(target, 'utf8'), ...partialContents(rig.folder)])
        .toContain('the partial data');
      await body.writer.abort(
        new TypeError(detail, { cause: Object.assign(new Error(detail), { code: 'ECONNRESET' }) }),
      );

      expect(await save).toEqual({ status: 'failed', reason: 'interrupted' });
      expect(readFileSync(target, 'utf8')).toBe('the earlier file');
      expect(readdirSync(rig.folder)).toEqual(['chosen.zip']);
      expect(rig.warnings).toEqual([
        {
          event: 'desktop-save-file-failed',
          phase: 'file-read',
          host: 'cloud',
          status: 200,
          errName: 'TypeError',
          errCode: 'ECONNRESET',
        },
      ]);
    } finally {
      await body.writer.abort();
      await save;
    }
  });
});

describe.skipIf(process.platform === 'win32')('the permission bits of a saved file', () => {
  const CLOUD_PLAN = {
    name: 'plan.zip',
    source: { host: 'cloud', path: 'plan.zip' },
  } satisfies SaveFileRequest;

  const modeOf = (path: string) => lstatSync(path).mode & 0o777;

  function useUmask(mask: number) {
    const previous = process.umask(mask);
    onTestFinished(() => {
      process.umask(previous);
    });
  }

  test('only the owner can read a download while it arrives', async () => {
    useUmask(0o022);
    const body = heldBody();
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN }, { answer: () => body.response });
    const save = rig.save(CLOUD_PLAN);

    try {
      const bytes = new TextEncoder();
      await body.writer.write(bytes.encode('first'));
      await body.writer.write(bytes.encode('second'));

      expect(partialContents(rig.folder)).toEqual([expect.stringMatching(/^first/u)]);
      expect(readdirSync(rig.folder).map((name) => modeOf(join(rig.folder, name)))).toEqual([
        0o600,
      ]);
      await body.writer.close();
      expect(await save).toEqual({ status: 'saved' });
    } finally {
      await body.writer.abort();
      await save;
    }
  });

  test.for([
    { label: '0600', mode: 0o600 },
    { label: '0640', mode: 0o640 },
    { label: '0444', mode: 0o444 },
    { label: '0775', mode: 0o775 },
  ])(
    'a file with mode $label keeps it when a download replaces it, and the download is marked while its owner can still write to it',
    async ({ mode }) => {
      useUmask(0o022);
      const modesWhenMarked: number[] = [];
      const rig = saveRig(
        { host: 'cloud', brain: CLOUD_BRAIN },
        {
          mark: async (partial) => {
            modesWhenMarked.push(modeOf(partial));
          },
        },
      );
      const target = join(rig.folder, 'chosen.zip');
      writeFileSync(target, 'the earlier file');
      chmodSync(target, mode);

      expect(await rig.save(CLOUD_PLAN)).toEqual({ status: 'saved' });

      expect(new Uint8Array(readFileSync(target))).toEqual(BYTES);
      expect(modeOf(target)).toBe(mode);
      expect(modesWhenMarked).toEqual([0o600]);
      expect(readdirSync(rig.folder)).toEqual(['chosen.zip']);
    },
  );

  test.for([
    { label: '0640', mode: 0o640, savedLabel: '0600', savedMode: 0o600 },
    { label: '0664', mode: 0o664, savedLabel: '0644', savedMode: 0o644 },
  ])(
    'a file with mode $label that belongs to another group is saved with mode $savedLabel, so the group of the new file gets only the access everyone else had',
    async ({ mode, savedMode }, { skip }) => {
      useUmask(0o022);
      const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN });
      const target = join(rig.folder, 'chosen.zip');
      writeFileSync(target, 'the earlier file');
      const { uid, gid } = lstatSync(target);
      const otherGroup = process.getgroups?.().find((group) => group !== gid);
      if (otherGroup !== undefined) chownSync(target, uid, otherGroup);
      skip(lstatSync(target).gid === gid, 'no file here can be given to another group');
      chmodSync(target, mode);

      expect(await rig.save(CLOUD_PLAN)).toEqual({ status: 'saved' });

      expect(new Uint8Array(readFileSync(target))).toEqual(BYTES);
      expect(lstatSync(target).gid).toBe(gid);
      expect(modeOf(target)).toBe(savedMode);
    },
  );

  test.for([
    { label: '022', mask: 0o022, mode: 0o644 },
    { label: '027', mask: 0o027, mode: 0o640 },
  ])(
    'under umask $label, a download saved to a new path has the mode of any new file',
    async ({ mask, mode }) => {
      useUmask(mask);
      const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN });

      expect(await rig.save(CLOUD_PLAN)).toEqual({ status: 'saved' });

      expect(modeOf(join(rig.folder, 'chosen.zip'))).toBe(mode);
      expect(readdirSync(rig.folder)).toEqual(['chosen.zip']);
    },
  );

  test('a download saved over a link replaces the link with a new file and leaves the linked file alone', async () => {
    useUmask(0o022);
    const rig = saveRig({ host: 'cloud', brain: CLOUD_BRAIN });
    const target = join(rig.folder, 'chosen.zip');
    const linked = join(rig.folder, 'linked.zip');
    writeFileSync(linked, 'the linked file');
    chmodSync(linked, 0o600);
    symlinkSync(linked, target);

    expect(await rig.save(CLOUD_PLAN)).toEqual({ status: 'saved' });

    expect(lstatSync(target).isFile()).toBe(true);
    expect(new Uint8Array(readFileSync(target))).toEqual(BYTES);
    expect(modeOf(target)).toBe(0o644);
    expect(readFileSync(linked, 'utf8')).toBe('the linked file');
    expect(modeOf(linked)).toBe(0o600);
  });
});
