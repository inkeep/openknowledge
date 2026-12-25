import { FRAGMENT_FORMAT_VERSION } from '@inkeep/openknowledge-core/protocol-version';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test.each([
  ['a browser tab', {}, 'browser'],
  ['the OpenKnowledge app window', { okDesktop: {} }, 'desktop'],
])(
  '%s names its versions and kind on requests and on the collaboration token',
  async (_page, page, kind) => {
    vi.stubGlobal('window', page);
    const version = await import('./client-version.ts');

    expect(version.APP_CONNECTION_TYPE).toBe(kind);
    expect(version.browserClientVersionHeaders()).toEqual({
      'openknowledge-client-protocol': '2',
      'openknowledge-client-runtime': version.BROWSER_RUNTIME_VERSION,
      'openknowledge-connection-type': kind,
    });
    expect(version.browserClientVersionTokenFields()).toEqual({
      clientProtocolVersion: 2,
      clientFragmentFormat: FRAGMENT_FORMAT_VERSION,
      clientRuntimeVersion: version.BROWSER_RUNTIME_VERSION,
      clientConnectionType: kind,
    });
  },
);
