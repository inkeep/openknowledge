import { strict as assert } from 'node:assert';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOUD_SIGN_IN_FILE_ENV,
  type CloudTokenResult,
  readCloudSignInFile,
  requestAppAccount,
  requestCloudTokenResult,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { serveCloudTokens } from '@inkeep/openknowledge-core/server';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  createCursorFolderAllowlist,
  createThreadSignIns,
  sweepCursorFolderLease,
  sweepThreadSignIns,
  type ThreadSignInIssue,
  threadSignInPrefix,
  writeCursorSandboxAllowlist,
} from './thread-sign-in.ts';

const RESOURCE = 'https://app.example.com/v1/mcp';
const API_RESOURCE = 'https://app.example.com/v1';
const prefix = threadSignInPrefix('/host');
const cleanups: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of cleanups.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function root() {
  const dir = await mkdtemp(join(tmpdir(), 'ok-sign-in-test-'));
  cleanups.push(dir);
  return dir;
}
function token(value: string): CloudTokenResult {
  return { kind: 'token', token: value, expiresAt: Date.now() + 600_000 };
}
const UNTIL_DEADLINE_MS = 5_000;
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + UNTIL_DEADLINE_MS;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error('condition never held');
    await new Promise((resolve) => setImmediate(resolve));
  }
}
const savedRecord = async (path: string): Promise<unknown> =>
  JSON.parse(await readFile(path, 'utf8'));
const gone = (path: string) =>
  stat(path).then(
    () => false,
    (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
  );

test.skipIf(process.platform === 'win32')(
  'each chat gets a private sign-in file the CLI accepts, removed when the chat ends',
  async () => {
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: async () => token('t'),
    });
    expect(signIns.wholeHosts).toEqual(['app.example.com', 'localhost', '127.0.0.1']);
    const env = await signIns.threadEnv('thread-1');
    const path = env[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    expect(readCloudSignInFile(path, RESOURCE)).toMatchObject({ token: 't' });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await signIns.end('thread-1');
    expect(await gone(path)).toBe(true);
  },
);

test.skipIf(process.platform === 'win32')(
  'the file is rewritten a minute before expiry, a failed fetch is retried, and nothing is fetched after the chat ends',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const results = [token('first'), { kind: 'timeout' } as const, token('second')];
    let calls = 0;
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: async () => results[Math.min(calls++, results.length - 1)] as CloudTokenResult,
    });
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(538_000);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(4_000);
    await until(() => calls === 2);
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => readCloudSignInFile(path, RESOURCE)?.token === 'second');
    await signIns.end('thread-1');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(calls).toBe(3);
    expect(await gone(path)).toBe(true);
  },
);

function accountToken(value: string, accountId: string): CloudTokenResult {
  return { kind: 'token', token: value, expiresAt: Date.now() + 600_000, accountId };
}

test.skipIf(process.platform === 'win32')(
  'a refresh for the account the chat was signed in with rewrites its file',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const results = [accountToken('first', 'account-a'), accountToken('second', 'account-a')];
    let calls = 0;
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: async () => results[Math.min(calls++, results.length - 1)] as CloudTokenResult,
    });
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    expect(readCloudSignInFile(path, RESOURCE)?.token).toBe('first');
    await vi.advanceTimersByTimeAsync(542_000);
    await until(() => readCloudSignInFile(path, RESOURCE)?.token === 'second');
    await signIns.end('thread-1');
  },
);

test.skipIf(process.platform === 'win32')(
  "a refresh that answers for another signed-in account drops the token from the chat file and keeps the chat's account",
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const results = [accountToken('first', 'account-a'), accountToken('other', 'account-b')];
    let calls = 0;
    const issues: ThreadSignInIssue[] = [];
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: async () => results[Math.min(calls++, results.length - 1)] as CloudTokenResult,
      onIssue: (issue) => issues.push(issue),
    });
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    expect(readCloudSignInFile(path, RESOURCE)?.token).toBe('first');
    await vi.advanceTimersByTimeAsync(542_000);
    await until(() => calls === 2 && issues.length === 1);
    expect(readCloudSignInFile(path, RESOURCE)).toBeUndefined();
    expect(await savedRecord(path)).toEqual({ resource: RESOURCE, accountId: 'account-a' });
    expect(issues.map(({ threadId, kind }) => ({ threadId, kind }))).toEqual([
      { threadId: 'thread-1', kind: 'signed-out' },
    ]);
    await signIns.end('thread-1');
  },
);

