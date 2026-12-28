import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { codexSandboxNetwork } from './codex-sandbox-network.ts';

const WINDOWS_11_24H2 = '10.0.26100';
const WINDOWS_11_23H2 = '10.0.22631';
const WINDOWS_10 = '10.0.19045';

interface CodexSettings {
  readonly windows?: readonly string[];
  readonly features?: readonly string[];
  readonly networkProxy?: readonly string[];
}

function codexHomeWith(settings: CodexSettings): string {
  const { windows = [], features = [], networkProxy = [] } = settings;
  const codexHome = mkdtempSync(join(tmpdir(), 'ok-codex-home-'));
  onTestFinished(() => rmSync(codexHome, { recursive: true, force: true }));
  if (windows.length + features.length + networkProxy.length > 0) {
    const lines = [
      '[windows]',
      ...windows,
      '[features]',
      ...features,
      ...(networkProxy.length > 0 ? ['[features.network_proxy]', ...networkProxy] : []),
      '',
    ];
    writeFileSync(join(codexHome, 'config.toml'), lines.join('\n'));
  }
  return codexHome;
}

const networkOn = (osRelease: string, settings: CodexSettings) =>
  codexSandboxNetwork({
    platform: 'win32',
    osRelease,
    env: { CODEX_HOME: codexHomeWith(settings) },
  });

const UNELEVATED = ['sandbox = "unelevated"'];
const ELEVATED = ['sandbox = "elevated"'];

describe("the network of Codex's sandbox on Windows", () => {
  test.each<[string, CodexSettings]>([
    ['never chose a sandbox', {}],
    ['uses its non-administrator sandbox', { windows: UNELEVATED }],
    ['uses its administrator sandbox', { windows: ELEVATED }],
    ['lets commands open ports', { networkProxy: ['allow_local_binding = true'] }],
  ])("from Windows 11 24H2 on, a Codex that %s is asked for Windows' own", (_, settings) => {
    expect(networkOn(WINDOWS_11_24H2, settings)).toBe('proxied-in-mxc');
  });

  test.each<[string, string, CodexSettings]>([
    ['Windows 10', WINDOWS_10, {}],
    ['Windows 11 before 24H2', WINDOWS_11_23H2, {}],
    [
      "a PC where Codex has Windows' own off",
      WINDOWS_11_24H2,
      { features: ['prefer_mxc = false'] },
    ],
    ["a PC where Codex forbids Windows' own", WINDOWS_11_24H2, { windows: ['allow_mxc = false'] }],
    [
      "a PC where commands may open no port, which Windows' own can't enforce",
      WINDOWS_11_24H2,
      { networkProxy: ['allow_local_binding = false'] },
    ],
  ])(
    'on %s, the non-administrator sandbox keeps its own network rules and every other one the proxy',
    (_, osRelease, { windows = [], ...settings }) => {
      const networkWith = (sandbox: readonly string[]) =>
        networkOn(osRelease, { ...settings, windows: [...sandbox, ...windows] });

      expect(networkWith(UNELEVATED)).toBe('untouched');
      expect(networkWith(ELEVATED)).toBe('proxied');
      expect(networkWith([])).toBe('proxied');
    },
  );

  test('on a Mac Codex keeps the proxy, whatever its settings say about Windows', () => {
    const env = { CODEX_HOME: codexHomeWith({ windows: UNELEVATED }) };

    expect(codexSandboxNetwork({ platform: 'darwin', osRelease: '27.3.0', env })).toBe('proxied');
  });
});
