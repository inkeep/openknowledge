import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, test } from 'vitest';
import { VITEST_RUN_EVIDENCE_OWNER_ENV } from '../../../../test-support/vitest-run-evidence';

const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VITEST_CLI = fileURLToPath(new URL('vitest.mjs', import.meta.resolve('vitest/package.json')));
const CONFIG = 'tests/foundation/fixtures/browser-guards/vitest.config.ts';
const FIXTURES = Object.keys(import.meta.glob('./fixtures/browser-guards/*.fixture.ts'));
const RUN_LIMIT_MS = 60_000;
const RECORD = join(APP_ROOT, 'test-results', 'vitest-browser-guards');

interface ReportedFile {
  readonly name: string;
  readonly message: string;
  readonly status: string;
  readonly assertionResults: readonly {
    readonly title: string;
    readonly status: string;
    readonly failureMessages: readonly string[];
  }[];
}

interface FailureRecord {
  readonly files: readonly { readonly worker: number }[];
}

let output = '';
let files: ReadonlyMap<string, ReportedFile>;
let record: FailureRecord;

function runPlantedFaults(directory: string, report: string): Promise<string> {
  const {
    DEBUG: _debug,
    VITEST_MAX_WORKERS: _maxWorkers,
    TURBO_HASH: _outerTask,
    [VITEST_RUN_EVIDENCE_OWNER_ENV]: _outerRun,
    ...inherited
  } = process.env;
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [
        VITEST_CLI,
        'run',
        `--config=${CONFIG}`,
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${report}`,
      ],
      {
        cwd: APP_ROOT,
        env: {
          ...inherited,
          NO_COLOR: '1',
          FORCE_COLOR: '0',
          GITHUB_ACTIONS: 'true',
          npm_lifecycle_event: 'browser-guards',
          OK_BROWSER_GUARDS_CACHE_DIR: join(directory, 'node_modules', '.vite'),
        },
        maxBuffer: 16 * 1024 * 1024,
        timeout: RUN_LIMIT_MS,
      },
      (error, stdout, stderr) => {
        const printed = `${stdout}\n${stderr}`;
        if (error !== null && typeof error.code !== 'number') {
          reject(new Error(`The planted browser faults did not run to the end:\n${printed}`));
        } else {
          resolve(printed);
        }
      },
    );
  });
}

beforeAll(async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ok-browser-guards-'));
  try {
    const report = join(directory, 'report.json');
    output = await runPlantedFaults(directory, report);
    const { testResults } = JSON.parse(readFileSync(report, 'utf8')) as {
      testResults: ReportedFile[];
    };
    files = new Map(testResults.map((file) => [basename(file.name, '.fixture.ts'), file]));
    ({ failure: record } = JSON.parse(readFileSync(`${RECORD}.provenance.json`, 'utf8')) as {
      failure: FailureRecord;
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
    for (const kept of ['json', 'provenance.json']) rmSync(`${RECORD}.${kept}`, { force: true });
  }
}, RUN_LIMIT_MS + 10_000);

function reported(name: string): ReportedFile {
  const file = files.get(name);
  if (file === undefined) throw new Error(`The run did not report ${name}:\n${output}`);
  return file;
}

function verdicts(name: string): Record<string, string> {
  return Object.fromEntries(
    reported(name).assertionResults.map(({ title, status, failureMessages }) => [
      title,
      status === 'passed' ? status : (failureMessages.join('\n').split('\n')[0] ?? ''),
    ]),
  );
}

test('every planted fixture runs', () => {
  expect([...files.keys()].toSorted()).toEqual(
    FIXTURES.map((path) => basename(path, '.fixture.ts')).toSorted(),
  );
});

test('a request to a host outside loopback fails the test that made it, even when the test caught the error or made it in its teardown', () => {
  expect(verdicts('01-outside-request')).toEqual({
    'a request to a host outside loopback whose error the test catches': expect.stringMatching(
      /reaches only loopback hosts, and this test requested http:\/\/localhost\.:\d+\/\./,
    ),
    'requests a host outside loopback in its own onTestFinished': expect.stringContaining(
      'this test requested https://network-guard.example/teardown.json.',
    ),
    'requests nothing after a test that did': 'passed',
  });
});

test('a database that cannot be deleted after a test fails that test', () => {
  expect(verdicts('02-undeletable-database')).toEqual({
    'a database a worker keeps open cannot be deleted after the test': expect.stringContaining(
      'IndexedDB held-by-worker could not be deleted',
    ),
  });
});

test('a public API request that no fake answers fails the test that made it, or its file when no test did', () => {
  const unanswered = (operation: string, method = 'GET') =>
    expect.stringMatching(
      new RegExp(
        `While this test ran, the page requested ${method} \\S+ \\(${operation}\\), which no`,
      ),
    );
  expect(verdicts('03-unanswered-public-api')).toEqual({
    'ends while the first request of its file is still on its way':
      unanswered('me_notifications_list'),
    'renders, then requests an operation that its installed fake hands on':
      unanswered('brains_comments_list'),
    'requests document content the window’s file server does not answer': unanswered(
      'brains_documents_content_lookup',
    ),
    'dismisses a notice through the desktop transport, which the window’s server does not answer':
      unanswered('local_docNotices_dismiss', 'POST'),
    'cancels its request to the window’s server before sending it': 'passed',
    'removes its fake and then requests an operation': unanswered('me_sessions_list'),
    'requests an operation in its own onTestFinished': unanswered('me_sessions_list'),
    'requests an operation its fake answers, and finds nothing the failing tests rendered':
      'passed',
    'makes no request of its own': 'passed',
  });
  expect(reported('03-unanswered-public-api').message).toMatch(
    /^Outside any test, the page requested GET \/v1\/me\/notifications \(me_notifications_list\), which no/,
  );
});

test('a file gets its own mocks and clean storage after a file that loaded the real modules and left storage behind', () => {
  expect(verdicts('04-real-modules')).toEqual({
    'loads the real source module and the real dependency': 'passed',
  });
  expect(verdicts('05-mocks-after-real-modules')).toEqual({
    'mocks replace a source module and a dependency that the file before it loaded': 'passed',
    'a source module that the file before it loaded comes from the browser cache': 'passed',
    'starts without the web storage and database that the file before it left': 'passed',
  });
});

test('what a file turns on in its page ends with the file, even when its own afterAll throws, and what it stores there fails it by name', () => {
  expect(verdicts('06-page-overrides')).toEqual({
    'leaves a touch screen, forced colors, a time zone and a served file on': 'passed',
  });
  expect(reported('06-page-overrides').message).toBe('thrown after the last test');
  expect(verdicts('07-page-leftovers')).toEqual({
    'finds none of what the file before it left on': 'passed',
    'leaves a cookie, a cache, a file and a service worker in the page': 'passed',
  });
  expect(reported('07-page-leftovers').message).toMatch(
    /^This file leaves the cookie left-cookie, the cache left-cache, the file left-file, the service worker of \S+ behind, and the next test file runs in the same page\./,
  );
  expect(reported('08-page-after-leftovers')).toMatchObject({ message: '', status: 'passed' });
});

test('a file that switches the touch screen its page has from the start fails', () => {
  expect(verdicts('09-touch-screen-of-the-page')).toEqual({
    'switches the touch screen that its page has from the start': 'passed',
  });
  expect(reported('09-touch-screen-of-the-page').message).toMatch(
    /^This file switched the touch screen itself, and the next test file in the same page is left without one\./,
  );
});

test('every uncaught error fails the test it lands in, or the file after its last test, and is named even while a test replaces WebSocket', () => {
  expect(verdicts('10-error-while-websocket-replaced')).toEqual({
    'an error nothing catches is thrown while the test replaces WebSocket': expect.stringContaining(
      'thrown while WebSocket is replaced',
    ),
    'reports two uncaught errors while diagnostics listen':
      expect.stringContaining('recorded but uncaught'),
    'leaves a rejection unhandled while diagnostics listen':
      expect.stringContaining('recorded but unhandled'),
    'handles its own error after the uncaught ones': 'passed',
  });
  const { assertionResults, message } = reported('10-error-while-websocket-replaced');
  expect(assertionResults[1]?.failureMessages).toEqual([
    expect.stringContaining('recorded but uncaught'),
    expect.stringContaining('uncaught after it'),
  ]);
  expect(message).toBe('uncaught while the page is handed over');
  expect(output).toMatch(/Unhandled Errors?[\s\S]*^Error: thrown while WebSocket is replaced$/m);
});

test('a dependency Vite finds mid-run fails the run, naming the dependency and where to add it', () => {
  expect(verdicts('11-unlisted-dependency')).toEqual({
    'a module the dependency scan cannot see loads a dependency': 'passed',
  });
  expect(output).toMatch(
    /Unhandled Errors?[\s\S]*^Error: .*dependencies outside its initial bundle: ok-unlisted-optimizer-fixture\b/m,
  );
  expect(output).toContain('optimizeDeps.include in packages/app/vitest.browser.config.ts');
});

test('the record of a failed run, from which CI judges whether a second try is due, names the page that ran each file', () => {
  expect(record.files).toHaveLength(files.size);
  expect(new Set(record.files.map(({ worker }) => worker))).toEqual(new Set([1]));
});
