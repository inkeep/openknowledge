import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { cloudRoute } from './cloud-route';

test('a /v1 request is labelled with its top-level resource alone, when the public API has that resource', () => {
  const resources = new Set(
    listPublicApiProcedures(publicApiContract)
      .map((entry) => entry.route.path)
      .filter((path) => path.startsWith('/v1/'))
      .map((path) => path.split('/')[2]),
  );
  expect(resources.size).toBeGreaterThan(1);
  for (const resource of resources)
    expect(cloudRoute(`/v1/${resource}/private-id/private?token=secret`)).toBe(`/v1/${resource}/*`);

  for (const path of ['/v1/private-resource/secret', '/v1'])
    expect(cloudRoute(path)).toBe('/v1/:resource');
});
