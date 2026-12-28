import { AsyncLocalStorage } from 'node:async_hooks';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { mintChatGatewayToken } from '@inkeep/openknowledge-core/cloud-token-client';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import { compile } from '@inkeep/openknowledge-core/desktop-build';
import {
  backgroundHostPaths,
  GATEWAY_OWNER_PROOF_PATH,
  readGatewayToken,
  serveCloudTokens,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { changeLocalAlias } from '@inkeep/openknowledge-local-brain';
import { expect, onTestFinished, test, vi } from 'vitest';
import { admitOssCli } from '../../brain/oss-admission.ts';
import { writeSyncedFolderRegistry } from '../../brain/synced-folder-registry.test-helper.ts';
import {
  BUILT_HELPER_WITH_FAULTS,
  heldRead,
  inProcessHost,
} from '../../brain-checks/brain-checks.test-helper.ts';
import { STAND_IN_ENV } from '../../brain-checks/stand-in-faults.test-helper.ts';
import { runBrainCli } from '../../brain-cli.ts';
import { cloudTestToken } from '../../mcp/brain/cloud-token.test-helper.ts';
import { createHostHome } from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';
import { runBackgroundHost } from './run-host.ts';

function createHome(channel: 'cloud' | 'oss' = 'cloud') {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
  vi.stubEnv('OK_CLOUD_ORIGIN', undefined);
  vi.stubEnv('OK_CLOUD_SIGN_IN_FILE', undefined);
  for (const key of [
    'OK_BRAIN',
    'OK_BRAIN_ID',
    'OK_PROJECT',
    'OK_PROJECT_ID',
    'OK_LOOPBACK_VIA_SANDBOX_PROXY',
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv('SWITCHED', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const home = createHostHome();
  onTestFinished(() => home.remove());
  home.env.OPENKNOWLEDGE_CHANNEL = channel;
  return { ...home, channel, paths: backgroundHostPaths(DESKTOP_PRODUCTS[channel], home.home) };
}

function sandboxHome(home: ReturnType<typeof createHome>, projectId: string) {
  const caller = createHome(home.channel);
  const brains = join(caller.paths.stateRoot, 'brains');
  cpSync(join(home.paths.stateRoot, 'brains'), brains, { recursive: true });
  chmodSync(join(brains, projectId, 'project.sqlite'), 0);
  mkdirSync(caller.paths.runDir, { mode: 0o700 });
  cpSync(home.paths.tokenPath, caller.paths.tokenPath);
  const discovery = JSON.parse(readFileSync(home.paths.discoveryPath, 'utf8'));
  writeFileSync(
    caller.paths.discoveryPath,
    JSON.stringify({
      ...discovery,
      tokenPath: caller.paths.tokenPath,
      controlSocket: backgroundHostPaths(DESKTOP_PRODUCTS[home.channel], caller.home, 'win32')
        .controlSocketPath,
    }),
    { mode: 0o600 },
  );
  return caller;
}

function windowsChat(home: ReturnType<typeof createHome>) {
  writeFileSync(join(home.home, 'blocked', 'rundll32.exe'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (!platform) throw new Error('Missing platform');
  const caller = new AsyncLocalStorage<boolean>();
  Object.defineProperty(process, 'platform', {
    get: () => (caller.getStore() ? 'win32' : 'linux'),
  });
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', platform);
    caller.disable();
  });
  return <T>(run: () => Promise<T>) => caller.run(true, run);
}

async function start(
  kind: 'app' | 'cli',
  home = createHome(),
  helperFaults: Readonly<Record<string, string>> = {},
) {
  const receipt = join(home.home, 'opened');
  const launcher = (name: string, script: string) => {
    const bin = join(home.home, name);
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'xdg-mime'),
      `#!/bin/sh\necho openknowledge-${home.channel}.desktop\n`,
      {
        mode: 0o755,
      },
    );
    writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return { ...home.env, PATH: `${bin}:${process.env.PATH}`, RECEIPT: receipt };
  };
  const blocked = launcher('blocked', '[ -z "$SWITCHED" ] || touch "$SWITCHED"; exit 1');
  const outside = { ...launcher('outside', 'echo "$1" >> "$RECEIPT"'), ...helperFaults };
  const host = await runBackgroundHost({
    ...inProcessHost(home.home),
    brainCheckHelper: BUILT_HELPER_WITH_FAULTS,
    kind,
    trigger: kind,
    home: home.home,
    channel: home.channel,
    bundlePath: null,
    port: 0,
    env: outside,
  });
  if (typeof host === 'string') throw new Error(host);
  onTestFinished(() => host.stop('stop'));
  const open = async (
    name: string | undefined,
    path?: string,
    env: NodeJS.ProcessEnv = {},
    cwd = home.home,
    caller = home,
    admission?: 'resolved' | 'unresolved',
  ) => {
    let out = '';
    const args = path === undefined ? [] : [path];
    const selection = name === undefined ? [] : ['--brain', name];
    const code = await runBrainCli([...selection, 'open', ...args, '--json'], {
      cwd,
      home: caller.home,
      env: { ...blocked, ...env },
      gateway: true,
      admission,
      installKind: 'app',
      io: {
        out: (line) => {
          out += line;
        },
        err: (line) => {
          throw new Error(line);
        },
      },
    });
    return { code, result: JSON.parse(out) };
  };
  const post = async (body: object, accountId?: string) => {
    const token = readGatewayToken(host.paths.tokenPath);
    if (!token) throw new Error('Missing host token');
    const bearer =
      accountId === undefined
        ? token
        : mintChatGatewayToken(token, { threadId: 'chat', accountId });
    const response = await fetch(`${host.url}/_ok/open`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
    return response.status;
  };
  const expectOpened = (links: readonly string[]) =>
    expect
      .poll(() => readFileSync(receipt, 'utf8').trim().split('\n'), { timeout: 5_000 })
      .toEqual(links);
  return { post, home, expectOpened, open, outside };
}

test.runIf(process.platform === 'linux')(
  'a blocked launcher hands only pages and brains to the running host',
  async () => {
    const { post, home, expectOpened, open, outside } = await start('app');
    const page = 'Re: notes/A & B.mdx';
    const brain = await createLocalFolderBrain('orchard', {
      stateRoot: home.paths.stateRoot,
      files: { [page]: '# Harvest' },
    });
    expect(await open('this-device/orchard', page)).toEqual({
      code: 0,
      result: { opened: true, brain: 'this-device/orchard', kind: 'doc', path: page },
    });
    expect(await open('this-device/orchard')).toEqual({
      code: 0,
      result: { opened: true, brain: 'this-device/orchard' },
    });
    expect(await open('this-device/orchard', 'notes.md/')).toMatchObject({
      code: 69,
      result: { error: { code: 'open-failed' } },
    });
    const target = {
      id: brain.projectId,
      target: brain.contentRoot,
      deadline: Date.now() + 10_000,
    };
    for (const invalid of [
      { ...target, path: '../private.md' },
      { ...target, path: '/outside.md' },
      { ...target, path: 'notes/file.pdf' },
      { ...target, path: 'https://example.org/file.md' },
      { ...target, target: home.home },
      { ...target, id: 'other' },
      { id: brain.projectId, deadline: target.deadline },
      { target: brain.contentRoot, deadline: target.deadline },
      { ...target, id: `../brains/${brain.projectId}` },
      { ...target, url: 'file:///tmp/a' },
      { ...target, deadline: 0 },
    ]) {
      expect(await post(invalid), JSON.stringify(invalid)).toBe(403);
    }
    const link = `openknowledge-cloud://open?brain=${encodeURIComponent(brain.contentRoot)}`;
    await expectOpened([`${link}&path=Re%3A+notes%2FA+%26+B.mdx`, link]);
    outside.PATH = home.home;
    expect(await open('this-device/orchard', page)).toMatchObject({
      code: 69,
      result: { error: { code: 'open-failed' } },
    });
  },
);

test.runIf(process.platform === 'linux')(
  'a brain opens while the folder of another brain does not answer',
  async () => {
    const home = createHome();
    const brains = [
      await createLocalFolderBrain('meadow', { stateRoot: home.paths.stateRoot }),
      await createLocalFolderBrain('orchard', { stateRoot: home.paths.stateRoot }),
    ];
    const [stuck, healthy] = brains.toSorted((a, b) => (a.projectId < b.projectId ? -1 : 1));
    if (!stuck || !healthy) throw new Error('Missing brain');
    const read = await heldRead(home.home);
    onTestFinished(() => read.answerEveryRead());
    const starting = start('app', home, {
      [STAND_IN_ENV.name]: stuck.projectId,
      [STAND_IN_ENV.kind]: 'entry',
      [STAND_IN_ENV.hold]: read.path,
    });
    (await read.engaged()).release();
    const { post, expectOpened } = await starting;
    const { projectId: id, contentRoot: target } = healthy;
    expect(await post({ id, target, deadline: Date.now() + 10_000 })).toBe(204);
    await expectOpened([`openknowledge-cloud://open?brain=${encodeURIComponent(target)}`]);
  },
);

test.runIf(process.platform === 'linux')(
  'the host opens a Cloud brain only for an account that may open it',
  async () => {
    const { post, home, expectOpened, open } = await start('cli');
    const switched = join(home.home, 'switched');
    const signInFile = join(home.home, 'chat-sign-in.json');
    writeFileSync(signInFile, JSON.stringify({ accountId: 'reader' }), { mode: 0o600 });
    const inChat = { OK_CLOUD_SIGN_IN_FILE: signInFile };
    const id = '1cbe628a-1f8f-40f8-b20b-c8ab656f3066';
    const name = 'studio/sketches';
    let allowed = true;
    let stall = false;
    let stalled = 0;
    const cloud = createServer((request, response) => {
      if (stall) {
        stalled++;
        return;
      }
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/mcp') {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              content: [],
              structuredContent: { brains: [{ id, name: 'sketches', qualifiedName: name }] },
            },
          }),
        );
      } else if (request.url === `/v1/brains/${id}` && allowed) {
        response.end(
          JSON.stringify({
            id,
            alias: 'sketches',
            name: 'Sketches',
            workspaceAlias: 'studio',
            workspaceStanding: 'guest',
            kind: 'cloud',
          }),
        );
      } else if (request.url === '/v1/brains/sketches') {
        response.writeHead(404).end(
          JSON.stringify({
            defined: true,
            code: 'NOT_FOUND',
            status: 404,
            message: 'Missing',
            data: { resource: 'brain' },
          }),
        );
      } else response.writeHead(403).end();
    });
    await new Promise<void>((resolve) => cloud.listen(0, '127.0.0.1', resolve));
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          cloud.close(() => resolve());
          cloud.closeAllConnections();
        }),
    );
    const address = cloud.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const origin = `http://127.0.0.1:${address.port}`;
    writeFederatedMcpPointer(home.home, {
      resource: `${origin}/mcp`,
      issuer: origin,
      keyringService: 'test',
    });
    const tokens = await serveCloudTokens(home.home, async () => {
      const accountId = existsSync(switched) ? 'other' : 'reader';
      return {
        token: cloudTestToken(accountId),
        accountId,
        expiresAt: Date.now() + 600_000,
      };
    });
    onTestFinished(() => new Promise<void>((resolve) => tokens.close(() => resolve())));
    expect(await open(name, 'Plan.md')).toEqual({
      code: 0,
      result: { opened: true, brain: name, kind: 'doc', path: 'Plan.md' },
    });
    expect(await open(name, undefined, inChat)).toEqual({
      code: 0,
      result: { opened: true, brain: name },
    });
    expect(await open(name, undefined, { ...inChat, SWITCHED: switched })).toMatchObject({
      code: 69,
      result: { error: { code: 'open-failed' } },
    });
    rmSync(switched);
    const target = {
      id: `cloud:${name}`,
      target: `${origin}/brains/${id}`,
      deadline: Date.now() + 10_000,
    };
    expect(await post({ ...target, target: `https://other.example/brains/${id}` })).toBe(403);
    expect(await post(target, 'reader')).toBe(204);
    expect(await post(target, 'other')).toBe(403);
    allowed = false;
    expect(await open(name, 'Plan.md')).toMatchObject({
      code: 69,
      result: { error: { code: 'open-failed' } },
    });
    const link = `openknowledge-cloud://open?brain=${encodeURIComponent(`${origin}/brains/${id}`)}`;
    await expectOpened([`${link}&path=Plan.md`, link, link]);
    if (process.getuid?.() === 0) return;
    allowed = true;
    const local = await createLocalFolderBrain('sketches', { stateRoot: home.paths.stateRoot });
    const caller = sandboxHome(home, local.projectId);
    writeFileSync(
      signInFile,
      JSON.stringify({
        accountId: 'reader',
        resource: `${origin}/mcp`,
        token: cloudTestToken('reader'),
        expiresAt: Date.now() + 600_000,
      }),
    );
    const inWindows = windowsChat(home);
    const chat = { OK_LOOPBACK_VIA_SANDBOX_PROXY: 'codex', ...inChat };
    const fromChat = (
      name?: string,
      path?: string,
      env: NodeJS.ProcessEnv = {},
      cwd = caller.home,
    ) => inWindows(() => open(name, path, { ...chat, ...env }, cwd, caller));
    expect(await fromChat(name, 'Plan.md')).toEqual({
      code: 0,
      result: { opened: true, brain: name, kind: 'doc', path: 'Plan.md' },
    });
    expect(await fromChat(undefined, undefined, { OK_BRAIN_ID: id })).toMatchObject({
      code: 0,
      result: { opened: true, brain: name },
    });
    const synced = join(home.home, 'synced');
    mkdirSync(synced);
    writeSyncedFolderRegistry(home.paths.stateRoot, [
      { folder: synced, projectUrl: target.target },
    ]);
    expect(await fromChat(undefined, 'Plan.md', {}, synced)).toMatchObject({
      code: 0,
      result: { opened: true, brain: name },
    });

    expect
      .soft(await fromChat('sketches'))
      .toMatchObject({ code: 64, result: { error: { code: 'ambiguous-brain' } } });
    await changeLocalAlias({
      projectsRoot: join(home.paths.stateRoot, 'brains'),
      projectId: local.projectId,
      alias: 'drawing',
    });
    await expect
      .poll(() => fromChat('sketches'), { timeout: 5000 })
      .toMatchObject({
        code: 0,
        result: { opened: true, brain: name },
      });
    const links = [
      `${link}&path=Plan.md`,
      link,
      link,
      `${link}&path=Plan.md`,
      link,
      `${link}&path=Plan.md`,
      link,
    ];
    await expectOpened(links);
    writeFileSync(switched, '');
    expect(await fromChat(name, 'Plan.md')).toMatchObject({
      code: 69,
      result: { error: { code: 'cloud-token-unavailable' } },
    });
    rmSync(switched);
    allowed = false;
    expect(await fromChat(name, 'Plan.md')).toMatchObject({
      code: 69,
      result: { error: { code: 'api-blocked' } },
    });
    stall = true;
    for (const result of [
      await fromChat(undefined, 'note.md', { OK_BRAIN_ID: local.projectId }),
      await fromChat(local.projectId, 'note.md'),
      await fromChat(undefined, 'note.md', {}, local.contentRoot),
    ])
      expect(result).toMatchObject({
        code: 0,
        result: { opened: true, brain: 'this-device/drawing' },
      });
    expect(stalled).toBe(0);
    const page = `openknowledge-cloud://open?brain=${encodeURIComponent(local.contentRoot)}&path=note.md`;
    await expectOpened([...links, page, page, page]);
  },
);