test.skipIf(process.platform === 'win32')(
  'a failing fetch is logged once per outcome, and signing out removes the file',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const results: CloudTokenResult[] = [
      { kind: 'timeout' },
      { kind: 'timeout' },
      token('t'),
      { kind: 'signed-out' },
    ];
    let calls = 0;
    const issues: ThreadSignInIssue[] = [];
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: async () => results[Math.min(calls++, results.length - 1)] as CloudTokenResult,
      onIssue: (issue) => issues.push(issue),
    });
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => calls === 2);
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => readCloudSignInFile(path, RESOURCE) !== undefined && vi.getTimerCount() > 0);
    await vi.advanceTimersByTimeAsync(600_000);
    await until(() => issues.length === 2);
    expect(await gone(path)).toBe(true);
    expect(issues.map(({ threadId, kind }) => ({ threadId, kind }))).toEqual([
      { threadId: 'thread-1', kind: 'timeout' },
      { threadId: 'thread-1', kind: 'signed-out' },
    ]);
    await signIns.end('thread-1');
  },
);

test('a chat that ends while it is launching leaves no folder and fetches nothing', async () => {
  const dir = await root();
  const requestToken = vi.fn(async () => token('t'));
  const signIns = createThreadSignIns(() => RESOURCE, { prefix, root: dir, requestToken });
  const launch = signIns.threadEnv('thread-1');
  await signIns.end('thread-1');
  await launch;
  expect(requestToken).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});

test.skipIf(process.platform === 'win32')(
  'a slow token fetch does not hold up the launch, and the file appears when the token arrives',
  async () => {
    let deliver: (result: CloudTokenResult) => void = () => {};
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      launchWaitMs: 10,
      requestToken: () => new Promise((resolve) => (deliver = resolve)),
    });
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    expect(readCloudSignInFile(path, RESOURCE)).toBeUndefined();
    deliver(token('late'));
    await until(() => readCloudSignInFile(path, RESOURCE)?.token === 'late');
    await signIns.end('thread-1');
  },
);

test('a Windows chat with no Cloud sign-in can still reach the app on this computer, with no file written', async () => {
  const dir = await root();
  const requestToken = vi.fn(async () => token('t'));
  const signIns = createThreadSignIns(() => undefined, {
    prefix,
    root: dir,
    requestToken,
    platform: 'win32',
  });
  expect(signIns.wholeHosts).toEqual(['localhost', '127.0.0.1']);
  expect(await signIns.threadEnv('thread-1')).toEqual({});
  await signIns.end('thread-1');
  expect(requestToken).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});

test('folders a previous run left behind are removed, and other folders are kept', async () => {
  const dir = await root();
  await mkdir(join(dir, `${prefix}stale`));
  await mkdir(join(dir, `${threadSignInPrefix('/other-host')}live`));
  await mkdir(join(dir, 'unrelated'));
  await sweepThreadSignIns(prefix, dir);
  expect((await readdir(dir)).sort()).toEqual(
    [`${threadSignInPrefix('/other-host')}live`, 'unrelated'].sort(),
  );
});

test('the Cursor sandbox allowlist names only the given hosts', async () => {
  const dir = await root();
  await writeCursorSandboxAllowlist(dir, ['app.example.com']);
  expect(JSON.parse(await readFile(join(dir, '.cursor', 'sandbox.json'), 'utf8'))).toEqual({
    networkPolicy: { allow: ['app.example.com'] },
  });
});

async function cursorFolder() {
  const folder = await root();
  const state = await root();
  const lease = join(state, 'lease.json');
  const make = () => createCursorFolderAllowlist(folder, lease, ['app.example.com', 'localhost']);
  return { folder, lease, make, file: join(folder, '.cursor', 'sandbox.json') };
}

test('a folder-bound Cursor chat gets the allowlist while any such chat is open, then the folder is left as it was', async () => {
  const { folder, make, file } = await cursorFolder();
  const allowlist = make();
  await allowlist.acquire('thread-1');
  await allowlist.acquire('thread-2');
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
    networkPolicy: { allow: ['app.example.com', 'localhost'] },
  });
  await allowlist.release('thread-1');
  expect(await gone(file)).toBe(false);
  await allowlist.release('thread-2');
  expect(await readdir(folder)).toEqual([]);
});

