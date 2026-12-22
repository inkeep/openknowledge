import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, timingSafeEqual } from 'node:crypto';

const chatScope = new AsyncLocalStorage<{
  readonly accountId: string | null;
  readonly accountEmail?: string;
}>();

export function asChat<T>(accountId: string | null, run: () => T, accountEmail?: string): T {
  return chatScope.run(
    accountEmail === undefined ? { accountId } : { accountId, accountEmail },
    run,
  );
}

export function inChatScope(): boolean {
  return chatScope.getStore() !== undefined;
}

export function chatScopeAccount(): string | null | undefined {
  return chatScope.getStore()?.accountId;
}

export function chatScopeEmail(): string | undefined {
  return chatScope.getStore()?.accountEmail;
}

const CHAT_TOKEN_PREFIX = 'okc1';

export interface ChatGatewayClaim {
  readonly threadId: string;
  readonly accountId: string | null;
  readonly accountEmail?: string;
}

function chatMac(bearer: string, claim: ChatGatewayClaim): Buffer {
  return createHmac('sha256', bearer)
    .update(
      `${CHAT_TOKEN_PREFIX}\n${claim.threadId}\n${claim.accountId ?? ''}\n${claim.accountEmail ?? ''}`,
    )
    .digest();
}

const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64url');

export function mintChatGatewayToken(bearer: string, claim: ChatGatewayClaim): string {
  return [
    CHAT_TOKEN_PREFIX,
    encode(claim.threadId),
    encode(claim.accountId ?? ''),
    encode(claim.accountEmail ?? ''),
    chatMac(bearer, claim).toString('base64url'),
  ].join('.');
}

export function readChatGatewayToken(presented: string, bearer: string): ChatGatewayClaim | null {
  const parts = presented.split('.');
  if (parts.length !== 5 || parts[0] !== CHAT_TOKEN_PREFIX) return null;
  const [, thread, account, email, mac] = parts as [string, string, string, string, string];
  const accountId = Buffer.from(account, 'base64url').toString('utf8');
  const accountEmail = Buffer.from(email, 'base64url').toString('utf8');
  const claim: ChatGatewayClaim = {
    threadId: Buffer.from(thread, 'base64url').toString('utf8'),
    accountId: accountId === '' ? null : accountId,
    ...(accountEmail === '' ? {} : { accountEmail }),
  };
  const expected = chatMac(bearer, claim);
  const sent = Buffer.from(mac, 'base64url');
  return sent.length === expected.length && timingSafeEqual(sent, expected) ? claim : null;
}
