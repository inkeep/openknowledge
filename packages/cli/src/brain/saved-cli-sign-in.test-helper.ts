import {
  type CloudCredentialStore,
  createNativeAccountAuth,
} from '@inkeep/openknowledge-core/cloud-auth';
import type { createCliCloudAuth } from '../commands/cli-auth.ts';

type Stored = NonNullable<Awaited<ReturnType<CloudCredentialStore['read']>>>;

export const TOKEN_REFUSALS = [
  { how: 'HTTP 401', refusal: () => new Response(null, { status: 401 }) },
  {
    how: 'a tool error',
    refusal: () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: 'Reconnect.' }],
          structuredContent: {
            error: {
              code: 'connection-unauthorized',
              message: 'Reconnect.',
              retryable: false,
              data: { appliedNothing: true },
            },
          },
          isError: true,
        },
      }),
  },
] as const;

export function savedCliSignIn(options: {
  readonly create: typeof createCliCloudAuth;
  readonly home: string;
  readonly issuer: string;
  readonly resource: string;
  readonly token: string;
  readonly expiresInMs?: number;
}) {
  const { issuer, resource, token, expiresInMs = 600_000 } = options;
  const saved: { record: Stored | null } = {
    record: {
      clientId: 'ok-cli',
      refreshToken: 'refresh',
      session: null,
      accessToken: { token, expiresAt: Date.now() + expiresInMs },
      accountId: 'cli-user',
      accountEmail: null,
    },
  };
  const env = { OK_CLOUD_ISSUER: issuer };
  const renewed = `${token}renewed`;
  let ended = false;
  let renewals = 0;
  let requests = 0;
  const refused = new Map<string, () => Response>();
  const sent: string[] = [];
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async (forIssuer, forResource) =>
      forIssuer === issuer && forResource === resource ? saved.record : null,
    write: async (_issuer, _resource, record) => {
      saved.record = record;
      return 'durable';
    },
    clear: async () => {
      saved.record = null;
    },
    list: async () => [{ issuer, projectUrl: resource }],
  };
  return {
    saved,
    first: `Bearer ${token}`,
    renewed: `Bearer ${renewed}`,
    sent: () => sent.splice(0),
    requests: () => requests,
    renewals: () => renewals,
    end: () => {
      ended = true;
    },
    expire: () => {
      if (saved.record?.accessToken)
        saved.record = { ...saved.record, accessToken: { token, expiresAt: Date.now() } };
    },
    refuse: (authorization: string, refusal: () => Response) => refused.set(authorization, refusal),
    refusing:
      (send: typeof fetch): typeof fetch =>
      async (input, init) => {
        const { headers } = input instanceof Request ? input : new Request(input, init);
        const authorization = headers.get('authorization') ?? '';
        sent.push(authorization);
        const refusal = refused.get(authorization);
        return refusal ? refusal() : send(input, init);
      },
    open: () =>
      options.create(options.home, {
        env,
        store,
        createAuth: (deps) =>
          createNativeAccountAuth({
            ...deps,
            env,
            fetchImpl: async (url) => {
              requests++;
              if (url.endsWith('/openid-configuration'))
                return Response.json({
                  issuer,
                  authorization_endpoint: `${issuer}/authorize`,
                  token_endpoint: `${issuer}/token`,
                  revocation_endpoint: `${issuer}/revoke`,
                  code_challenge_methods_supported: ['S256'],
                });
              if (url === `${issuer}/revoke`) return new Response(null, { status: 200 });
              if (url !== `${issuer}/token`) throw new Error(`Unexpected request: ${url}`);
              renewals++;
              return ended
                ? Response.json({ error: 'invalid_grant' }, { status: 400 })
                : Response.json({
                    access_token: renewed,
                    refresh_token: 'next-refresh',
                    expires_in: 1800,
                  });
            },
          }),
      }),
  };
}