test('a Cursor sandbox file the user already has is never changed or removed', async () => {
  const { folder, lease, make, file } = await cursorFolder();
  await mkdir(join(folder, '.cursor'));
  await writeFile(file, '{"mine":true}');
  const allowlist = make();
  await allowlist.acquire('thread-1');
  await allowlist.release('thread-1');
  expect(await readFile(file, 'utf8')).toBe('{"mine":true}');
  expect(await gone(lease)).toBe(true);
});

test('after a crash the next start removes the allowlist it left, but keeps the folder and any file the user changed', async () => {
  const first = await cursorFolder();
  await mkdir(join(first.folder, '.cursor'));
  await writeFile(join(first.folder, '.cursor', 'other.json'), '{}');
  await first.make().acquire('thread-1');
  await sweepCursorFolderLease(first.folder, first.lease);
  expect(await readdir(join(first.folder, '.cursor'))).toEqual(['other.json']);
  expect(await gone(first.lease)).toBe(true);

  const second = await cursorFolder();
  await second.make().acquire('thread-1');
  await writeFile(second.file, '{"edited":true}');
  await sweepCursorFolderLease(second.folder, second.lease);
  expect(await readFile(second.file, 'utf8')).toBe('{"edited":true}');
});

test('a failed Cursor allowlist write leaves nothing behind and the next chat on the folder tries again', async () => {
  const { folder, lease, make, file } = await cursorFolder();
  await writeFile(join(folder, '.cursor'), 'not a folder');
  const allowlist = make();
  await expect(allowlist.acquire('thread-1')).rejects.toThrow();
  expect(await gone(lease)).toBe(true);
  await rm(join(folder, '.cursor'));
  await allowlist.acquire('thread-2');
  expect(await gone(file)).toBe(false);
  await allowlist.release('thread-1');
  expect(await gone(file)).toBe(false);
  await allowlist.release('thread-2');
  expect(await readdir(folder)).toEqual([]);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an allowlist that cannot be removed keeps its lease record so the next sweep removes it',
  async () => {
    const { folder, lease, make, file } = await cursorFolder();
    const allowlist = make();
    await allowlist.acquire('thread-1');
    await chmod(join(folder, '.cursor'), 0o500);
    try {
      await expect(allowlist.release('thread-1')).rejects.toThrow();
      expect(await gone(lease)).toBe(false);
    } finally {
      await chmod(join(folder, '.cursor'), 0o700);
    }
    await sweepCursorFolderLease(folder, lease);
    expect(await gone(file)).toBe(true);
    expect(await gone(lease)).toBe(true);
  },
);

test("Claude's allowance names the Cloud host and the app's gateway port, never all of loopback", async () => {
  const appHosts = () => ['127.0.0.1:24819'];
  const withCloud = createThreadSignIns(() => RESOURCE, { prefix, appHosts });
  expect(await withCloud.scopedHosts('thread-1')).toEqual(['app.example.com', '127.0.0.1:24819']);
  const local = createThreadSignIns(() => undefined, { prefix, appHosts });
  expect(await local.scopedHosts('thread-1')).toEqual(['127.0.0.1:24819']);
  expect(local.wholeHosts).toEqual(['localhost', '127.0.0.1']);
});

test('a Claude chat started with no app gateway to allow is reported for its thread', async () => {
  const issues: ThreadSignInIssue[] = [];
  const signIns = createThreadSignIns(() => undefined, {
    prefix,
    appHosts: () => [],
    onIssue: (issue) => issues.push(issue),
  });
  expect(await signIns.scopedHosts('thread-7')).toEqual([]);
  expect(issues).toEqual([{ threadId: 'thread-7', kind: 'no-gateway' }]);
});

test("an allowlist kept after a failed removal is still recognised as the app's own by the next chat, and removed later", async () => {
  const { folder, lease, make, file } = await cursorFolder();
  const first = make();
  await first.acquire('thread-1');
  const content = await readFile(file, 'utf8');
  await writeFile(lease, JSON.stringify({ content, createdDir: true }));
  const next = make();
  await next.acquire('thread-2');
  expect(await gone(lease)).toBe(false);
  await next.release('thread-2');
  expect(await readdir(folder)).toEqual([]);
});

test("a .cursor folder that is a link is treated as the user's own and never written through", async () => {
  const { folder, lease, make } = await cursorFolder();
  const elsewhere = await root();
  await symlink(elsewhere, join(folder, '.cursor'));
  const allowlist = make();
  await allowlist.acquire('thread-1');
  expect(await readdir(elsewhere)).toEqual([]);
  expect(await gone(lease)).toBe(true);
  await allowlist.release('thread-1');
});

test('a lease write that fails after the .cursor folder was created leaves the folder as it was', async () => {
  const folder = await root();
  const state = await root();
  const lease = join(state, 'missing', 'lease.json');
  const allowlist = createCursorFolderAllowlist(folder, lease, ['localhost']);
  await expect(allowlist.acquire('thread-1')).rejects.toThrow();
  expect(await readdir(folder)).toEqual([]);
  await mkdir(join(state, 'missing'));
  await allowlist.acquire('thread-2');
  expect(await gone(join(folder, '.cursor', 'sandbox.json'))).toBe(false);
  await allowlist.release('thread-2');
  expect(await readdir(folder)).toEqual([]);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a kept lease whose allowlist cannot be read is kept, and a kept lease whose allowlist is gone is replaced',
  async () => {
    const unreadable = await cursorFolder();
    await unreadable.make().acquire('thread-1');
    const content = await readFile(unreadable.file, 'utf8');
    await chmod(unreadable.file, 0o000);
    try {
      await expect(unreadable.make().acquire('thread-2')).rejects.toThrow();
      expect(JSON.parse(await readFile(unreadable.lease, 'utf8'))).toMatchObject({ content });
    } finally {
      await chmod(unreadable.file, 0o600);
    }

    const removed = await cursorFolder();
    await removed.make().acquire('thread-1');
    await rm(removed.file);
    const next = removed.make();
    await next.acquire('thread-2');
    expect(await gone(removed.file)).toBe(false);
    await next.release('thread-2');
    expect(await gone(removed.file)).toBe(true);
  },
);

async function appSignedInAs(
  home: string,
  start: { token: string; accountId: string; email?: string } | null,
) {
  const app = { current: start };
  const server = await serveCloudTokens(
    home,
    async () => {
      if (app.current === null) return null;
      const { email: _, ...signedIn } = app.current;
      return { ...signedIn, expiresAt: Date.now() + 600_000 };
    },
    {
      account: async () =>
        app.current === null
          ? { kind: 'signed-out' }
          : { kind: 'account', email: app.current.email ?? null },
    },
  );
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return app;
}

test.skipIf(process.platform === 'win32')(
  'a chat started as one account gets no token for the account the app switches to, through its file or the app, and still knows its account',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const home = await root();
    const app = await appSignedInAs(home, { token: 'account-a-token', accountId: 'account-a' });
    const issues: ThreadSignInIssue[] = [];
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: (_, resource, options) => requestCloudTokenResult(home, resource, options),
      onIssue: (issue) => issues.push(issue),
    });
    const env = await signIns.threadEnv('thread-1');
    const lookup = (resource: string) => requestCloudTokenResult(home, resource, { env });
    expect(await lookup(RESOURCE)).toMatchObject({ kind: 'token', token: 'account-a-token' });
    expect(await lookup(API_RESOURCE)).toMatchObject({ kind: 'token', token: 'account-a-token' });
    app.current = { token: 'account-b-token', accountId: 'account-b' };
    expect(await lookup(API_RESOURCE)).toEqual({ kind: 'chat-on-other-account' });
    await vi.advanceTimersByTimeAsync(542_000);
    await until(() => issues.length === 1);
    expect(await lookup(RESOURCE)).toEqual({ kind: 'chat-on-other-account' });
    expect(await lookup(API_RESOURCE)).toEqual({ kind: 'chat-on-other-account' });
    expect(await requestCloudTokenResult(home, RESOURCE, { env: {} })).toMatchObject({
      kind: 'token',
      token: 'account-b-token',
    });
    await signIns.end('thread-1');
  },
);

