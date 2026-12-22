import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  CLOUD_SIGN_IN_FILE_ENV,
  chatGatewayBearer,
  mintChatGatewayToken,
  readChatGatewayToken,
} from './cloud-token-client.ts';
import { OK_CONNECTION_ID_ENV } from './constants/mcp.ts';

const BEARER = 'b'.repeat(43);
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test.for([
  { threadId: 'thread-1', accountId: 'account-a' },
  { threadId: 'thread-1', accountId: null },
  { threadId: '', accountId: 'account.with.dots' },
  { threadId: 'thread-1', accountId: 'account-a', accountEmail: 'jane@example.com' },
])('a chat token for $accountId is read back as the same chat by the same gateway', (claim) => {
  expect(readChatGatewayToken(mintChatGatewayToken(BEARER, claim), BEARER)).toEqual(claim);
});

test('a chat token is refused after the gateway token is replaced, or when its account or email is changed', () => {
  const token = mintChatGatewayToken(BEARER, {
    threadId: 'thread-1',
    accountId: 'account-a',
    accountEmail: 'jane@example.com',
  });
  expect(readChatGatewayToken(token, 'c'.repeat(43))).toBeNull();
  const [prefix, thread, account, email, mac] = token.split('.');
  const encoded = (value: string) => Buffer.from(value).toString('base64url');
  const forged = [prefix, thread, encoded('account-b'), email, mac].join('.');
  expect(readChatGatewayToken(forged, BEARER)).toBeNull();
  const relabeled = [prefix, thread, account, encoded('sam@example.com'), mac].join('.');
  expect(readChatGatewayToken(relabeled, BEARER)).toBeNull();
  expect(readChatGatewayToken(BEARER, BEARER)).toBeNull();
  expect(readChatGatewayToken(`${token}.extra`, BEARER)).toBeNull();
});

test.skipIf(process.platform === 'win32')(
  "a process in a chat sends a token for the account in the chat's sign-in file, and others send the gateway token",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ok-chat-token-'));
    dirs.push(dir);
    const path = join(dir, 'sign-in.json');
    await writeFile(
      path,
      JSON.stringify({
        resource: 'https://x.test/mcp',
        token: 't',
        expiresAt: 1,
        accountId: 'a',
        accountEmail: 'jane@example.com',
      }),
      { mode: 0o600 },
    );
    const inChat = chatGatewayBearer(BEARER, {
      [CLOUD_SIGN_IN_FILE_ENV]: path,
      [OK_CONNECTION_ID_ENV]: 'thread-9',
    });
    expect(readChatGatewayToken(inChat, BEARER)).toEqual({
      threadId: 'thread-9',
      accountId: 'a',
      accountEmail: 'jane@example.com',
    });
    const beforeFile = chatGatewayBearer(BEARER, { [CLOUD_SIGN_IN_FILE_ENV]: join(dir, 'none') });
    expect(readChatGatewayToken(beforeFile, BEARER)).toEqual({ threadId: '', accountId: null });
    expect(chatGatewayBearer(BEARER, {})).toBe(BEARER);
  },
);
