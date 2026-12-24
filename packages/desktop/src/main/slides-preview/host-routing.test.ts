import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { expect, onTestFinished, test } from 'vitest';
import { localSlidesFixture } from '../cloud/local-slides.test-helper.ts';
import { type ChromiumSwitches, routePreviewHostsToLoopback } from './host-routing.ts';

const RESOLVER_RULES = 'host-resolver-rules';

function commandLine(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const switches: ChromiumSwitches = {
    hasSwitch: (name) => values.has(name),
    getSwitchValue: (name) => values.get(name) ?? '',
    appendSwitch: (name, value) => values.set(name, value),
  };
  return { switches, rules: () => values.get(RESOLVER_RULES)?.split(/\s*,\s*/) ?? [] };
}

function mapping(rule: string | undefined) {
  const [, pattern, address] = /^MAP \*(\.\S+) (\S+)$/.exec(rule ?? '') ?? [];
  return { covers: (hostname: string) => hostname.endsWith(pattern ?? '\0'), address };
}

test('a preview address resolves only to the IPv4 loopback address its gateway answers on', async () => {
  const { switches, rules } = commandLine();
  routePreviewHostsToLoopback(switches);
  expect(rules()).toHaveLength(1);
  const { covers, address } = mapping(rules()[0]);

  const { service, spec, snapshot } = localSlidesFixture();
  onTestFinished(() => service.close());
  const opened = await service.request(
    spec,
    { operation: 'open', viewerId: 'a'.repeat(48), documentId: snapshot.source.docId },
    randomUUID(),
  );
  if (!opened.ok || opened.kind !== 'session') throw new Error('Preview did not open');
  const url = new URL(opened.session.previewUrl);
  expect(covers(url.hostname)).toBe(true);
  expect(covers('preview.localhost.example.test')).toBe(false);
  expect(covers('localhost')).toBe(false);
  expect(address).toBe('127.0.0.1');
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const sent = request(
      {
        host: address,
        port: url.port,
        path: '/control',
        method: 'POST',
        headers: { host: url.host },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    sent.once('error', reject);
    sent.end();
  });
  expect(status).toBe(405);
});

test('the preview mapping comes before mapping rules the app was started with', () => {
  const { switches, rules } = commandLine({
    [RESOLVER_RULES]: 'MAP *.localhost [::1], MAP proxy.test 127.0.0.1',
  });
  routePreviewHostsToLoopback(switches);
  expect(rules()).toEqual([
    'MAP *.preview.localhost 127.0.0.1',
    'MAP *.localhost [::1]',
    'MAP proxy.test 127.0.0.1',
  ]);
});

test('preserves legacy host-rules when host-resolver-rules is unset, but ignores them when host-resolver-rules is empty', () => {
  const { switches, rules } = commandLine({
    'host-rules': 'MAP proxy.test 127.0.0.1',
  });
  routePreviewHostsToLoopback(switches);
  expect(rules()).toEqual(['MAP *.preview.localhost 127.0.0.1', 'MAP proxy.test 127.0.0.1']);

  const explicitEmpty = commandLine({
    [RESOLVER_RULES]: '',
    'host-rules': 'MAP proxy.test 127.0.0.1',
  });
  routePreviewHostsToLoopback(explicitEmpty.switches);
  expect(explicitEmpty.rules()).toEqual(['MAP *.preview.localhost 127.0.0.1']);
});