test.skipIf(process.platform === 'win32')(
  "a chat that starts before the app's first sign-in reaches it waits for its own file instead of taking the app's current account",
  async () => {
    const home = await root();
    await appSignedInAs(home, { token: 'account-b-token', accountId: 'account-b' });
    const { promise: held, resolve: firstRefresh } = Promise.withResolvers<void>();
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      launchWaitMs: 1,
      requestToken: async () => {
        await held;
        return accountToken('account-a-token', 'account-a');
      },
    });
    const env = await signIns.threadEnv('thread-1');
    expect(await requestCloudTokenResult(home, RESOURCE, { env })).toEqual({
      kind: 'no-chat-sign-in',
    });
    firstRefresh();
    await until(
      () => readCloudSignInFile(env[CLOUD_SIGN_IN_FILE_ENV] ?? '', RESOURCE) !== undefined,
    );
    expect(await requestCloudTokenResult(home, RESOURCE, { env })).toMatchObject({
      kind: 'token',
      token: 'account-a-token',
    });
    await signIns.end('thread-1');
  },
);

test.skipIf(process.platform === 'win32')(
  'a resumed chat keeps the account it started under: no token while the app is on another, and its token again once the app is back',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answer = accountToken('account-b-token', 'account-b');
    const issues: ThreadSignInIssue[] = [];
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: async () => answer,
      onIssue: (issue) => issues.push(issue),
    });
    const path = (await signIns.threadEnv('thread-1', 'account-a'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    assert.ok(signIns.threadAccount);
    expect(await signIns.threadAccount('thread-1')).toBe('account-a');
    expect(readCloudSignInFile(path, RESOURCE)).toBeUndefined();
    expect(await savedRecord(path)).toEqual({ resource: RESOURCE, accountId: 'account-a' });
    expect(issues).toEqual([{ threadId: 'thread-1', kind: 'signed-out' }]);
    answer = accountToken('account-a-token', 'account-a');
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => readCloudSignInFile(path, RESOURCE)?.token === 'account-a-token');
    await signIns.end('thread-1');
  },
);

