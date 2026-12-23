import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { createPublicApiDocs } from '../src/public-api-docs.ts';
import { judgePromotion, type Promotion } from './beta-fits-cloud.ts';

const betaContract = readFileSync(
  new URL('../../core/openapi/public-api.v1.json', import.meta.url),
  'utf8',
);

async function servedByCloud(): Promise<{ paths: Record<string, unknown> }> {
  const reply = await createPublicApiDocs().request('/v1/openapi.json');
  expect(reply.status).toBe(200);
  return (await reply.json()) as { paths: Record<string, unknown> };
}

const promoting = (change: Partial<Promotion>) =>
  judgePromotion({
    tag: 'v1.3.0-beta.6',
    betaContract,
    readLiveContract: async () => JSON.stringify(await servedByCloud()),
    mismatchReason: '',
    ...change,
  });

async function cloudWithoutWorkspaces(): Promise<string> {
  const served = await servedByCloud();
  delete served.paths['/v1/workspaces'];
  return JSON.stringify(served);
}

test('a beta is promoted when Cloud serves its commit, though Cloud publishes no folder sync or import operations', async () => {
  const everyOperation = Object.keys((JSON.parse(betaContract) as { paths: object }).paths);
  const published = Object.keys((await servedByCloud()).paths);
  expect(everyOperation.length).toBeGreaterThan(published.length);

  const verdict = await promoting({});
  expect(verdict).toMatchObject({ exitCode: 0, log: expect.stringContaining('fits') });
  expect(await promoting({ mismatchReason: 'Cloud was behind' })).toEqual(verdict);
});

const NO_ADDRESS_ANSWERS = new TypeError('fetch failed', {
  cause: Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' }),
});

test.for([
  [
    'live Cloud lacks an operation its app calls',
    cloudWithoutWorkspaces,
    'GET /v1/workspaces: operation removed or moved',
  ],
  ['no address of Cloud answers', () => Promise.reject(NO_ADDRESS_ANSWERS), 'ECONNREFUSED'],
  [
    'Cloud answers with a page',
    () => Promise.resolve('<!doctype html><title>Sign in</title>'),
    'SyntaxError',
  ],
] as const)(
  'when %s, a beta is promoted only with a reason, and the log says what is wrong',
  async ([, readLiveContract, finding]) => {
    const refused = await promoting({ readLiveContract });
    expect(refused.exitCode).toBe(1);
    expect(refused.log).toContain(finding);

    const mismatchReason = 'Cloud deploys right after this';
    const overridden = await promoting({ readLiveContract, mismatchReason });
    expect(overridden.exitCode).toBe(0);
    expect(overridden.log).toContain(finding);
    expect(overridden.log).toContain(mismatchReason);
  },
);
