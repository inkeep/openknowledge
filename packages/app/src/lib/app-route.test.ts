import { documentLinkHash, parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { brainAddressOfRoute, routeHref, routeOfBrainAddress } from './app-route';
import { brainScopeFromPath, initializeBrainScope } from './brain-scope';

const BRAIN = '/acme/handbook';

const PAGE_ADDRESSES = [
  ['project home', '', '/acme/handbook/'],
  [
    'page at a heading',
    '#/docs/onboarding.mdx#install',
    '/acme/handbook/~/docs/onboarding.mdx#install',
  ],
  ['folder', '#/docs/', '/acme/handbook/~/docs/'],
  ['comment thread', '#/?thread=t_42', '/acme/handbook/?thread=t_42'],
  ['skills list', '#/__skills__', '/acme/handbook/~/skills'],
  ['root page named settings', '#/settings.md', '/acme/handbook/~/settings.md'],
  ['root page named Skills', '#/Skills.mdx', '/acme/handbook/~/Skills.mdx'],
  ['root folder named settings', '#/settings/', '/acme/handbook/~/-/settings/'],
  ['root file named Skills', '#/Skills', '/acme/handbook/~/-/Skills'],
] as const;

function addressParts(address: string) {
  const url = new URL(address, 'https://cloud.example');
  return { pathname: url.pathname, search: url.search, hash: url.hash };
}

describe('Cloud web page addresses', () => {
  test.each(PAGE_ADDRESSES)(
    'a %s is written at its address and read back from it with no stored route',
    (_what, route, address) => {
      expect(brainAddressOfRoute(BRAIN, route)).toBe(address);
      expect(routeOfBrainAddress(BRAIN, addressParts(address))).toBe(route);
    },
  );

  test.each([
    ['a#b.md', 'c#d'],
    ['~', null],
    ['~/~plan.mdx', 'step~1'],
    ['émigré/Q4 roadmap?#&.md', 'café'],
    ['100% done.md', '100%'],
    ['-', null],
    ['settings', 'install'],
  ] as const)(
    'a link to the file %j at heading %j keeps one # and reads back as the same file and heading',
    (path, anchor) => {
      const address = brainAddressOfRoute(
        BRAIN,
        documentLinkHash(storedDocumentPath(path), anchor),
      );
      expect(address.split('#').length).toBeLessThanOrEqual(2);
      const route = parseDocRoute(routeOfBrainAddress(BRAIN, addressParts(address)));
      expect(route).toEqual({ kind: 'doc', path, anchor, thread: null, message: null });
    },
  );

  test('a file in the viewer is written under ~/ at its own path', () => {
    expect(brainAddressOfRoute(BRAIN, '#/__asset__/images/logo.png')).toBe(
      '/acme/handbook/~/images/logo.png',
    );
  });

  test.each(['/acme/handbook/~/settings/skills', '/acme/handbook/~/Settings/skills'])(
    'the settings address %s reads as no page, so the router opens settings',
    (address) => {
      expect(routeOfBrainAddress(BRAIN, addressParts(address))).toBe('');
    },
  );

  test.each([
    ['project home', '/acme/handbook/?settings=people', ''],
    [
      'page at a heading',
      '/acme/handbook/~/docs/onboarding?settings=general#install',
      '#/docs/onboarding#install',
    ],
    ['comment thread', '/acme/handbook/?thread=t_42&settings=people', '#/?thread=t_42'],
  ])('a %s with brain settings open over it reads as the same page', (_what, address, route) => {
    expect(routeOfBrainAddress(BRAIN, addressParts(address))).toBe(route);
  });
});

describe('which windows keep page routes after #', () => {
  afterEach(() => {
    initializeBrainScope({ brainPath: null });
    vi.unstubAllGlobals();
  });

  test.each([
    ['a Cloud web brain', '/acme/handbook/', '/acme/handbook/~/notes/plan'],
    [
      'a brain on this device',
      '/this-device/3f2504e0-4f89-41d3-9a0c-0305e82c3301/',
      '#/notes/plan',
    ],
    [
      'a brain opened by its identity',
      '/brains/3f2504e0-4f89-41d3-9a0c-0305e82c3301/',
      '#/notes/plan',
    ],
  ])('%s links its pages as %s', (_what, pathname, href) => {
    vi.stubGlobal('window', { location: { pathname, search: '', hash: '' } });
    initializeBrainScope(brainScopeFromPath(pathname));
    expect(routeHref('#/notes/plan')).toBe(href);
  });
});