test.skipIf(process.platform === 'win32')(
  "a new chat's account is the one its first sign-in names",
  async () => {
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: async () => accountToken('account-b-token', 'account-b'),
    });
    await signIns.threadEnv('thread-1');
    assert.ok(signIns.threadAccount);
    expect(await signIns.threadAccount('thread-1')).toBe('account-b');
    expect(await signIns.threadAccount('thread-2')).toBeUndefined();
    await signIns.end('thread-1');
  },
);

test.skipIf(process.platform === 'win32')(
  'a new chat whose first sign-in fetch finds no account stays without one, and gets no token when the app later answers for an account',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const results: CloudTokenResult[] = [
      { kind: 'unavailable' },
      accountToken('account-a-token', 'account-a'),
    ];
    let calls = 0;
    const issues: ThreadSignInIssue[] = [];
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: async () => results[Math.min(calls++, results.length - 1)] as CloudTokenResult,
      onIssue: (issue) => issues.push(issue),
    });
    const path = (await signIns.threadEnv('thread-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    assert.ok(signIns.threadAccount);
    expect(await signIns.threadAccount('thread-1')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => issues.length === 2 || readCloudSignInFile(path, RESOURCE) !== undefined);
    expect(readCloudSignInFile(path, RESOURCE)).toBeUndefined();
    expect(issues.map(({ kind }) => kind)).toEqual(['unavailable', 'signed-out']);
    expect(await signIns.threadAccount('thread-1')).toBeUndefined();
    await signIns.end('thread-1');
  },
);

test.skipIf(process.platform === 'win32')(
  'a chat that ends during its first sign-in fetch still settles its account',
  async () => {
    const { promise: held, resolve: answer } = Promise.withResolvers<void>();
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      launchWaitMs: 1,
      requestToken: async () => {
        await held;
        return accountToken('account-a-token', 'account-a');
      },
    });
    onTestFinished(() => answer());
    await signIns.threadEnv('thread-1');
    assert.ok(signIns.threadAccount);
    const account = signIns.threadAccount('thread-1');
    await signIns.end('thread-1');
    expect(await account).toBeUndefined();
  },
);