test.runIf(process.platform === 'linux' && process.getuid?.() !== 0)(
  'a Windows Codex chat opens a pinned page through the app when SQLite cannot open the database',
  async () => {
    const { home, expectOpened, open } = await start('app');
    const brain = await createLocalFolderBrain('orchard', {
      stateRoot: home.paths.stateRoot,
      files: { 'Harvest.md': '# Harvest' },
    });
    const caller = sandboxHome(home, brain.projectId);
    const inWindows = windowsChat(home);
    const run = async (args: string[], pin: string | undefined, cwd = caller.home) => {
      let out = '';
      let err = '';
      const code = await inWindows(() =>
        runBrainCli(args, {
          cwd,
          home: caller.home,
          env: {
            ...caller.env,
            PATH: join(home.home, 'blocked'),
            OK_BRAIN_ID: pin,
            OK_LOOPBACK_VIA_SANDBOX_PROXY: 'codex',
          },
          gateway: true,
          io: {
            out: (line) => {
              out += line;
            },
            err: (line) => {
              err += line;
            },
          },
        }),
      );
      return { code, out, err };
    };
    const chat = {
      OK_LOOPBACK_VIA_SANDBOX_PROXY: 'codex',
      OK_BRAIN: 'orchard',
      OK_BRAIN_ID: 'different',
    };
    expect(
      await inWindows(() => open(undefined, 'Harvest.md', chat, caller.home, caller)),
    ).toMatchObject({ code: 0, result: { opened: true, brain: 'this-device/orchard' } });
    expect(
      await inWindows(() => open('this-device/absent', 'Harvest.md', chat, caller.home, caller)),
    ).toMatchObject({
      code: 64,
      result: {
        error: { code: 'unknown-brain', message: expect.stringContaining('this-device/absent') },
      },
    });
    expect(await run(['open'], 'different')).toMatchObject({
      code: 64,
      err: expect.stringContaining('names no reachable brain'),
    });
    expect.soft(await run(['open', 'Harvest.md'], undefined)).toMatchObject({
      code: 64,
      out: '',
      err: expect.stringContaining('Choose a brain with --brain'),
    });
    expect.soft(await run(['open'], undefined)).toMatchObject({
      code: 69,
      out: '',
      err: expect.stringContaining('open it from your applications'),
    });
    const opened = {
      code: 0,
      out: 'Opened this-device/orchard in OpenKnowledge Cloud.\n',
      err: '',
    };
    expect(await run(['open', '--brain', 'orchard'], 'different')).toEqual(opened);
    expect(await run(['--brain', 'this-device/orchard', 'open'], 'different')).toEqual(opened);
    expect(await run(['open'], undefined, brain.contentRoot)).toEqual(opened);
    expect(await run(['open', '--brain', brain.projectId], 'different')).toEqual(opened);
    expect(await run(['open', 'Harvest.md'], brain.projectId)).toMatchObject({
      code: 0,
      out: 'Opened Harvest.md in OpenKnowledge Cloud.\n',
    });
    const link = `openknowledge-cloud://open?brain=${encodeURIComponent(brain.contentRoot)}`;
    expect(await run(['open', 'files/'], brain.projectId)).toMatchObject({ code: 69, out: '' });
    expect(await run(['open', 'notes.pdf'], brain.projectId)).toMatchObject({ code: 69, out: '' });
    await expectOpened([
      `${link}&path=Harvest.md`,
      link,
      link,
      link,
      link,
      `${link}&path=Harvest.md`,
    ]);
    expect(
      await inWindows(() => open('this-device/orchard', 'Harvest.md', {}, caller.home, caller)),
    ).toMatchObject({ code: 64, result: { error: { code: 'unknown-brain' } } });
    rmSync(caller.paths.discoveryPath);
    expect(await run(['open', 'Harvest.md'], brain.projectId)).toMatchObject({
      code: 69,
      out: '',
      err: expect.stringContaining("didn't answer"),
    });
  },
);

