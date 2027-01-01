import {
  BRAIN_PUBLIC_API_FAMILIES,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import type { AnyProcedure } from '@orpc/server';
import { describe, expect, test } from 'vitest';
import { brainPublicApiFamilyOf, composePublicApiOperations } from './host.ts';

const BRAIN_FAMILIES: readonly string[] = BRAIN_PUBLIC_API_FAMILIES;

const brainRoutes = listPublicApiProcedures(publicApiContract)
  .filter(({ route }) => route.path.startsWith('/v1/brains/{brainId}/'))
  .map(({ path, route }) => ({
    procedure: path.join('.'),
    pathname: route.path.replace('{brainId}', 'p').replaceAll(/\{[^}]+\}/g, 'x'),
    family: path[1] !== undefined && BRAIN_FAMILIES.includes(path[1]) ? path[1] : undefined,
  }));

describe('brainPublicApiFamilyOf', () => {
  test('the contract has a route in every brain family', () => {
    expect(new Set(brainRoutes.map(({ family }) => family))).toEqual(
      new Set([...BRAIN_FAMILIES, undefined]),
    );
  });

  test.each(brainRoutes)(
    '$procedure ($pathname) routes to the $family family',
    ({ pathname, family }) => {
      expect(brainPublicApiFamilyOf(pathname)).toBe(family);
    },
  );

  test.each(['/v1/brains/p', '/v1/brains/local'])('%s routes to the brain itself', (pathname) => {
    expect(brainPublicApiFamilyOf(pathname)).toBe('brain');
  });

  test.each(['/v1/brains', '/v1/brains/p/searches', '/v1/brains/p/configs', '/v1/me'])(
    '%s belongs to no brain family',
    (pathname) => {
      expect(brainPublicApiFamilyOf(pathname)).toBeUndefined();
    },
  );
});

function fakeOperations(name: string, routes: Readonly<Record<string, string>>) {
  return Object.assign(async () => new Response(name), {
    routeLabel: async (method: string, pathname: string) => routes[`${method} ${pathname}`],
    procedures: new Map([[name, {} as AnyProcedure]]),
  });
}

describe('composePublicApiOperations', () => {
  const writes = fakeOperations('writes', { 'POST /v1/brains/p/lint/fix': '/fix' });
  const reads = fakeOperations('reads', { 'GET /v1/brains/p/lint': '/lint' });
  const composed = composePublicApiOperations(writes, undefined, reads);
  const call = async (method: string, path: string) =>
    composed(new Request(`http://localhost${path}`, { method }));

  test.each([
    ['POST', '/v1/brains/p/lint/fix', 'writes'],
    ['GET', '/v1/brains/p/lint', 'reads'],
    ['HEAD', '/v1/brains/p/lint', 'reads'],
  ])('%s %s is answered by the %s operations', async (method, path, owner) => {
    expect(await (await call(method, path)).text()).toBe(owner);
  });

  test('a route neither member serves answers route-not-found', async () => {
    expect((await call('GET', '/v1/brains/p/lint/fix')).status).toBe(404);
  });

  test('a preflight is answered by the member that serves the route', async () => {
    expect(await (await call('OPTIONS', '/v1/brains/p/lint/fix')).text()).toBe('writes');
  });

  test('serves the procedures of every present member', () => {
    expect([...composed.procedures.keys()]).toEqual(['writes', 'reads']);
  });

  test('refuses two members that serve the same procedure', () => {
    expect(() => composePublicApiOperations(writes, fakeOperations('writes', {}))).toThrow(
      /"writes" is served by more than one composed handler/,
    );
  });

  test('routeLabel reuses the winning label without matching the selected member twice', async () => {
    const calls: string[] = [];
    const tracked = (name: string, routes: Readonly<Record<string, string>>) =>
      Object.assign(async () => new Response(name), {
        routeLabel: async (method: string, pathname: string) => {
          calls.push(`${name}:${method}`);
          return routes[`${method} ${pathname}`];
        },
        procedures: new Map([[name, {} as AnyProcedure]]),
      });
    const layered = composePublicApiOperations(
      tracked('writes', { 'POST /v1/brains/p/lint/fix': '/fix' }),
      tracked('reads', { 'GET /v1/brains/p/lint': '/lint' }),
    );

    expect(await layered.routeLabel('GET', '/v1/brains/p/lint')).toBe('/lint');
    expect(calls).toEqual(['writes:GET', 'reads:GET']);

    calls.length = 0;
    expect(await layered.routeLabel('HEAD', '/v1/brains/p/lint')).toBeUndefined();
    expect(calls).toEqual(['writes:HEAD', 'writes:GET', 'reads:HEAD', 'reads:GET']);

    calls.length = 0;
    expect(await layered.routeLabel('OPTIONS', '/v1/brains/p/lint/fix')).toBeUndefined();
    expect(calls).toEqual(['writes:OPTIONS', 'writes:GET', 'writes:QUERY', 'writes:POST']);
  });
});