test.skipIf(process.platform === 'win32')(
  'a chat whose app signs out is refused, and the same chat is served again once the app signs back in to its account',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const home = await root();
    const app = await appSignedInAs(home, {
      token: 'account-a-token',
      accountId: 'account-a',
      email: 'jane@example.com',
    });
    const issues: ThreadSignInIssue[] = [];
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: (_, resource, options) => requestCloudTokenResult(home, resource, options),
      requestAccount: (_, resource) => requestAppAccount(home, resource),
      onIssue: (issue) => issues.push(issue),
    });
    const env = await signIns.threadEnv('thread-1');
    const lookup = () => requestCloudTokenResult(home, RESOURCE, { env });
    expect(await lookup()).toMatchObject({ kind: 'token', token: 'account-a-token' });
    expect(signIns.threadEmail('thread-1')).toBe('jane@example.com');

    app.current = null;
    await vi.advanceTimersByTimeAsync(542_000);
    await until(() => issues.length === 1);
    expect(await lookup()).toEqual({ kind: 'signed-out' });
    expect(await savedRecord(env[CLOUD_SIGN_IN_FILE_ENV] ?? '')).toEqual({
      resource: RESOURCE,
      accountId: 'account-a',
      accountEmail: 'jane@example.com',
    });

    app.current = { token: 'account-a-token-2', accountId: 'account-a', email: 'jane@example.com' };
    expect(await lookup()).toMatchObject({ kind: 'token', token: 'account-a-token-2' });
    await vi.advanceTimersByTimeAsync(30_000);
    await until(
      () =>
        readCloudSignInFile(env[CLOUD_SIGN_IN_FILE_ENV] ?? '', RESOURCE)?.token ===
        'account-a-token-2',
    );
    expect(await lookup()).toMatchObject({ kind: 'token', token: 'account-a-token-2' });
    await signIns.end('thread-1');
  },
);

test.skipIf(process.platform === 'win32')(
  "a chat records its account's email only when the app is still on that account after the email lookup",
  async () => {
    const home = await root();
    const app = await appSignedInAs(home, {
      token: 'account-a-token',
      accountId: 'account-a',
      email: 'jane@example.com',
    });
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: (_, resource, options) => requestCloudTokenResult(home, resource, options),
      requestAccount: async () => {
        app.current = {
          token: 'account-b-token',
          accountId: 'account-b',
          email: 'sam@example.com',
        };
        return { kind: 'account', email: 'sam@example.com' };
      },
    });
    const env = await signIns.threadEnv('thread-1');
    assert.ok(signIns.threadAccount);
    expect(await signIns.threadAccount('thread-1')).toBe('account-a');
    expect(signIns.threadEmail('thread-1')).toBeUndefined();
    const record = await savedRecord(env[CLOUD_SIGN_IN_FILE_ENV] ?? '');
    expect(record).toMatchObject({ accountId: 'account-a', token: 'account-a-token' });
    expect(record).not.toHaveProperty('accountEmail');
    await signIns.end('thread-1');
  },
);

test.skipIf(process.platform === 'win32')(
  'a chat started while the app is signed out gets a file naming its saved account or none, and the saved account gets its token once the app signs in to it',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const home = await root();
    let resource: string | undefined;
    const requestToken = vi.fn(async () => accountToken('account-a-token', 'account-a'));
    const signIns = createThreadSignIns(() => resource, {
      prefix,
      root: await root(),
      requestToken,
    });
    const resumed = await signIns.threadEnv('thread-1', 'account-a');
    const started = await signIns.threadEnv('thread-2');
    expect(await savedRecord(resumed[CLOUD_SIGN_IN_FILE_ENV] ?? '')).toEqual({
      accountId: 'account-a',
    });
    assert.ok(signIns.threadAccount);
    expect(await signIns.threadAccount('thread-2')).toBeUndefined();
    expect(await requestCloudTokenResult(home, RESOURCE, { env: started })).toEqual({
      kind: 'no-chat-sign-in',
    });
    expect(requestToken).not.toHaveBeenCalled();

    resource = RESOURCE;
    await vi.advanceTimersByTimeAsync(30_000);
    const path = resumed[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    await until(() => readCloudSignInFile(path, RESOURCE)?.token === 'account-a-token');
    expect(readCloudSignInFile(started[CLOUD_SIGN_IN_FILE_ENV] ?? '', RESOURCE)).toBeUndefined();
    await signIns.end('thread-1');
    await signIns.end('thread-2');
  },
);

test.skipIf(process.platform === 'win32')(
  'an embedded terminal whose first sign-in fetch fails gets its token once the app answers',
  async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const results: CloudTokenResult[] = [
      { kind: 'unavailable' },
      accountToken('account-a-token', 'account-a'),
    ];
    let calls = 0;
    const signIns = createThreadSignIns(() => RESOURCE, {
      prefix,
      root: await root(),
      requestToken: async () => results[Math.min(calls++, results.length - 1)] as CloudTokenResult,
    });
    const path = (await signIns.threadEnv('terminal-1'))[CLOUD_SIGN_IN_FILE_ENV] ?? '';
    expect(readCloudSignInFile(path, RESOURCE)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => readCloudSignInFile(path, RESOURCE)?.token === 'account-a-token');
    await signIns.end('terminal-1');
  },
);