test.runIf(process.platform === 'linux' && process.getuid?.() !== 0)(
  'a Windows chat distinguishes a failed launch, an older app, a blocked connection and a timeout',
  async () => {
    const { home, open, outside } = await start('app');
    const brain = await createLocalFolderBrain('orchard', { stateRoot: home.paths.stateRoot });
    const caller = sandboxHome(home, brain.projectId);
    const inWindows = windowsChat(home);
    const chat = { OK_LOOPBACK_VIA_SANDBOX_PROXY: 'codex', OK_AGENT_NAME: 'codex' };
    const ask = () => inWindows(() => open(brain.projectId, 'note.md', chat, caller.home, caller));
    outside.PATH = home.home;
    expect.soft(await ask()).toMatchObject({
      code: 69,
      result: {
        error: { code: 'open-failed', message: expect.stringContaining('could not be opened') },
      },
    });
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = new AbortController();
    const timers = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => (ms > 10_000 && ms <= 20_000 ? deadline.signal : timeout(ms)));
    const send = globalThis.fetch;
    let mode: 'older' | 'blocked' | 'silent' = 'older';
    const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (!(url instanceof URL && url.pathname === '/_ok/open')) return send(url, init);
      if (mode === 'older') return new Response(null, { status: 403 });
      if (mode === 'blocked') throw Object.assign(new Error('Denied'), { code: 'EPERM' });
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        deadline.abort();
      });
    });
    onTestFinished(() => {
      network.mockRestore();
      timers.mockRestore();
    });
    const unanswered = {
      code: 69,
      result: { error: { code: 'open-failed', message: expect.stringContaining("didn't answer") } },
    };
    expect.soft(await ask()).toMatchObject(unanswered);
    mode = 'blocked';
    expect.soft(await ask()).toMatchObject({
      code: 69,
      result: {
        error: { code: 'local-connection-blocked', message: expect.stringContaining('If Codex') },
      },
    });
    mode = 'silent';
    expect(await ask()).toMatchObject(unanswered);
    expect(deadline.signal.aborted).toBe(true);
  },
);

