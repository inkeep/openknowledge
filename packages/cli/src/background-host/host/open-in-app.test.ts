import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { mintChatGatewayToken } from '@inkeep/openknowledge-core/cloud-token-client';
import {
  readGatewayToken,
  serveCloudTokens,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test, vi } from 'vitest';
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

function createHome() {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('OK_CLOUD_ORIGIN', undefined);
  vi.stubEnv('OK_CLOUD_SIGN_IN_FILE', undefined);
  vi.stubEnv('SWITCHED', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const home = createHostHome();
  onTestFinished(() => home.remove());
  return home;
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
    writeFileSync(join(bin, 'xdg-mime'), '#!/bin/sh\necho openknowledge-cloud.desktop\n', {
      mode: 0o755,
    });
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
    channel: 'cloud',
    bundlePath: null,
    port: 0,
    env: outside,
  });
  if (typeof host === 'string') throw new Error(host);
  onTestFinished(() => host.stop('stop'));
  const open = async (name: string, path?: string, env: NodeJS.ProcessEnv = {}) => {
    let out = '';
    const args = path === undefined ? [] : [path];
    const code = await runBrainCli(['--brain', name, 'open', ...args, '--json'], {
      cwd: home.home,
      home: home.home,
      env: { ...blocked, ...env },
      gateway: true,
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
    const cloud = createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/mcp') {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [], structuredContent: { brains: [{ id, qualifiedName: name }] } },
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
      } else response.writeHead(403).end();
    });
    await new Promise<void>((resolve) => cloud.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => new Promise<void>((resolve) => cloud.close(() => resolve())));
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
  },
);
