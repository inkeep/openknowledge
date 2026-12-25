import { beforeEach, describe, expect, test, vi } from 'vitest';
import { redactContent } from './bug-report-redact.ts';
import { describeLockOwnershipRefusal } from './lock-state.ts';

const computer = vi.hoisted(() => ({ name: '' }));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  hostname: () => computer.name,
}));

beforeEach(() => {
  computer.name = 'janes-mbp.local';
});

describe('redactContent', () => {
  test('leaves clean content unchanged', () => {
    const r = redactContent('just a normal log line\nwith two lines');
    expect(r.redacted).toBe('just a normal log line\nwith two lines');
    expect(r.patterns).toHaveLength(0);
    expect(r.lineCount).toBe(0);
  });

  test('redacts GitHub PATs and home paths', () => {
    const r = redactContent(`opened /Users/alice/p with ghp_${'a'.repeat(36)}`);
    expect(r.redacted).toContain('~/');
    expect(r.redacted).toContain('[REDACTED-GH-PAT]');
    expect(r.patterns).toEqual(expect.arrayContaining(['macos-home-path', 'github-pat']));
  });

  test('redacts JWTs — including a signature ending in a base64url "-" (no trailing \\b)', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234_-';
    const r = redactContent(`reason="auth" token=${jwt} done`);
    expect(r.redacted).toContain('[REDACTED-JWT]');
    expect(r.redacted).not.toContain('eyJhbGci');
    expect(r.patterns).toContain('jwt');
  });

  test('strips URL-embedded credentials', () => {
    const r = redactContent('push https://x-access-token:supersecret@github.com/o/r.git');
    expect(r.redacted).toContain('://[REDACTED]@github.com');
    expect(r.redacted).not.toContain('supersecret');
    expect(r.patterns).toContain('url-credentials');
  });

  test('reports the changed-line count', () => {
    const r = redactContent(`clean\n/Users/bob/x\nclean`);
    expect(r.lineCount).toBe(1);
  });
});

describe('redactContent — the computer name', () => {
  test.each([
    ['a log line', '{"pid":7,"hostname":"janes-mbp.local","msg":"boot"}', 'janes-mbp'],
    ['a lock file', '  "hostname": "janes-mbp.local",', 'janes-mbp'],
    ['a sentence', 'cannot resolve Janes-MBP.local', 'janes-mbp'],
    ['its short form', "got 'jane@janes-mbp.(none)'", 'janes-mbp'],
    ['a line inside a logged string', '{"stderr":"failed:\\njanes-mbp is down"}', 'janes-mbp'],
    [
      'an earlier name in a log line',
      '{"pid":7,"hostname":"old-tower","msg":"on old-tower"}',
      'old-tower',
    ],
    [
      'an earlier name in a lock file as the server writes it',
      JSON.stringify({ pid: 7, hostname: 'old-tower', port: 5173 }, null, 2),
      'old-tower',
    ],
    ['an earlier name in a lock warning', '(pid=7, host=old-tower) at old-tower', 'old-tower'],
    [
      'an earlier name in a warning about a lock it could not confirm',
      '{"pid":7,"lockPid":8,"host":"old-tower","holder":"unverified"}',
      'old-tower',
    ],
  ])('blanks it in %s', (_, text, name) => {
    const { redacted, patterns, lineCount } = redactContent(text);

    expect(redacted.toLowerCase()).not.toContain(name);
    expect(redacted).toContain('[redacted]');
    expect({ patterns, lineCount }).toEqual({ patterns: ['computer-name'], lineCount: 1 });
  });

  test.each(['Mac', 'Mac.lan'])('a computer called %s keeps the word mac in the text', (name) => {
    computer.name = name;
    const text = JSON.stringify({
      hostname: name,
      host: name,
      platform: 'mac',
      msg: 'my Mac stopped',
      stderr: `host: "${name}" as jane@${name}`,
      stale: `(pid=4100, host=${name})`,
    });

    expect(JSON.parse(redactContent(text).redacted)).toEqual({
      hostname: '[redacted]',
      host: '[redacted]',
      platform: 'mac',
      msg: 'my Mac stopped',
      stderr: 'host: "[redacted]" as jane@[redacted]',
      stale: '(pid=4100, host=[redacted])',
    });
  });

  test.each([
    ['old-tower.lan', 'blue-mbp.local'],
    ['Tower', 'Mac'],
  ])(
    'blanks %s and %s in the refusal of a lock, written before the computer got its name',
    (recorded, current) => {
      computer.name = current;
      const refusal = describeLockOwnershipRefusal({
        status: 'foreign-host',
        lockPath: '/brain/server.lock',
        lock: {
          pid: 7,
          hostname: recorded,
          port: 5173,
          startedAt: '2026-04-16T00:00:00Z',
          worktreeRoot: '/brain',
        },
      });
      computer.name = 'janes-mbp.local';

      expect(redactContent(refusal).redacted).toContain(
        "records only the host [redacted], not this machine's [redacted]. If [redacted] is another machine, stop",
      );
    },
  );

  test('a longer name that contains this one stays', () => {
    computer.name = 'web-1';

    expect(redactContent('web-1 lost web-10 and myweb-1').redacted).toBe(
      '[redacted] lost web-10 and myweb-1',
    );
  });

  test('keeps the address of a server that could not be found', () => {
    const line = {
      pid: 7,
      hostname: 'janes-mbp.local',
      err: { code: 'ENOTFOUND', hostname: 'api.example.com' },
      msg: 'getaddrinfo ENOTFOUND api.example.com',
    };

    expect(JSON.parse(redactContent(JSON.stringify(line)).redacted)).toEqual({
      ...line,
      hostname: '[redacted]',
    });
  });

  test.each(['localhost', 'localhost.localdomain', '10.0.0.2'])(
    'a computer called %s has no name to blank',
    (name) => {
      computer.name = name;
      const text = `{"level":10,"pid":7,"hostname":"${name}","host":"10.1.2.3","msg":"me@localhost timed out"}`;

      expect(redactContent(text)).toEqual({ redacted: text, patterns: [], lineCount: 0 });
    },
  );

  test('counts a line once when it also held a credential', () => {
    const result = redactContent(`clean\nghp_${'a'.repeat(36)} on janes-mbp\n/Users/bob/x`);

    expect(result.lineCount).toBe(2);
    expect(result.patterns).toEqual(
      expect.arrayContaining(['computer-name', 'github-pat', 'macos-home-path']),
    );
  });
});