test.runIf(process.platform === 'linux' && process.getuid?.() !== 0)(
  'a device-only OSS app opens an explicit brain ID after slow Windows Codex probes',
  async () => {
    const home = createHome('oss');
    const main = join(home.home, 'packages/desktop/out/main');
    mkdirSync(main, { recursive: true });
    const build = compile('self', {
      command: 'serve',
      purpose: 'local',
      sourceVersion: '0.0.0-unknown',
      buildId: 'a'.repeat(64),
    });
    if (build.kind !== 'checked') throw new Error(build.message);
    writeFileSync(join(main, 'desktop-build.json'), build.bytes);
    const previous = process.argv;
    const entry = join(home.home, 'packages/cli/dist/cli.mjs');
    process.argv = [process.execPath, entry];
    onTestFinished(() => {
      process.argv = previous;
    });
    const brain = await createLocalFolderBrain('orchard', {
      stateRoot: home.paths.stateRoot,
      home: home.home,
    });
    const { expectOpened, open } = await start('app', home);
    const caller = sandboxHome(home, brain.projectId);
    const inWindows = windowsChat(home);
    const env: NodeJS.ProcessEnv = { ...caller.env, OK_LOOPBACK_VIA_SANDBOX_PROXY: 'codex' };
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadlines = new Map<AbortSignal, number>();
    const timers = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const signal = timeout(ms);
      deadlines.set(signal, ms);
      return signal;
    });
    const send = globalThis.fetch;
    const probes: number[] = [];
    const network = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (url instanceof URL && url.pathname === GATEWAY_OWNER_PROOF_PATH && init?.signal) {
        const ms = deadlines.get(init.signal) ?? 0;
        probes.push(ms);
        if (ms <= 1000) return send(url, { ...init, signal: AbortSignal.abort() });
      }
      return send(url, init);
    });
    onTestFinished(() => {
      network.mockRestore();
      timers.mockRestore();
    });
    expect.soft(await inWindows(() => admitOssCli(entry, caller.home, env))).toBe('resolved');
    expect.soft(env.OK_DESKTOP_HOST_DEVICE).toBe('1');
    const answer = await inWindows(() =>
      open(brain.projectId, 'note.md', env, caller.home, caller, 'unresolved'),
    );
    expect.soft(probes.slice(0, 2)).toEqual([4000, 4000]);
    expect.soft(probes[2]).toBeGreaterThan(10000);
    expect(answer).toMatchObject({
      code: 0,
      result: { opened: true, brain: 'this-device/orchard' },
    });
    await expectOpened([
      `openknowledge-oss://open?brain=${encodeURIComponent(brain.contentRoot)}&path=note.md`,
    ]);
  },
);
