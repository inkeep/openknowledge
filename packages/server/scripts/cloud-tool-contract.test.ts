import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { delimiter, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRAGMENT_FORMAT_VERSION } from '@inkeep/openknowledge-core/protocol-version';
import { afterAll, describe, expect, onTestFinished, type TestContext, test, vi } from 'vitest';
import { z } from 'zod';
import { preMovePath } from '../../../scripts/pre-move-path.mjs';
import { spawnUnderOwnerLifeline } from '../../../test-support/owner-lifeline';
import { advertisedInputJsonSchema, lazily } from '../src/mcp/brain/shared/open-output.ts';
import {
  buildCloudToolContract,
  type CloudToolContract,
  ContractReadError,
  checkContract,
  checkerGit,
  checkPublicApi,
  checkStableTools,
  closedOutputs,
  contractBreaks,
  fragmentFormatIn,
  type Git,
  type GitResult,
  gateResult,
  type NewestStable,
  newestCloudReleaseTag,
  type PublicApiDocument,
  parseAcceptedBreaks,
  publicApiBreaks,
  pullRequestBase,
  type ReadAppMajors,
  type ReleaseRead,
  readBasePublicApi,
  readBaseSnapshot,
  readLatestCloudRelease,
  readNewestStable,
  readPublicApiBaseline,
  readServedToolContract,
  readStableRelease,
  releaseBreakPolicy,
  releasesOnUpdateFeed,
  resolveCloudAppFloor,
  resolveServedFragmentFormat,
  runCloudToolCommand,
  serializeContract,
  showAtRevision,
  writeCheckOutcomes,
} from './cloud-tool-contract.ts';

const declaring = (format: number) =>
  `export const PROTOCOL_VERSION = 2 as const;\n\nexport const FRAGMENT_FORMAT_VERSION = ${format} as const;\n`;

const releasedMajor =
  (baseMajor: number, declaresBreak = false): ReadAppMajors =>
  () => ({ baseMajor, declaresBreak, countsCommittedChangesets: true });
const unread: ReadAppMajors = () => {
  throw new Error('the released app major was read without a break');
};

test('a closed advertised output is named so it can be opened', () => {
  expect(closedOutputs(baseline)).toEqual(['exec output.properties.status: closed enum']);
  expect(
    closedOutputs(
      edited((c) => {
        c.tools.exec.outputSchema.properties.status = { type: 'string' };
        c.tools.exec.outputSchema.additionalProperties = false;
      }),
    ),
  ).toEqual(['exec output: additionalProperties is false']);
});

const baseline: CloudToolContract = {
  tools: {
    exec: {
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', maxLength: 100 },
          limit: { type: 'integer', default: 10, exclusiveMinimum: 0, maximum: 50 },
          mode: { type: 'string', enum: ['plain', 'json'] },
          op: {
            oneOf: [
              { type: 'object', properties: { kind: { const: 'list' } }, required: ['kind'] },
              { type: 'object', properties: { kind: { const: 'show' } }, required: ['kind'] },
            ],
          },
        },
        required: ['command'],
      },
      outputSchema: {
        type: 'object',
        properties: {
          stdout: { type: 'string' },
          exitCode: { type: 'integer' },
          status: { type: 'string', enum: ['ok', 'failed'] },
        },
        required: ['stdout', 'exitCode'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    brains: {
      inputSchema: { type: 'object', properties: {} },
      outputSchema: null,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
  },
};

// biome-ignore lint/suspicious/noExplicitAny: fixtures edit arbitrary JSON Schema paths
type Json = any;

type Edit = (contract: {
  tools: Record<string, { inputSchema: Json; outputSchema: Json; annotations: Json }>;
}) => void;

function edited(edit: Edit): CloudToolContract {
  const copy = structuredClone(baseline) as Parameters<Edit>[0] & CloudToolContract;
  edit(copy);
  return copy;
}

describe('a Cloud tool contract change', () => {
  test.each<[string, Edit, string]>([
    ['removing a tool', (c) => delete c.tools.brains, 'brains: tool removed or renamed'],
    [
      'renaming a tool',
      (c) => {
        c.tools.run = c.tools.exec as never;
        delete c.tools.exec;
      },
      'exec: tool removed or renamed',
    ],
    [
      'removing an input property',
      (c) => delete c.tools.exec?.inputSchema.properties.limit,
      'exec input.limit: removed',
    ],
    [
      'narrowing an input type',
      (c) => {
        c.tools.exec.inputSchema.properties.command.type = 'integer';
      },
      'exec input.command: type no longer allows string',
    ],
    [
      'making an input required',
      (c) => c.tools.exec.inputSchema.required.push('limit'),
      'exec input.limit: made required',
    ],
    [
      'adding a required input',
      (c) => {
        c.tools.exec.inputSchema.properties.scope = { type: 'string' };
        c.tools.exec.inputSchema.required.push('scope');
      },
      'exec input.scope: new required property',
    ],
    [
      'changing an input default',
      (c) => {
        c.tools.exec.inputSchema.properties.limit.default = 20;
      },
      'exec input.limit: default changed from 10 to 20',
    ],
    [
      'tightening an input limit',
      (c) => {
        c.tools.exec.inputSchema.properties.command.maxLength = 50;
      },
      'exec input.command: maxLength tightened to 50 (was 100)',
    ],
    [
      'making an inclusive input bound exclusive',
      (c) => {
        delete c.tools.exec.inputSchema.properties.limit.maximum;
        c.tools.exec.inputSchema.properties.limit.exclusiveMaximum = 50;
      },
      'exec input.limit: exclusiveMaximum tightened to 50 (was maximum 50)',
    ],
    [
      'replacing an exclusive lower bound with a higher inclusive one',
      (c) => {
        delete c.tools.exec.inputSchema.properties.limit.exclusiveMinimum;
        c.tools.exec.inputSchema.properties.limit.minimum = 5;
      },
      'exec input.limit: minimum tightened to 5 (was exclusiveMinimum 0)',
    ],
    [
      'replacing an inclusive upper bound with a lower exclusive one',
      (c) => {
        delete c.tools.exec.inputSchema.properties.limit.maximum;
        c.tools.exec.inputSchema.properties.limit.exclusiveMaximum = 40;
      },
      'exec input.limit: exclusiveMaximum tightened to 40 (was maximum 50)',
    ],
    [
      'removing an input enum value',
      (c) => {
        c.tools.exec.inputSchema.properties.mode.enum = ['plain'];
      },
      'exec input.mode: enum lost ["json"]',
    ],
    [
      'replacing an input enum with a constant',
      (c) => {
        c.tools.exec.inputSchema.properties.mode = { type: 'string', const: 'plain' };
      },
      'exec input.mode: enum lost ["plain","json"]',
    ],
    [
      'removing an operation variant',
      (c) => c.tools.exec.inputSchema.properties.op.oneOf.pop(),
      'exec input.op.oneOf: the [["kind","show"]] variant was removed',
    ],
    [
      'removing an output field',
      (c) => {
        delete c.tools.exec.outputSchema.properties.exitCode;
        c.tools.exec.outputSchema.required = ['stdout'];
      },
      'exec output.exitCode: removed',
    ],
    [
      'opening an output enum and adding a value at once',
      (c) => {
        c.tools.exec.outputSchema.properties.status = {
          type: 'string',
          'x-extensible-enum': ['ok', 'failed', 'skipped'],
        };
      },
      'exec output.status: enum opened and gained "skipped"',
    ],
    [
      'changing an output field type',
      (c) => {
        c.tools.exec.outputSchema.properties.exitCode.type = ['integer', 'null'];
      },
      'exec output.exitCode: type now also returns null',
    ],
    [
      'flipping readOnlyHint',
      (c) => {
        c.tools.brains.annotations.readOnlyHint = false;
      },
      'brains: readOnlyHint changed to false',
    ],
    [
      'marking a tool destructive',
      (c) => {
        c.tools.exec.annotations.destructiveHint = true;
      },
      'exec: destructiveHint changed to true',
    ],
    [
      'dropping idempotentHint',
      (c) => {
        c.tools.brains.annotations = { readOnlyHint: true, idempotentHint: false };
      },
      'brains: idempotentHint changed to false',
    ],
    [
      'omitting readOnlyHint, whose default is false',
      (c) => {
        delete c.tools.brains.annotations.readOnlyHint;
      },
      'brains: readOnlyHint changed to false',
    ],
    [
      'omitting destructiveHint, whose default is true',
      (c) => {
        delete c.tools.exec.annotations.destructiveHint;
      },
      'exec: destructiveHint changed to true',
    ],
    [
      'omitting idempotentHint, whose default is false',
      (c) => {
        delete c.tools.brains.annotations.idempotentHint;
      },
      'brains: idempotentHint changed to false',
    ],
    [
      'omitting openWorldHint, whose default is true',
      (c) => {
        delete c.tools.brains.annotations.openWorldHint;
      },
      'brains: openWorldHint changed to true',
    ],
  ])('is breaking when %s', (_label, edit, expected) => {
    expect(contractBreaks(baseline, edited(edit))).toContain(expected);
  });

  test.each<[string, Edit]>([
    [
      'making a tool read-only',
      (c) => {
        c.tools.exec.annotations.readOnlyHint = true;
      },
    ],
    [
      'marking a tool idempotent',
      (c) => {
        c.tools.exec.annotations.idempotentHint = true;
      },
    ],
    [
      'adding a tool',
      (c) => {
        c.tools.search = { inputSchema: { type: 'object' }, outputSchema: null, annotations: {} };
      },
    ],
    [
      'adding an optional input',
      (c) => {
        c.tools.exec.inputSchema.properties.cwd = { type: 'string' };
      },
    ],
    [
      'adding an output field',
      (c) => {
        c.tools.exec.outputSchema.properties.stderr = { type: 'string' };
      },
    ],
    [
      'adding an enum value',
      (c) => {
        c.tools.exec.inputSchema.properties.mode.enum.push('table');
        c.tools.exec.outputSchema.properties.status.enum.push('skipped');
      },
    ],
    [
      'adding an operation variant',
      (c) => {
        c.tools.exec.inputSchema.properties.op.oneOf.unshift({
          type: 'object',
          properties: { kind: { const: 'diff' } },
          required: ['kind'],
        });
      },
    ],
    [
      'loosening an input limit',
      (c) => {
        c.tools.exec.inputSchema.properties.command.maxLength = 200;
      },
    ],
    [
      'making an exclusive input bound inclusive',
      (c) => {
        delete c.tools.exec.inputSchema.properties.limit.exclusiveMinimum;
        c.tools.exec.inputSchema.properties.limit.minimum = 0;
      },
    ],
    [
      'replacing an exclusive lower bound with a lower inclusive one',
      (c) => {
        delete c.tools.exec.inputSchema.properties.limit.exclusiveMinimum;
        c.tools.exec.inputSchema.properties.limit.minimum = -5;
      },
    ],
    [
      'replacing an inclusive upper bound with a higher exclusive one',
      (c) => {
        delete c.tools.exec.inputSchema.properties.limit.maximum;
        c.tools.exec.inputSchema.properties.limit.exclusiveMaximum = 60;
      },
    ],
  ])('is additive when %s', (_label, edit) => {
    expect(contractBreaks(baseline, edited(edit))).toEqual([]);
  });

  test('an additive change passes once the snapshot is regenerated', () => {
    const next = edited((c) => {
      c.tools.exec.inputSchema.properties.cwd = { type: 'string' };
    });
    expect(checkContract(serializeContract(baseline), next, unread).status).toBe('stale');
    expect(checkContract(serializeContract(next), next, unread).status).toBe('current');
  });

  test('making every required input optional passes the gate, and a new required input fails it', () => {
    const optional = edited((c) => {
      delete c.tools.exec.inputSchema.required;
    });
    expect(contractBreaks(baseline, optional)).toEqual([]);
    expect(checkContract(serializeContract(baseline), optional, unread).status).toBe('stale');
    expect(checkContract(serializeContract(optional), optional, unread).status).toBe('current');

    const required = edited((c) => {
      c.tools.exec.inputSchema.properties.scope = { type: 'string' };
      c.tools.exec.inputSchema.required = ['scope'];
    });
    const refused = checkContract(serializeContract(optional), required, releasedMajor(1));
    expect(refused.status).toBe('breaking');
    expect(refused.message).toContain('exec input.scope: new required property');
  });

  const broken = edited((c) => delete c.tools.brains);
  test('from 1.0, a breaking change without a declaration fails', () => {
    const result = checkContract(serializeContract(baseline), broken, releasedMajor(1));
    expect(result.status).toBe('breaking');
    expect(result.message).toContain('brains: tool removed or renamed');
    expect(result.message).toContain('add a `minor` changeset');
  });

  test('before 1.0, a breaking change without a minor changeset fails', () => {
    const result = checkContract(serializeContract(baseline), broken, releasedMajor(0));
    expect(result.status).toBe('breaking');
    expect(result.message).toContain('add a `minor` changeset');
    expect(checkContract(serializeContract(broken), broken, unread).status).toBe('current');
  });

  test('a breaking change that declares its break with the right changeset is allowed', () => {
    const result = checkContract(serializeContract(baseline), broken, releasedMajor(1, true));
    expect(result.status).toBe('allowed');
    expect(result.message).toContain('allowed because this change adds a `minor` changeset');
    expect(
      checkContract(serializeContract(baseline), broken, releasedMajor(0, true)).message,
    ).toContain('allowed because this change adds a `minor` changeset');
  });

  test('a break refused without --base says a committed breaking changeset counts only against a base', () => {
    const withoutBase: ReadAppMajors = () => ({
      baseMajor: 1,
      declaresBreak: false,
      countsCommittedChangesets: false,
    });
    const hint =
      'Without --base, only a changeset this working tree adds since HEAD can declare a break; to count one already committed, run with --base=<the commit this change starts from>.';
    const refused = checkContract(serializeContract(baseline), broken, withoutBase);
    expect(refused.status).toBe('breaking');
    expect(refused.message.split('\n').at(-1)).toBe(hint);
    expect(
      checkContract(serializeContract(baseline), broken, releasedMajor(1)).message,
    ).not.toContain(hint);
  });

  test('a released major that cannot be read fails a break instead of allowing it', () => {
    const offline: ReadAppMajors = () => {
      throw new Error('Could not list public stable release tags: offline');
    };
    expect(() => checkContract(serializeContract(baseline), broken, offline)).toThrow(
      'Could not list public stable release tags: offline',
    );
  });

  test('from the first 1.x stable release, a break since the base commit fails even when the snapshot was regenerated', () => {
    expect(
      gateResult(serializeContract(broken), broken, releasedMajor(1), {
        ref: 'base-sha',
        snapshot: serializeContract(baseline),
      }),
    ).toEqual({
      result: {
        status: 'breaking',
        message: expect.stringContaining(
          'Since base-sha: These Cloud tool changes break older apps, and this change declares no break:\n  - brains: tool removed or renamed',
        ),
      },
      report: null,
    });
  });

  test('before 1.0, a break since the base commit fails without a minor changeset', () => {
    expect(
      gateResult(serializeContract(broken), broken, releasedMajor(0), {
        ref: 'base-sha',
        snapshot: serializeContract(baseline),
      }),
    ).toEqual({
      result: {
        status: 'breaking',
        message: expect.stringContaining(
          'Since base-sha: These Cloud tool changes break older apps, and this change declares no break:\n  - brains: tool removed or renamed',
        ),
      },
      report: null,
    });
  });

  test('a break since the base commit that adds a minor changeset is reported as allowed', () => {
    expect(
      gateResult(serializeContract(broken), broken, releasedMajor(0, true), {
        ref: 'base-sha',
        snapshot: serializeContract(baseline),
      }),
    ).toEqual({
      result: { status: 'current', message: 'cloud-tool-contract.json is current.' },
      report: {
        status: 'allowed',
        message:
          'Since base-sha: These Cloud tool changes would break older apps, allowed because this change adds a `minor` changeset:\n  - brains: tool removed or renamed\nRun: pnpm --dir packages/server run cloud-contract:write && pnpm --dir packages/cli run local-tool-contract:write && pnpm --dir packages/server run cloud-contract:check && pnpm --dir packages/cli run local-tool-contract:check',
      },
    });
  });

  test('a declaration cannot waive a malformed tool snapshot or unsupported reference', () => {
    for (const snapshot of [
      { tools: [] },
      { tools: { removed: {} } },
      {
        tools: {
          removed: { inputSchema: { $ref: 'external.json' }, outputSchema: null, annotations: {} },
        },
      },
    ]) {
      expect(() =>
        gateResult(serializeContract(broken), broken, releasedMajor(1, true), {
          ref: 'base',
          snapshot: JSON.stringify(snapshot),
        }),
      ).toThrow(ContractReadError);
    }
  });

  test('the released major is read once when both the base and the committed snapshot break', () => {
    let reads = 0;
    const counted: ReadAppMajors = () => {
      reads += 1;
      return { baseMajor: 0, declaresBreak: true, countsCommittedChangesets: true };
    };
    const { result, report } = gateResult(serializeContract(baseline), broken, counted, {
      ref: 'base-sha',
      snapshot: serializeContract(baseline),
    });
    expect(report?.status).toBe('allowed');
    expect(report?.message).toContain('Since base-sha:');
    expect(result.status).toBe('allowed');
    expect(result.message).toContain('brains: tool removed or renamed');
    expect(reads).toBe(1);
  });

  test('without a base snapshot, only the committed snapshot is checked', () => {
    const committedOnly = {
      result: {
        status: 'breaking',
        message: expect.stringContaining(
          'These Cloud tool changes break older apps, and this change declares no break:\n  - brains: tool removed or renamed',
        ),
      },
      report: null,
    };
    expect(gateResult(serializeContract(baseline), broken, releasedMajor(1))).toEqual(
      committedOnly,
    );
    expect(
      gateResult(serializeContract(baseline), broken, releasedMajor(1), {
        ref: 'base-sha',
        snapshot: undefined,
      }),
    ).toEqual(committedOnly);
  });
});

test('narrowing an open input map to typed values is a break', () => {
  const contract = (map: unknown): CloudToolContract => ({
    tools: {
      tag: {
        inputSchema: {
          type: 'object',
          properties: { labels: { type: 'object', ...(map as object) } },
        },
        outputSchema: null,
        annotations: {},
      },
    },
  });
  for (const open of [{ additionalProperties: true }, {}])
    expect(
      contractBreaks(contract(open), contract({ additionalProperties: { type: 'string' } })),
    ).toContain('tag input.labels.additionalProperties: type changed from none to "string"');
  expect(
    contractBreaks(
      contract({ additionalProperties: true }),
      contract({ additionalProperties: true }),
    ),
  ).toEqual([]);
});

test('a definition renamed or extended behind a reference compares by its resolved shape', () => {
  const thread = {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  };
  const contract = (outputSchema: Record<string, unknown>): CloudToolContract => ({
    tools: { comments: { inputSchema: { type: 'object' }, outputSchema, annotations: {} } },
  });
  const before = contract({
    $defs: { Thread: thread },
    type: 'object',
    properties: { thread: { $ref: '#/$defs/Thread' } },
  });
  const extended = contract({
    $defs: {
      ThreadWithPassage: {
        ...thread,
        properties: { ...thread.properties, passage: { type: 'string' } },
      },
    },
    type: 'object',
    properties: { thread: { $ref: '#/$defs/ThreadWithPassage' } },
  });
  expect(contractBreaks(before, extended)).toEqual([]);
  const narrowed = contract({
    $defs: { Other: { type: 'object', properties: {}, required: [] } },
    type: 'object',
    properties: { thread: { $ref: '#/$defs/Other' } },
  });
  expect(contractBreaks(before, narrowed)).toContain('comments output.thread.id: removed');
});

test('a /v1-backed tool compares each operation output, and adding an operation is additive', () => {
  const current = buildCloudToolContract();
  for (const name of ['brains', 'members', 'invitations'])
    expect(Object.keys(current.tools[name]?.operationOutputs ?? {}), name).not.toEqual([]);
  const removed = structuredClone(current) as Json;
  const created = removed.tools.invitations.operationOutputs.create;
  const field = Object.keys(created.properties)[0];
  delete created.properties[field];
  expect(contractBreaks(current, removed)).toContain(`invitations create output.${field}: removed`);
  const added = structuredClone(current) as Json;
  added.tools.invitations.operationOutputs.archive = { type: 'object' };
  added.tools.invitations.outputSchema.anyOf.push({ type: 'object' });
  expect(contractBreaks(current, added)).toEqual([]);
});

const currentSnapshot = lazily(() => serializeContract(buildCloudToolContract()));

function runInProcess(args: string[], snapshotPath: string) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const status = runCloudToolCommand(
    [process.execPath, CHECK_SCRIPT, ...args],
    {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      githubActions: false,
    },
    snapshotPath,
  );
  return { status, stdout: stdout.join(''), stderr: stderr.join('') };
}

const CHECKER_OUTPUT_LIMIT = 1024 * 1024;

const FIXTURE_GIT_LIMIT_MS = 10_000;

function fixtureGit(
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; input?: string },
) {
  const result = spawnSync('git', args, {
    ...options,
    encoding: 'utf8',
    timeout: FIXTURE_GIT_LIMIT_MS,
    killSignal: 'SIGKILL',
  });
  if (result.error) throw new Error(`git ${args.join(' ')}: ${result.error.message}`);
  return result;
}

let publicMirror: string | undefined;

function publicMirrorFixture(): NodeJS.ProcessEnv {
  if (publicMirror === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'ok-public-mirror-'));
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      GIT_DIR: dir,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
    };
    const git = (args: readonly string[], input?: string) => {
      const result = fixtureGit(args, { env, input });
      if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
      return result.stdout.trim();
    };
    git(['init', '-q', '--bare', dir]);
    const commit = git(['commit-tree', git(['mktree'], ''), '-m', 'v0 stable']);
    git(['update-ref', 'refs/tags/v0.89.0', commit]);
    publicMirror = dir;
  }
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${publicMirror}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/inkeep/openknowledge.git',
  };
}

let checkerCompileCache: string | undefined;

afterAll(() => {
  for (const dir of [publicMirror, checkerCompileCache]) {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

async function runCloudChecker(
  args: string[],
  env: NodeJS.ProcessEnv,
  context: TestContext,
  script = CHECK_SCRIPT,
  preload?: string,
) {
  context.signal.throwIfAborted();
  const invocation = {
    id: randomUUID(),
    checker: 'cloud-tool-contract',
    args,
    test: expect.getState().currentTestName,
    since: new Date().toISOString(),
  };
  const traceDirectory = mkdtempSync(join(tmpdir(), 'ok-checker-trace-'));
  const traceFile = join(traceDirectory, 'current-read.json');
  let dispose = async () => {};
  context.onTestFinished(async () => {
    await dispose();
    rmSync(traceDirectory, { recursive: true, force: true });
  });
  writeSync(2, `${JSON.stringify({ event: 'checker-start', ...invocation })}\n`);
  const commandArgs = [
    '--conditions=development',
    ...(preload ? ['--import', preload] : []),
    script,
    ...args,
  ];
  checkerCompileCache ??= mkdtempSync(join(tmpdir(), 'ok-checker-compile-'));
  const runner = spawnUnderOwnerLifeline(process.execPath, commandArgs, {
    cwd: PACKAGE_DIR,
    env: {
      ...publicMirrorFixture(),
      NODE_COMPILE_CACHE: checkerCompileCache,
      ...env,
      OK_CLOUD_CHECKER_TRACE_FILE: traceFile,
    },
  });
  const child = runner.child;
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  const currentRead = (): unknown => {
    try {
      return JSON.parse(readFileSync(traceFile, 'utf8')) as unknown;
    } catch (error) {
      return { unavailable: String(error) };
    }
  };
  let stopped = false;
  let stopReason: unknown;
  const stop = (reason: unknown) => {
    if (stopped) return;
    stopped = true;
    stopReason = reason;
    try {
      writeSync(
        2,
        `${JSON.stringify({ event: 'checker-interrupted', ...invocation, ownerPid: child.pid, executable: process.execPath, commandArgs, reason: String(reason), currentRead: currentRead() })}\n`,
      );
    } catch {}
    child.stdin?.end();
  };
  const abort = () => stop(context.signal.reason);
  context.signal.addEventListener('abort', abort, { once: true });
  if (context.signal.aborted) abort();
  let bytes = 0;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const capture = (target: Buffer[]) => (chunk: Buffer) => {
    const remaining = Math.max(0, CHECKER_OUTPUT_LIMIT - bytes);
    if (remaining > 0) target.push(chunk.subarray(0, remaining));
    bytes += chunk.length;
    if (bytes > CHECKER_OUTPUT_LIMIT)
      stop(new Error(`checker output exceeded ${CHECKER_OUTPUT_LIMIT} bytes`));
  };
  child.stdout?.on('data', capture(stdout));
  child.stderr?.on('data', capture(stderr));
  dispose = async () => {
    child.stdin?.end();
    await closed;
    await runner.commandResult;
  };
  try {
    await closed;
    const result = await runner.commandResult;
    writeSync(
      2,
      `${JSON.stringify({ event: 'checker-end', ...invocation, ownerPid: child.pid, status: result?.code ?? null, signal: result?.signal ?? null, stopped, outputBytes: bytes, currentRead: currentRead() })}\n`,
    );
    if (stopped)
      throw new Error(`cloud-tool-contract ${invocation.id} interrupted: ${String(stopReason)}`, {
        cause: stopReason,
      });
    if (spawnError !== undefined)
      throw new Error(`cloud-tool-contract ${invocation.id} failed to start`, {
        cause: spawnError,
      });
    if (result === null || result.code === null || result.signal !== null)
      throw new Error(
        `cloud-tool-contract ${invocation.id} reached no checker verdict: ${JSON.stringify(result)}`,
      );
    return {
      status: result.code,
      signal: result.signal,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    };
  } finally {
    context.signal.removeEventListener('abort', abort);
    await dispose();
  }
}

function writeToolSnapshotPreload(
  directory: string,
  snapshot: string | undefined,
  ledger: 'empty' | 'missing' = 'empty',
): string {
  const checkoutSnapshot = fileURLToPath(new URL('../cloud-tool-contract.json', import.meta.url));
  const checkoutLedger = fileURLToPath(
    new URL('../cloud-api-accepted-breaks.json', import.meta.url),
  );
  const fixtureSnapshot = join(directory, 'cloud-tool-contract.json');
  const fixtureLedger = join(directory, 'cloud-api-accepted-breaks.json');
  const fixtureNotes = join(directory, 'repo/.changeset');
  mkdirSync(fixtureNotes, { recursive: true });
  const preload = join(directory, 'tool-snapshot.mjs');
  if (snapshot !== undefined) writeFileSync(fixtureSnapshot, snapshot);
  if (ledger === 'empty') writeFileSync(fixtureLedger, '{}');
  writeFileSync(
    preload,
    `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';

const { existsSync, readFileSync, readdirSync, writeFileSync } = fs;
const paths = new Map([
  [${JSON.stringify(checkoutSnapshot)}, ${JSON.stringify(fixtureSnapshot)}],
  [${JSON.stringify(checkoutLedger)}, ${JSON.stringify(fixtureLedger)}],
]);
const fixturePath = (path) => paths.get(path) ?? path;
const notes = join(${JSON.stringify(OK_ROOT)}, '.changeset');
const fixtureNotes = ${JSON.stringify(fixtureNotes)};
const notePath = (path) => typeof path === 'string' && path.startsWith(notes + sep)
  ? join(fixtureNotes, path.slice(notes.length))
  : path;
fs.readdirSync = (path, options) => readdirSync(path === notes ? fixtureNotes : path, options);
fs.existsSync = (path) => existsSync(fixturePath(path));
fs.readFileSync = (path, options) => readFileSync(fixturePath(notePath(path)), options);
fs.writeFileSync = (path, ...args) => writeFileSync(fixturePath(path), ...args);
syncBuiltinESMExports();
`,
  );
  return preload;
}

describe('an input limit in a form the check does not judge', () => {
  const emitted = (schema: z.ZodType): Json =>
    (advertisedInputJsonSchema(z.object({ value: schema })) as Json).properties.value;
  const withInput = (schema: object) =>
    edited((c) => {
      c.tools.exec.inputSchema.properties.command = schema;
    });
  const breaksOf = (before: object, after: object) =>
    contractBreaks(withInput(before), withInput(after));
  const unjudged = (place: string, key: string, before: unknown, after: unknown) =>
    `exec input.command${place}: ${key} changed from ${before === undefined ? 'none' : JSON.stringify(before)} to ${after === undefined ? 'none' : JSON.stringify(after)}; this check cannot judge a change in this form, so if it only loosens the input, declare it, accept this line on /v1, or pass cloud_mismatch_reason on a promotion`;

  const a = { pattern: '^a' };
  const b = { pattern: 'z$' };
  const one = z.string().regex(/^a/);
  const two = z.string().regex(/^a/).regex(/z$/);
  const tagged = (field: z.ZodType) =>
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('x'), field }),
      z.object({ kind: z.literal('y') }),
    ]);

  test.each<[string, (field: z.ZodType) => z.ZodType, string]>([
    ['at the top', (field) => field, ''],
    ['in a field', (field) => z.object({ field }), '.field'],
    ['in a field named default', (field) => z.object({ default: field }), '.default'],
    ['in a list item', (field) => z.array(field), '.items'],
    ['in a variant of a choice', (field) => z.union([field, z.number().min(1)]), '.anyOf[0]'],
    ['in a tagged variant', tagged, '.oneOf[[["kind","x"]]].field'],
    ['in the values of a record', (field) => z.record(z.string(), field), '.additionalProperties'],
  ])('a second regex %s is a finding, and its order is not', (_name, place, path) => {
    const reordered = z.string().regex(/z$/).regex(/^a/);
    expect(breaksOf(emitted(place(one)), emitted(place(two)))).toEqual([
      unjudged(path, 'allOf', undefined, [a, b]),
    ]);
    expect(breaksOf(emitted(place(two)), emitted(place(reordered)))).toEqual([]);
  });

  test.each<[string, (field: z.ZodType) => z.ZodType, string]>([
    ['a tuple', (field) => z.tuple([field]), 'prefixItems'],
    ['a pattern-keyed record', (field) => z.looseRecord(one, field), 'patternProperties'],
  ])('a second regex inside %s is a finding, and its order is not', (_name, place, key) => {
    const [before, after, reordered] = [one, two, z.string().regex(/z$/).regex(/^a/)].map((field) =>
      emitted(place(field)),
    );
    expect(breaksOf(before, after)).toEqual([unjudged('', key, before[key], after[key])]);
    expect(breaksOf(after, reordered)).toEqual([]);
  });

  test.each<[string, z.ZodType, z.ZodType, string[]]>([
    [
      'dropping one of two regexes',
      two,
      one,
      [
        'exec input.command: pattern changed from none to "^a"',
        unjudged('', 'allOf', [a, b], undefined),
      ],
    ],
    [
      'replacing one of two regexes',
      two,
      z.string().regex(/^a/).regex(/m/),
      [unjudged('', 'allOf', [a, b], [a, { pattern: 'm' }])],
    ],
    [
      'adding a divisor',
      z.number().multipleOf(2),
      z.number().multipleOf(2).multipleOf(3),
      [unjudged('', 'allOf', undefined, [{ multipleOf: 3 }])],
    ],
    [
      'adding a first divisor',
      z.number(),
      z.number().multipleOf(2),
      [unjudged('', 'multipleOf', undefined, 2)],
    ],
    [
      'folding two divisors into one',
      z.number().multipleOf(2).multipleOf(3),
      z.number().multipleOf(6),
      [unjudged('', 'allOf', [{ multipleOf: 3 }], undefined), unjudged('', 'multipleOf', 2, 6)],
    ],
  ])('%s is a finding', (_name, before, after, lines) => {
    expect(breaksOf(emitted(before), emitted(after))).toEqual(lines);
  });

  test('swapping two string checks is not a finding', () => {
    const before = emitted(z.string().startsWith('a').endsWith('z'));
    const after = emitted(z.string().endsWith('z').startsWith('a'));
    expect(after.allOf).toEqual(before.allOf.toReversed());
    expect(breaksOf(before, after)).toEqual([]);
  });

  test.each<[string, (value: object) => object, string]>([
    [
      'a default',
      (value) => ({ default: value }),
      'default changed from {"allOf":["a","b"]} to {"allOf":["b","a"]}',
    ],
    [
      'a constant',
      (value) => ({ const: value }),
      'constant changed from {"allOf":["a","b"]} to {"allOf":["b","a"]}',
    ],
    ['an enum value', (value) => ({ enum: [value] }), 'enum lost [{"allOf":["a","b"]}]'],
  ])('reordering a list named allOf inside %s is a finding', (_name, place, line) => {
    expect(breaksOf(place({ allOf: ['a', 'b'] }), place({ allOf: ['b', 'a'] }))).toEqual([
      `exec input.command: ${line}`,
    ]);
  });

  test('an allOf entry that holds more than a limit is a finding', () => {
    const fields = { type: 'object', properties: { name: { type: 'string' } } };
    const closed = [{ properties: {}, additionalProperties: false }];
    expect(
      breaksOf({ type: 'string', minLength: 2 }, { type: 'string', allOf: [{ minLength: 5 }] }),
    ).toEqual([unjudged('', 'allOf', undefined, [{ minLength: 5 }])]);
    expect(breaksOf(fields, { ...fields, allOf: closed })).toEqual([
      unjudged('', 'allOf', undefined, closed),
    ]);
  });

  test.each<[string, unknown, unknown]>([
    ['prefixItems', [{ type: 'string' }], [{ type: 'string' }, { type: 'number' }]],
    ['patternProperties', { '^a': { type: 'string' } }, { '^b': { type: 'string' } }],
    ['multipleOf', 0.3, 0.1],
    ['if', { required: ['x'] }, { required: ['y'] }],
    ['then', { required: ['x'] }, { required: ['y'] }],
    ['else', { required: ['x'] }, { required: ['y'] }],
    ['contains', { type: 'string' }, { type: 'number' }],
    ['minContains', 1, 2],
    ['maxContains', 3, 2],
    ['unevaluatedItems', true, false],
    ['unevaluatedProperties', { type: 'string' }, { type: 'number' }],
    ['dependentRequired', { x: ['y'] }, { x: ['z'] }],
    ['dependentSchemas', { x: { required: ['y'] } }, { x: { required: ['z'] } }],
  ])('%s is a finding when added, changed or dropped, and not when unchanged', (key, old, next) => {
    const plain = { type: 'object' };
    const before = { ...plain, [key]: old };
    expect(breaksOf(plain, before)).toEqual([unjudged('', key, undefined, old)]);
    expect(breaksOf(before, { ...plain, [key]: next })).toEqual([unjudged('', key, old, next)]);
    expect(breaksOf(before, plain)).toEqual([unjudged('', key, old, undefined)]);
    expect(breaksOf(before, before)).toEqual([]);
  });

  describe.each(['anyOf', 'oneOf'])('a newly added %s', (key) => {
    const old = { type: 'object', properties: { x: { type: 'string' }, y: { type: 'string' } } };
    const choice = [{ required: ['x'] }, { required: ['y'] }];
    test.each<[string, (schema: object) => object, string]>([
      ['at the top', (schema) => schema, ''],
      ['in a field', (schema) => ({ type: 'object', properties: { field: schema } }), '.field'],
      ['in a list item', (schema) => ({ type: 'array', items: schema }), '.items'],
      [
        'in a variant of a choice',
        (schema) => ({ anyOf: [schema, { type: 'string', minLength: 1 }] }),
        '.anyOf[0]',
      ],
    ])('%s is a finding', (_name, place, path) => {
      const after = { ...old, [key]: choice };
      expect(breaksOf(place(old), place(after))).toEqual([unjudged(path, key, undefined, choice)]);
      expect(breaksOf(place(after), place(after))).toEqual([]);
    });
  });

  test('a new anyOf that keeps the old schema as a variant reports only the type, a new oneOf also itself', () => {
    const old = { type: 'string', minLength: 1 };
    const choice = [old, { type: 'string', maxLength: 5 }];
    const untyped = 'exec input.command: type changed from "string" to none';
    expect(breaksOf(old, { anyOf: choice })).toEqual([untyped]);
    expect(breaksOf(old, { oneOf: choice })).toEqual([
      untyped,
      unjudged('', 'oneOf', undefined, choice),
    ]);
  });

  const query = (schema: object): PublicApiDocument => ({
    paths: {
      '/v1/x': { get: { parameters: [{ in: 'query', name: 'id', schema }], responses: {} } },
    },
  });
  const outcome = (stable: object, base: object, current: object, accepted: string[] = []) =>
    checkPublicApi(
      { kind: 'found', tag: 'v1.3.1', document: JSON.stringify(query(stable)) },
      query(current),
      { 'v1.3.1': accepted },
      () => ({ kind: 'read', tag: 'v1.3.1', major: 1 }),
      { ref: 'base', document: query(base), accepted: { 'v1.3.1': accepted } },
    );
  const c = { pattern: 'm' };
  const strings = (...allOf: object[]) => ({ type: 'string', allOf });

  test('/v1 refuses a second regex, until its line is accepted, and ignores the order', () => {
    const before = { type: 'string', ...a };
    const line = unjudged('', 'allOf', undefined, [a, b]).replace(
      'exec input.command',
      'GET /v1/x parameter query id',
    );
    const refused = outcome(before, before, strings(a, b));
    expect(refused.status).toBe('breaking');
    expect(refused.message).toContain(line);
    expect(outcome(before, before, strings(b, a), [line]).status).toBe('current');
  });

  test('/v1 refuses a further limit where main already changed the same form', () => {
    const before = { type: 'string', ...a };
    expect(outcome(before, strings(a, b), strings(b, a)).status).toBe('reported');
    expect(outcome(before, strings(a, b), strings(a, b, c)).status).toBe('breaking');
  });

  test('outputs keep comparing allOf entry by entry', () => {
    const withOutput = (schema: object) =>
      edited((contract) => {
        contract.tools.exec.outputSchema.properties.stdout = schema;
      });
    const plain = { type: 'string' };
    expect(contractBreaks(withOutput(plain), withOutput(strings(a, b)))).toEqual([]);
    expect(contractBreaks(withOutput(strings(a, b)), withOutput(plain))).toEqual([
      `exec output.stdout.allOf: variant ${JSON.stringify(a)} was removed or changed`,
      `exec output.stdout.allOf: variant ${JSON.stringify(b)} was removed or changed`,
    ]);
    expect(
      contractBreaks(withOutput({ ...plain, multipleOf: 2 }), withOutput({ ...plain, anyOf: [a] })),
    ).toEqual([]);
  });
});

describe('the Cloud tool snapshot without a waiver ledger', () => {
  const run = async (context: TestContext, args: string[], snapshot: string | undefined) => {
    const directory = mkdtempSync(join(tmpdir(), 'ok-contract-freshness-'));
    context.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, 'cloud-tool-contract.json');
    if (args.some((arg) => arg.startsWith('--print-') && arg !== '--print-floor')) {
      vi.stubEnv('PATH', directory);
      vi.stubEnv('OK_STEP_DEADLINE_EPOCH_MS', undefined);
      try {
        const result = runInProcess(args, path);
        expect(existsSync(path)).toBe(false);
        return result;
      } finally {
        vi.unstubAllEnvs();
      }
    }
    const preload = writeToolSnapshotPreload(directory, snapshot, 'missing');
    const result = await runCloudChecker(
      args,
      {
        PATH: directory,
        OK_CLOUD_LANDING_BRANCH: 'main',
        OK_CLOUD_RELEASE_REMOTE: join(directory, 'absent'),
      },
      context,
      CHECK_SCRIPT,
      preload,
    );
    if (snapshot === undefined) expect(existsSync(path)).toBe(false);
    else expect(readFileSync(path, 'utf8')).toBe(snapshot);
    return result;
  };

  test('--check --freshness-only reports the omitted release check on a fresh snapshot', async (context) => {
    const result = await run(context, ['--check', '--freshness-only'], currentSnapshot());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      'Cloud tool snapshot freshness checked; Cloud release compatibility omitted (--freshness-only).\n',
    );
  });

  test.for(['stale', 'missing'])(
    '--check --freshness-only refuses a %s snapshot',
    async (state, context) => {
      const snapshot = state === 'stale' ? currentSnapshot().trimEnd() : undefined;
      const result = await run(context, ['--check', '--freshness-only'], snapshot);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `cloud-tool-contract.json is ${state}. Run: pnpm --dir packages/server run cloud-contract:write && pnpm --dir packages/cli run local-tool-contract:write && pnpm --dir packages/server run cloud-contract:check && pnpm --dir packages/cli run local-tool-contract:check`,
      );
    },
  );

  test('--check --freshness-only names the snapshot it could not parse instead of advising cloud-contract:write', async (context) => {
    const result = await run(context, ['--check', '--freshness-only'], '{');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      /^::error::cloud-tool-contract\.json is not valid JSON \(.+\)\.\n$/,
    );
    expect(result.stderr).not.toContain('cloud-contract:write');
  });

  test.for([
    '--freshness-only',
    '--check --freshness-only --base HEAD',
    '--check --freshness-only --base=HEAD',
    '--check --freshness-only --print',
    '--check --freshness-only --print-floor',
    '--check --freshness-only --print-fragment-format',
    '--check --freshness-only --print-release-baseline',
    '--check --freshness-only --print-served-release-baseline',
  ])('rejects incompatible flags %s without writing', async (flags, context) => {
    const result = await run(context, flags.split(' '), undefined);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Usage: --check --freshness-only');
  });
});

describe('the snapshot read at --base', () => {
  const check = (
    context: TestContext,
    ref: string,
    env: NodeJS.ProcessEnv = process.env,
    preload?: string,
  ) => runCloudChecker(['--check', `--base=${ref}`], env, context, CHECK_SCRIPT, preload);

  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith('GIT_') &&
        !key.startsWith('GITHUB_') &&
        key !== 'OK_CLOUD_RELEASE_BASELINE_TAG' &&
        key !== 'OK_CLOUD_LANDING_BRANCH',
    ),
  );

  const inScratchRepo = async <T>(use: (gitDir: string) => T | Promise<T>): Promise<T> => {
    const repo = mkdtempSync(join(tmpdir(), 'ok-contract-base-'));
    try {
      expect(fixtureGit(['init', '-q', repo], { env: gitEnv }).status).toBe(0);
      return await use(join(repo, '.git'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  };

  test('a base commit without the snapshot leaves only the committed snapshot to check', async (context) => {
    const run = await inScratchRepo((gitDir) => {
      const preload = writeToolSnapshotPreload(join(gitDir, '..'), currentSnapshot());
      return check(
        context,
        '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
        { ...gitEnv, GIT_DIR: gitDir, OK_CLOUD_RELEASE_REMOTE: gitDir },
        preload,
      );
    });
    expect(run.stdout).toMatch(
      /cloud-tool-contract\.json is current\.\nNo OpenKnowledge Cloud release is tagged, so no released app uses the Cloud API\.\n$/,
    );
    expect(run.status).toBe(0);
  });

  test('a base snapshot that is not JSON fails with one annotation naming the file and the base', async (context) => {
    let base = '';
    const run = await inScratchRepo((gitDir) => {
      const git = (args: string[], input: string) =>
        fixtureGit(['--git-dir', gitDir, ...args], { env: gitEnv, input }).stdout.trim();
      const blob = git(['hash-object', '-w', '--stdin'], 'not json\n');
      base = git(['mktree'], `100644 blob ${blob}\tcloud-tool-contract.json\n`);
      return check(
        context,
        base,
        { ...gitEnv, GIT_DIR: gitDir, OK_CLOUD_RELEASE_REMOTE: gitDir },
        writeToolSnapshotPreload(join(gitDir, '..'), currentSnapshot()),
      );
    });
    expect(run.stderr).toContain(
      `::error::cloud-tool-contract.json at ${base} is not valid JSON (`,
    );
    expect(run.stderr).not.toMatch(/^\s+at /m);
    expect(run.status).toBe(1);
  });

  const recordGitAllowances = (context: TestContext) => {
    const directory = mkdtempSync(join(tmpdir(), 'ok-git-allowances-'));
    context.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const log = join(directory, 'allowances');
    const preload = join(directory, 'git-allowances.mjs');
    writeFileSync(log, '');
    writeFileSync(
      preload,
      `import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const { spawnSync } = childProcess;
childProcess.spawnSync = (command, args, options) => {
  if (command === 'git') appendFileSync(${JSON.stringify(log)}, args[0] + ' ' + options?.timeout + '\\n');
  return spawnSync(command, args, options);
};
syncBuiltinESMExports();
`,
    );
    return { preload, allowances: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
  };

  test('a base the check cannot read fails with one annotation naming the ref and the git error, each read under the 60-second default allowance', async (context) => {
    const { OK_STEP_DEADLINE_EPOCH_MS: _deadline, ...env } = process.env;
    const recorder = recordGitAllowances(context);
    const run = await check(
      context,
      '0'.repeat(40),
      { ...env, OK_CLOUD_RELEASE_REMOTE: 'no-such-remote' },
      recorder.preload,
    );
    expect(run.stderr).toMatch(
      /^::error::Could not read cloud-tool-contract\.json at 0{40}: fatal:/,
    );
    expect(run.stderr).not.toMatch(/^\s+at /m);
    expect(run.status).toBe(1);
    expect(recorder.allowances()).toEqual(['show 60000', 'ls-tree 60000']);
  });
});

describe('the deploy-time Cloud app floor', () => {
  const published = '2026-12-01T00:00:00.000Z';
  test('a failed release listing fails instead of reporting no floor', () => {
    expect(() =>
      resolveCloudAppFloor({
        readReleases: () => {
          throw new Error('HTTP 401: Bad credentials');
        },
      }),
    ).toThrow('HTTP 401: Bad credentials');
  });

  const outsidePullRequest = (): NodeJS.ProcessEnv => {
    const { GITHUB_BASE_REF: _base, ...env } = process.env;
    return env;
  };
  const createFloorCheckout = (context: TestContext) => {
    const repo = mkdtempSync(join(tmpdir(), 'ok-floor-checkout-'));
    context.onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
    const gitEnv = {
      ...isolatedEnv,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
    };
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: repo,
        env: gitEnv,
        encoding: 'utf8',
        input: '',
        timeout: FIXTURE_GIT_LIMIT_MS,
        killSignal: 'SIGKILL',
      }).trim();
    git('init', '-q', '--template=', '--object-format=sha1');
    const head = git('commit-tree', git('mktree'), '-m', 'Cloud app floor fixture');
    git('update-ref', 'HEAD', head);
    return {
      head,
      env: { ...isolatedEnv, GIT_DIR: join(repo, '.git'), GIT_WORK_TREE: OK_ROOT },
    };
  };
  const clockOrigin = Date.UTC(2026, 0, 1);
  function runListingInProcess(path: string, callLog: string, env: NodeJS.ProcessEnv) {
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    try {
      vi.stubEnv('PATH', path);
      vi.stubEnv('OK_TEST_GH_CALL_LOG', callLog);
      vi.stubEnv(
        'OK_STEP_DEADLINE_EPOCH_MS',
        env.OK_STEP_DEADLINE_EPOCH_MS ?? String(Date.now() + 15_000),
      );
      vi.stubEnv('OK_CLOUD_CHECKER_TRACE_FILE', undefined);
      for (const key of ['OK_TEST_STATUS', 'OK_TEST_GH_ERROR', 'PERSISTENT', 'BAD_PAGE'])
        vi.stubEnv(key, env[key]);
      return runInProcess(['--print-floor'], join(callLog, '..', 'cloud-tool-contract.json'));
    } finally {
      wait.mockRestore();
      vi.unstubAllEnvs();
    }
  }

  const printFloorWithGh = async (
    context: TestContext,
    ghScript: string,
    env: NodeJS.ProcessEnv = outsidePullRequest(),
    execution?: readonly number[] | 'in-process',
    args: readonly string[] = ['--print-floor'],
  ) => {
    const readElapsedMs = execution === 'in-process' ? undefined : execution;
    const bin = mkdtempSync(join(tmpdir(), 'ok-gh-stub-'));
    try {
      const callLog = join(bin, 'calls');
      writeFileSync(callLog, '');
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "$OK_TEST_GH_CALL_LOG" || exit 1\n${ghScript}\n`,
        { mode: 0o755 },
      );
      const timeouts = join(bin, 'timeouts');
      const preload = join(bin, 'retry-clock.mjs');
      if (execution !== 'in-process') {
        if (readElapsedMs) writeFileSync(timeouts, '');
        const clock = readElapsedMs
          ? `
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const readTimes = ${JSON.stringify(readElapsedMs)};
Object.defineProperty(performance, 'now', { value: () => elapsed });
Date.now = () => ${clockOrigin} + elapsed;
const { spawnSync } = childProcess;
childProcess.spawnSync = (command, args, options) => {
  const result = spawnSync(command, args, options);
  if (command === 'gh') {
    appendFileSync(${JSON.stringify(timeouts)}, String(options.timeout) + '\\n');
    elapsed += readTimes.shift() ?? 0;
  }
  return result;
};
syncBuiltinESMExports();
`
          : '';
        writeFileSync(
          preload,
          `
let elapsed = 0;
const nativeWait = Atomics.wait;
Atomics.wait = (array, index, value, timeout) => {
  if (timeout === undefined) return nativeWait(array, index, value);
  elapsed += timeout + Number(process.env.OK_TEST_WAIT_OVERSHOOT_MS ?? 0);
  return 'timed-out';
};
${clock}
`,
        );
      }
      const path = `${bin}${delimiter}${env.PATH ?? ''}`;
      const run =
        execution === 'in-process'
          ? runListingInProcess(path, callLog, env)
          : await runCloudChecker(
              [...args],
              { ...env, PATH: path, OK_TEST_GH_CALL_LOG: callLog },
              context,
              CHECK_SCRIPT,
              preload,
            );
      const ghArgs = readFileSync(callLog, 'utf8').split('\n').filter(Boolean);
      return {
        ...run,
        ghCalls: ghArgs.length,
        ghArgs,
        ghTimeouts: readElapsedMs
          ? readFileSync(timeouts, 'utf8').split('\n').filter(Boolean).map(Number)
          : [],
      };
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  };

  const firstReleasePage = 'repos/{owner}/{repo}/releases?per_page=100';

  test.for([
    [401, 'gh: Bad credentials (HTTP 401)'],
    [429, 'gh: Too Many Requests (HTTP 429)'],
    [404, 'gh: HTTP 404'],
    [404, 'gh: An earlier request failed (HTTP 502)\nNot Found (HTTP 404)'],
  ] as const)('HTTP %i ends the listing after one read (%s)', async ([status, error], context) => {
    const run = await printFloorWithGh(
      context,
      'printf "HTTP/2.0 %s\\r\\n\\r\\n" "$OK_TEST_STATUS"\nprintf "%s\\n" "$OK_TEST_GH_ERROR" >&2\nexit 1',
      { ...isolatedEnv, OK_TEST_STATUS: String(status), OK_TEST_GH_ERROR: error },
      status !== 401 ? 'in-process' : undefined,
    );
    expect(run.ghCalls).toBe(1);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe(
      `::error::Could not list the Cloud app releases: gh api page ${firstReleasePage} failed after 1 request (0 of 2 listing retries used): ${error.replaceAll('\n', '%0A')}\n`,
    );
  });

  test('a multi-line gh error stays on one line in each retry and terminal annotation', async (context) => {
    const run = await printFloorWithGh(context, 'printf "line one%%\\r\\nline two\\n" >&2\nexit 1');
    const cause = 'line one%25%0D%0Aline two';
    expect(run.stderr.trimEnd().split('\n')).toEqual([
      `Cloud contract GitHub read retrying page ${firstReleasePage} (attempt 2): ${cause}`,
      `Cloud contract GitHub read retrying page ${firstReleasePage} (attempt 3): ${cause}`,
      `::error::Could not list the Cloud app releases: gh api page ${firstReleasePage} failed after 3 requests (2 of 2 listing retries used): ${cause}`,
    ]);
    expect(run.stdout).toBe('');
    expect(run.status).toBe(1);
  });

  test('a repeatedly interrupted release listing fails with the signal', async (context) => {
    const run = await printFloorWithGh(context, 'kill -TERM $$');
    expect(run.ghCalls).toBe(3);
    expect(run.stderr.match(/^::error::.*$/gm)).toEqual([
      `::error::Could not list the Cloud app releases: gh api page ${firstReleasePage} failed after 3 requests (2 of 2 listing retries used): gh was stopped by SIGTERM`,
    ]);
    expect(run.stdout).toBe('');
    expect(run.status).toBe(1);
  });

  test('repeated GitHub server errors report each failed request and the last error', async (context) => {
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'printf "gh: Service Unavailable\\nRequest %d failed (HTTP 503)\\n" "$attempt" >&2',
        'exit 1',
      ].join('\n'),
    );
    expect(run.ghCalls).toBe(3);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.trimEnd().split('\n')).toEqual([
      `Cloud contract GitHub read retrying page ${firstReleasePage} (attempt 2): gh: Service Unavailable%0ARequest 1 failed (HTTP 503)`,
      `Cloud contract GitHub read retrying page ${firstReleasePage} (attempt 3): gh: Service Unavailable%0ARequest 2 failed (HTTP 503)`,
      `::error::Could not list the Cloud app releases: gh api page ${firstReleasePage} failed after 3 requests (2 of 2 listing retries used): gh: Service Unavailable%0ARequest 3 failed (HTTP 503)`,
    ]);
  });

  test('persistent malformed release pages report the request and final parser error', async (context) => {
    const run = await printFloorWithGh(
      context,
      [
        'printf "HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n"',
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'if [ "$attempt" -lt 3 ]; then echo "$OK_TEST_GH_FIRST_ERROR" >&2; else echo "$OK_TEST_GH_ERROR" >&2; fi',
        'exit 1',
      ].join('\n'),
      {
        ...isolatedEnv,
        OK_TEST_GH_FIRST_ERROR: "invalid character 'o' in literal null (expecting 'u')",
        OK_TEST_GH_ERROR: "invalid character '<' looking for beginning of value",
      },
    );
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain(
      "page repos/{owner}/{repo}/releases?per_page=100 failed after 3 requests (2 of 2 listing retries used): HTTP/2.0 502 Bad Gateway: invalid character '<' looking for beginning of value",
    );
  });

  test('a GitHub 404 after a 502 ends --print-floor after the second call', async (context) => {
    const run = await printFloorWithGh(
      context,
      [
        'if [ "$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG")" -eq 1 ]; then',
        '  echo "gh: Server Error (HTTP 502)" >&2',
        'else',
        '  printf "HTTP/2.0 404 Not Found\\r\\n\\r\\n"',
        '  echo "gh: Not Found (HTTP 404)" >&2',
        'fi',
        'exit 1',
      ].join('\n'),
    );
    expect(run.ghCalls).toBe(2);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.trimEnd().split('\n')).toEqual([
      `Cloud contract GitHub read retrying page ${firstReleasePage} (attempt 2): gh: Server Error (HTTP 502)`,
      `::error::Could not list the Cloud app releases: gh api page ${firstReleasePage} failed after 2 requests (1 of 2 listing retries used): gh: Not Found (HTTP 404)`,
    ]);
  });

  test('a listed Cloud release without a publication date fails the read instead of being skipped', () => {
    expect(() =>
      resolveCloudAppFloor({
        readReleases: () => `v1.0.0-cloud.1\t${published}\nv2.0.0-cloud.5\t\n`,
      }),
    ).toThrow('v2.0.0-cloud.5');
  });

  test('the first release of a new major is the floor as soon as it is published', () => {
    expect(
      resolveCloudAppFloor({
        readReleases: () =>
          [
            `v2.0.0-cloud.9\t${published}`,
            `v1.0.0-cloud.2\t${published}`,
            `v1.0.0-cloud.1\t${published}`,
            `v0.9.0-cloud.1\t${published}`,
            `v3.0.0\t${published}`,
          ].join('\n'),
      }),
    ).toBe('2.0.0-cloud.9');
  });

  const zeroMajor = [
    `v0.89.7-cloud.14331\t${published}`,
    `v0.89.7-cloud.14310\t${published}`,
    `v0.89.6-cloud.13503\t${published}`,
  ].join('\n');

  test('before 1.0 the first release of the newest minor is the floor', () => {
    expect(
      resolveCloudAppFloor({
        readReleases: () =>
          [
            `v0.90.1-cloud.15002\t${published}`,
            `v0.90.1-cloud.15001\t${published}`,
            zeroMajor,
          ].join('\n'),
      }),
    ).toBe('0.90.1-cloud.15001');
  });

  test("patch releases keep the floor at the minor's first release", () => {
    expect(resolveCloudAppFloor({ readReleases: () => zeroMajor })).toBe('0.89.6-cloud.13503');
  });

  test('a build number is compared as a number, not as text', () => {
    expect(
      resolveCloudAppFloor({
        readReleases: () => `v0.89.7-cloud.10000\t${published}\nv0.89.7-cloud.9999\t${published}\n`,
      }),
    ).toBe('0.89.7-cloud.9999');
  });

  test('a break-glass release, which carries no Linux packages, can never be the floor', () => {
    expect(
      resolveCloudAppFloor({
        readReleases: () =>
          `v0.89.7-cloud.10000\t${published}\nv0.89.7-cloud.9999.1\t${published}\n`,
      }),
    ).toBe('0.89.7-cloud.10000');
  });

  test('with no published Cloud release there is no floor', () => {
    expect(resolveCloudAppFloor({ readReleases: () => '' })).toBeNull();
  });

  const releasePageUrl = (page: number) =>
    `https://api.github.com/repositories/1258203278/releases?per_page=100&page=${page}`;
  const releasePageLinks = (page: number, lastPage: number) => {
    const link = (target: number, rel: string) => `<${releasePageUrl(target)}>; rel="${rel}"`;
    return [
      ...(page > 1 ? [link(page - 1, 'prev')] : []),
      ...(page < lastPage ? [link(page + 1, 'next'), link(lastPage, 'last')] : []),
      ...(page > 1 ? [link(1, 'first')] : []),
    ].join(', ');
  };

  const listedPage = (
    rows: readonly (readonly [string, string])[],
    links?: string,
    color = false,
  ) => {
    const header = (name: string) => (color ? `\\033[1;34m${name}\\033[m` : name);
    return [
      'include_headers=false',
      'for argument in "$@"; do',
      '  case "$argument" in',
      '    --include) include_headers=true ;;',
      '    --paginate|--paginate=1|--paginate=[tT]|--paginate=[tT]rue|--paginate=TRUE)',
      '      echo "unrecorded gh release arguments: $*" >&2; exit 1 ;;',
      '  esac',
      'done',
      'if [ "$include_headers" = true ]; then',
      `  printf 'HTTP/2.0 200 OK\\n${header('Content-Type')}: application/json; charset=utf-8\\r\\n'`,
      links ? `  printf '${header('Link')}: %s\\r\\n' '${links}'` : '',
      "  printf '\\r\\n'",
      'fi',
      'while [ "$#" -gt 0 ] && [ "$1" != --jq ]; do shift; done',
      'projection=$2',
      'case "$projection" in',
      `  '.[] | select(.draft | not) | .tag_name') ${rows.map(([version]) => `echo 'v${version}'`).join('; ') || ':'} ;;`,
      `  '.[] | select(.draft | not) | [.tag_name, .published_at // ""] | @tsv') ${rows.map(([version, at]) => `printf 'v%s\\t%s\\n' '${version}' '${at}'`).join('; ') || ':'} ;;`,
      '  *) echo "unrecorded release projection: $projection" >&2; exit 1 ;;',
      'esac',
    ].join('\n');
  };

  const listedBy = (...rows: readonly (readonly [string, string])[]) => listedPage(rows);

  for (const [response, cause] of [
    ['HTTP/2.0 204 No Content\r\n\r\n', 'HTTP/2.0 204'],
    ['HTTP/2.0 206 Partial Content\r\n\r\nv9.0.0-cloud.1', 'HTTP/2.0 206'],
    ['HTTP/2.0 200 OK\r\nbroken header\r\n\r\n', 'unreadable HTTP header'],
  ]) {
    test.for([false, true])(
      `unusable release page (${cause}), persistent: %s`,
      async (persistent, context) => {
        const listing = listedBy(['1.2.3-cloud.4', published]);
        const run = await printFloorWithGh(
          context,
          [
            'if [ "$PERSISTENT" = true ] || [ "$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG")" -eq 1 ]; then',
            '  printf "%s" "$BAD_PAGE"; exit 0',
            'fi',
            listing,
          ].join('\n'),
          { ...isolatedEnv, BAD_PAGE: response, PERSISTENT: String(persistent) },
          cause !== 'HTTP/2.0 204' ? 'in-process' : undefined,
        );
        const pages = run.ghArgs.map((args) => args.split(' ')[2]);
        if (persistent) {
          expect(pages).toEqual([firstReleasePage, firstReleasePage, firstReleasePage]);
          expect(run.status).toBe(1);
          expect(run.stdout).toBe('');
          const terminal = run.stderr.trimEnd().split('\n').at(-1);
          expect(terminal).toMatch(/^::error::/);
          expect(terminal).toContain(firstReleasePage);
          expect(terminal).toContain(cause);
        } else {
          expect(pages).toEqual([
            firstReleasePage,
            firstReleasePage,
            'repos/inkeep/openknowledge/releases?per_page=100',
          ]);
          expect(run.status).toBe(0);
          expect(run.stdout).toBe('1.2.3-cloud.4');
        }
      },
    );
  }

  test.for(['bad', String(clockOrigin)])(
    'invalid or expired caller deadline %s refuses before a listing',
    async (deadline, context) => {
      const run = await printFloorWithGh(
        context,
        listedBy(),
        {
          ...isolatedEnv,
          OK_STEP_DEADLINE_EPOCH_MS: deadline,
        },
        [],
      );
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.ghCalls).toBe(0);
      expect(run.stderr).toMatch(/^::error::.*deadline/im);
    },
  );

  test('the feed gets only the time left after the first listing', async (context) => {
    const run = await printFloorWithGh(
      context,
      [
        'case "$*" in *repos/inkeep/openknowledge/releases*) exec /bin/sleep 4 ;; esac',
        listedBy(['1.2.3-cloud.4', published]),
      ].join('\n'),
      { ...isolatedEnv, OK_STEP_DEADLINE_EPOCH_MS: String(clockOrigin + 28_000) },
      [26_000, 2_000],
    );
    expect(run.ghTimeouts).toEqual([28_000, 2_000]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.trimEnd().split('\n').at(-1)).toMatch(
      /^::error::.*gh api.*repos\/inkeep\/openknowledge.*ETIMEDOUT/,
    );
  });

  test('a transient page failure with no time for backoff keeps its command and cause', async (context) => {
    const run = await printFloorWithGh(
      context,
      'echo "lost response" >&2; exit 1',
      {
        ...isolatedEnv,
        OK_STEP_DEADLINE_EPOCH_MS: String(clockOrigin + 28_000),
      },
      [27_000],
    );
    expect(run.ghCalls).toBe(1);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.trimEnd().split('\n')).toEqual([
      `::error::Could not list the Cloud app releases: gh api page ${firstReleasePage} failed after 1 request (0 of 2 listing retries used): lost response (caller deadline left no time to retry)`,
    ]);
  });

  test('a backoff that ends at the caller deadline reports the deadline as what stopped the retry', async (context) => {
    const run = await printFloorWithGh(
      context,
      'echo "lost response" >&2; exit 1',
      {
        ...isolatedEnv,
        OK_STEP_DEADLINE_EPOCH_MS: String(clockOrigin + 28_000),
        OK_TEST_WAIT_OVERSHOOT_MS: '1000',
      },
      [25_000],
    );
    expect(run.ghTimeouts).toEqual([28_000]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.trimEnd().split('\n')).toEqual([
      `Cloud contract GitHub read retrying page ${firstReleasePage} (attempt 2): lost response`,
      `::error::Could not list the Cloud app releases: gh api page ${firstReleasePage} failed after 1 request (0 of 2 listing retries used): lost response (caller deadline left no time to retry)`,
    ]);
  });

  test('a feed response completed after the caller deadline cannot publish a floor', async (context) => {
    const run = await printFloorWithGh(
      context,
      listedBy(['1.2.3-cloud.4', published]),
      {
        ...isolatedEnv,
        OK_STEP_DEADLINE_EPOCH_MS: String(clockOrigin + 28_000),
      },
      [26_000, 3_000],
    );
    expect(run.ghCalls).toBe(2);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.trimEnd().split('\n').at(-1)).toMatch(
      /^::error::.*gh api.*repos\/inkeep\/openknowledge.*deadline/i,
    );
  });

  const answeredBy = (
    rows: readonly (readonly [string, string])[],
    compares: Readonly<Record<string, string>> = {},
  ) =>
    [
      'case "$*" in',
      ...Object.entries(compares).map(([range, reply]) => `  *"/compare/${range} "*) ${reply} ;;`),
      `  *"/commits?"*) echo '${'f'.repeat(40)}' ;;`,
      `  *"...feature/preview "*) printf 'ahead\\t2000-01-01T00:00:00Z\\n' ;;`,
      `  *"/compare/"*) printf 'behind\\t2000-01-01T00:00:00Z\\n' ;;`,
      '  *"/releases?"*)',
      listedBy(...rows),
      '    ;;',
      '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
      'esac',
    ].join('\n');

  test('--print-fragment-format counts only the releases also published on the update feed', async (context) => {
    const { env } = createFloorCheckout(context);
    const raised = 'c'.repeat(40);
    const earlier = 'e'.repeat(40);
    const scratch = mkdtempSync(join(tmpdir(), 'ok-format-history-'));
    context.onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const current = join(PACKAGE_DIR, '..', 'core', 'src', 'protocol-version.ts');
    const previous = join(scratch, 'previous.ts');
    writeFileSync(previous, declaring(FRAGMENT_FORMAT_VERSION - 1));
    const run = (feedListing: string) =>
      printFloorWithGh(
        context,
        [
          'case "$*" in',
          `  *"repos/inkeep/openknowledge/releases?"*) ${feedListing} ;;`,
          `  *"/commits?"*) printf '%s\\n' '${raised}' '${earlier}' ;;`,
          `  *"protocol-version.ts?ref=${raised}") cat '${current}' ;;`,
          `  *"protocol-version.ts?ref=${earlier}") cat '${previous}' ;;`,
          `  *"/compare/${raised}...main "*) printf 'ahead\\t2000-01-01T00:00:00Z\\n' ;;`,
          `  *"/compare/${raised}...v9.0.0-cloud.5 "*) printf 'ahead\\t2000-01-01T00:00:00Z\\n' ;;`,
          '  *"/releases?"*)',
          listedBy(['9.0.0-cloud.5', '2001-01-01T00:00:00Z']),
          '    ;;',
          '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
          'esac',
        ].join('\n'),
        env,
        undefined,
        ['--print-fragment-format'],
      );
    const privateOnly = await run(listedBy());
    expect(privateOnly.status, privateOnly.stderr).toBe(0);
    expect(privateOnly.stdout).toBe(String(FRAGMENT_FORMAT_VERSION - 1));
    const onFeed = await run(listedBy(['9.0.0-cloud.5', '2001-01-01T00:00:00Z']));
    expect(onFeed.status, onFeed.stderr).toBe(0);
    expect(onFeed.stdout).toBe(String(FRAGMENT_FORMAT_VERSION));
  });

  test('--print-floor fails while Cloud releases are published but none of them is on the update feed', async (context) => {
    const version = '0.89.7-cloud.14310';
    const env = isolatedEnv;
    const run = await printFloorWithGh(
      context,
      [
        'case "$*" in',
        `  *"repos/inkeep/openknowledge/releases?"*) ${listedBy()}; exit 0 ;;`,
        'esac',
        answeredBy([[version, '2001-01-01T00:00:00Z']]),
      ].join('\n'),
      env,
    );
    expect(run.stderr).toContain('none of them is on the update feed, inkeep/openknowledge');
    expect(run.stdout).toBe('');
    expect(run.status).toBe(1);
  });

  test('--print-floor names the newer breaking release it left out because the update feed lacks it', async (context) => {
    const onFeed = [
      ['0.89.22-cloud.23465', '2001-01-02T00:00:00Z'],
      ['0.89.14-cloud.18155', '2001-01-01T00:00:00Z'],
    ] as const;
    const run = await printFloorWithGh(
      context,
      [
        'case "$*" in',
        `  *"repos/inkeep/openknowledge/releases?"*) ${listedBy(...onFeed)}; exit 0 ;;`,
        'esac',
        answeredBy([['0.90.0-cloud.25000', '2001-01-03T00:00:00Z'], ...onFeed]),
      ].join('\n'),
      isolatedEnv,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('0.89.14-cloud.18155');
    expect(run.stderr).toContain(
      'Cloud release 0.90.0-cloud.25000 is not on the update feed, inkeep/openknowledge, yet; the floor moves to it at the first deploy after its public copy lands there.',
    );
  });

  test('a gh release listing recovers on the third attempt after two GitHub 502s', async (context) => {
    const version = '0.89.7-cloud.14310';
    const env = isolatedEnv;
    const run = await printFloorWithGh(
      context,
      [
        'if [ "$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG")" -le 2 ]; then',
        listedBy(['999.0.1-cloud.1', '2001-01-01T00:00:00Z']),
        '  echo "gh: Server Error (HTTP 502)" >&2',
        '  exit 1',
        'fi',
        answeredBy([[version, '2001-01-01T00:00:00Z']]),
      ].join('\n'),
      env,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(version);
    expect(run.stderr).not.toContain('::error::');
  });

  test('gh prints plain output for a caller whose terminal forces color', async (context) => {
    const version = '0.89.7-cloud.14310';
    const run = await printFloorWithGh(
      context,
      [
        'case "$GH_FORCE_TTY$CLICOLOR_FORCE" in ""|0) ;; *) echo "gh colored its output" >&2; exit 1 ;; esac',
        answeredBy([[version, '2001-01-01T00:00:00Z']]),
      ].join('\n'),
      { ...isolatedEnv, CLICOLOR_FORCE: '1', GH_FORCE_TTY: '100%' },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(version);
  });

  test.for(['{owner}/{repo}', 'inkeep/openknowledge'])(
    'the floor uses releases on both sides of an empty page and retries only the failed page on %s',
    async (repository, context) => {
      const env = isolatedEnv;
      const old = '2001-01-01T00:00:00Z';
      const prefix = [
        ['7.1.0-cloud.1', old],
        ['6.0.0-cloud.1', old],
      ] as const;
      const suffix = [['7.0.0-cloud.1', new Date().toISOString()]] as const;
      const first = `repos/${repository}/releases?`;
      const color = repository === 'inkeep/openknowledge';
      const middle = releasePageUrl(2);
      const last = releasePageUrl(3);
      const run = await printFloorWithGh(
        context,
        [
          'case "$*" in',
          `  *"${first}"*) ${listedPage(prefix, releasePageLinks(1, 3), color)}; exit 0 ;;`,
          `  *"${middle}"*)`,
          '    if [ ! -e "$0.failed" ]; then',
          '      : > "$0.failed" || exit 1',
          '      printf "HTTP/2.0 408 Request Timeout\\r\\n\\r\\n"',
          '      echo "gh: Request Timeout (HTTP 408)" >&2; exit 1',
          '    fi',
          listedPage([], releasePageLinks(2, 3), color),
          '    exit 0 ;;',
          `  *"${last}"*) ${listedPage(suffix, releasePageLinks(3, 3), color)}; exit 0 ;;`,
          'esac',
          answeredBy([...prefix, ...suffix]),
        ].join('\n'),
        env,
      );
      expect(run.stderr).toContain('gh: Request Timeout (HTTP 408)');
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe('7.0.0-cloud.1');
      expect(run.ghArgs.filter((args) => args.includes(first))).toHaveLength(1);
      expect(run.ghArgs.filter((args) => args.split(' ').includes(middle))).toHaveLength(2);
      expect(run.ghArgs.filter((args) => args.split(' ').includes(last))).toHaveLength(1);
    },
  );

  test('a third transient error in one release listing fails even when it occurs on a different page', async (context) => {
    const env = isolatedEnv;
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'case "$((attempt))" in',
        `  2) ${listedPage([], releasePageLinks(1, 3))}; exit 0 ;;`,
        `  4) ${listedPage([], releasePageLinks(2, 3))}; exit 0 ;;`,
        'esac',
        'printf "gh: request %d failed (HTTP 502)\\n" "$attempt" >&2; exit 1',
      ].join('\n'),
      env,
    );
    expect(run.ghCalls).toBe(5);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain(
      `::error::Could not list the Cloud app releases: gh api page ${releasePageUrl(3)} failed after 1 request (2 of 2 listing retries used): gh: request 5 failed (HTTP 502)`,
    );
  });

  test('first reads after a page retry use the remaining listing allowance', async (context) => {
    const env = isolatedEnv;
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'case "$((attempt))" in',
        `  1) ${listedPage([], releasePageLinks(1, 4))} ;;`,
        '  2) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;',
        `  3) ${listedPage([], releasePageLinks(2, 4))} ;;`,
        `  4) ${listedPage([], releasePageLinks(3, 4))} ;;`,
        '  *) echo "read past deadline" >&2; exit 1 ;;',
        'esac',
      ].join('\n'),
      env,
      [40_000, 10_000, 14_000, 10_000],
    );
    expect(run.ghTimeouts).toEqual([60_000, 20_000, 15_000, 10_000]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain(
      `::error::Could not list the Cloud app releases: gh api listing did not complete (first-pass allowance 60000ms); no time left to read page ${releasePageUrl(4)}.`,
    );
  });

  test('unreadable release response framing fails the floor check', async (context) => {
    const env = isolatedEnv;
    const run = await printFloorWithGh(context, "printf 'v7.1.0-cloud.1\\n'", env);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('::error::Could not list the Cloud app releases:');
    expect(run.stderr).toContain('HTTP');
  });

  test('a bare GitHub 502 recovers and --print-floor logs the retried errors on one line', async (context) => {
    const version = '0.89.7-cloud.14310';
    const env = isolatedEnv;
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'case "$((attempt))" in',
        '  1) echo "gh: HTTP 502" >&2; exit 1 ;;',
        '  2) printf "gh: Service Unavailable\\nTry again (HTTP 503)\\n" >&2; exit 1 ;;',
        'esac',
        answeredBy([[version, '2001-01-01T00:00:00Z']]),
      ].join('\n'),
      env,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(version);
    expect(run.stderr.match(/^Cloud contract GitHub read recovered .*$/gm)).toEqual([
      'Cloud contract GitHub read recovered after 3 requests for page repos/{owner}/{repo}/releases?per_page=100 (list the Cloud app releases): gh: HTTP 502 | gh: Service Unavailable%0ATry again (HTTP 503)',
    ]);
  });

  test.for([
    ['incomplete JSON', 'unexpected end of JSON input'],
    ['a truncated response body', 'unexpected EOF'],
    [
      'a GitHub parser error without a status',
      "invalid character '<' looking for beginning of value",
    ],

    [
      'a 502 mentioned only in the diagnostic',
      'gh: An earlier call returned (HTTP 502) while listing releases',
    ],
    ['a malformed response body', "invalid character 'o' in literal null (expecting 'u')"],
    [
      'a connection error',
      'Get "https://api.github.com/repos/fixture/example/releases": connection reset by peer',
    ],
    ['a network timeout', 'net/http: TLS handshake timeout'],
    [
      'a reset while reading the response body',
      'read tcp 127.0.0.1:1234->127.0.0.1:4321: read: connection reset by peer',
    ],
    ['a corrupt compressed body', 'gzip: invalid header'],
  ] as const)(
    'a release listing gh answers with %s is read again and recovers',
    async ([, error], context) => {
      const version = '0.89.7-cloud.14310';
      const env = { ...isolatedEnv, OK_TEST_GH_ERROR: error };
      const run = await printFloorWithGh(
        context,
        [
          'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
          'if [ "$((attempt))" -eq 1 ]; then',
          '  printf "%s\\n" "$OK_TEST_GH_ERROR" >&2; exit 1',
          'fi',
          answeredBy([[version, '2001-01-01T00:00:00Z']]),
        ].join('\n'),
        env,
        error !== 'unexpected EOF' ? 'in-process' : undefined,
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe(version);
      expect(run.stderr).toContain(error);
    },
  );

  test('an unretried --print-floor run has no GitHub recovery line', async (context) => {
    const version = '0.89.7-cloud.14310';
    const env = isolatedEnv;
    const run = await printFloorWithGh(
      context,
      answeredBy([[version, '2001-01-01T00:00:00Z']]),
      env,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(version);
    expect(run.stderr).not.toContain('Cloud contract GitHub read recovered');
  });

  test('successful reads spend one invocation retry budget and clip the last retry allowance', async (context) => {
    const { env } = createFloorCheckout(context);
    const raised = 'c'.repeat(40);
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'if [ "$((attempt % 2))" -eq 1 ]; then',
        '  echo "gh: Server Error (HTTP 502)" >&2',
        '  exit 1',
        'fi',
        'case "$*" in',
        `  *"/commits?"*) echo '${raised}' ;;`,
        '  *"/releases?"*)',
        listedBy(['1.0.0-cloud.1', '2001-01-01T00:00:00Z']),
        '    ;;',
        '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
        'esac',
      ].join('\n'),
      env,
      [20_000, 12_000, 20_000, 12_000, 20_000, 10_000, 20_000],
      ['--print-fragment-format'],
    );
    expect(run.ghCalls).toBe(7);
    expect(run.ghTimeouts).toEqual([60_000, 15_000, 60_000, 15_000, 60_000, 10_000, 60_000]);
    expect(run.stderr.match(/^Cloud contract GitHub read recovered .*$/gm)).toHaveLength(3);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.match(/^::error::.*$/gm)).toEqual([
      `::error::Could not read packages/core/src/protocol-version.ts at ${raised} after 1 attempt: gh: Server Error (HTTP 502) (invocation retry budget exhausted)`,
    ]);
  });

  test('a retry the spent budget cuts short reports the exhausted budget when its gh call does not complete', async (context) => {
    const env = isolatedEnv;
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'case "$((attempt))" in',
        '  1|2|4) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;',
        `  3) ${listedBy(['1.0.0-cloud.1', '2001-01-01T00:00:00Z'])}; exit 0 ;;`,
        'esac',
        'exec /bin/sleep 60',
      ].join('\n'),
      env,
      [20_000, 15_000, 15_000, 20_000, 1_000],
    );
    expect(run.ghTimeouts).toEqual([60_000, 15_000, 15_000, 60_000, 1_000]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.match(/^::error::.*$/gm)).toEqual([
      expect.stringMatching(
        /^::error::Could not list the Cloud app releases on inkeep\/openknowledge: gh api page repos\/inkeep\/openknowledge\/releases\?per_page=100 failed after 2 requests \(1 of 2 listing retries used\): gh api .* did not complete \(allowance 1000ms, elapsed \d+ms\): .* \(invocation retry budget exhausted\)$/,
      ),
    ]);
  });

  test('a last retry with a shortened allowance that gets a prompt unusable page reports the listing retries, not the budget', async (context) => {
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'case "$((attempt))" in',
        '  1|2|4|5) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;',
        `  3) ${listedBy(['1.0.0-cloud.1', '2001-01-01T00:00:00Z'])}; exit 0 ;;`,
        'esac',
        "printf 'HTTP/2.0 204 No Content\\r\\n\\r\\n'",
      ].join('\n'),
      isolatedEnv,
      [20_000, 3_000, 3_000, 20_000, 15_000, 0],
    );
    expect(run.ghTimeouts).toEqual([60_000, 15_000, 15_000, 60_000, 15_000, 5_000]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.match(/^::error::.*$/gm)).toEqual([
      '::error::Could not list the Cloud app releases on inkeep/openknowledge: gh api page repos/inkeep/openknowledge/releases?per_page=100 failed after 3 requests (2 of 2 listing retries used): gh api returned HTTP/2.0 204 without a usable HTTP 200 response.',
    ]);
  });

  test('a retry with its full allowance that gh does not complete reports no exhausted budget', async (context) => {
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'if [ "$((attempt))" -eq 1 ]; then',
        '  echo "gh: Server Error (HTTP 502)" >&2',
        '  exit 1',
        'fi',
        'kill -TERM $$',
      ].join('\n'),
      outsidePullRequest(),
      [20_000, 15_000],
    );
    expect(run.ghTimeouts).toEqual([60_000, 15_000, 15_000]);
    expect(run.stderr.match(/^::error::.*$/gm)).toEqual([
      `::error::Could not list the Cloud app releases: gh api page ${firstReleasePage} failed after 3 requests (2 of 2 listing retries used): gh was stopped by SIGTERM`,
    ]);
    expect(run.stdout).toBe('');
    expect(run.status).toBe(1);
  });

  test('a last retry the caller deadline cuts short reports the deadline when its gh call does not complete', async (context) => {
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'case "$((attempt))" in',
        '  1|2) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;',
        'esac',
        'exec /bin/sleep 60',
      ].join('\n'),
      { ...isolatedEnv, OK_STEP_DEADLINE_EPOCH_MS: String(clockOrigin + 31_000) },
      [20_000, 3_000, 1_000],
    );
    expect(run.ghTimeouts).toEqual([31_000, 9_000, 1_000]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.match(/^::error::.*$/gm)).toEqual([
      expect.stringMatching(
        /^::error::Could not list the Cloud app releases: gh api page repos\/\{owner\}\/\{repo\}\/releases\?per_page=100 failed after 3 requests \(2 of 2 listing retries used\): gh api .* did not complete \(allowance 1000ms, elapsed \d+ms\): .* \(caller deadline left no time to retry\)$/,
      ),
    ]);
  });

  test('a last retry whose allowance the caller deadline sets below the remaining budget reports the deadline, not the budget', async (context) => {
    const run = await printFloorWithGh(
      context,
      [
        'attempt=$(/usr/bin/wc -l < "$OK_TEST_GH_CALL_LOG") || exit 1',
        'case "$((attempt))" in',
        '  1|2|4|5) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;',
        `  3) ${listedBy(['1.0.0-cloud.1', '2001-01-01T00:00:00Z'])}; exit 0 ;;`,
        'esac',
        'exec /bin/sleep 60',
      ].join('\n'),
      { ...isolatedEnv, OK_STEP_DEADLINE_EPOCH_MS: String(clockOrigin + 79_999) },
      [20_000, 15_000, 6_999, 20_000, 3_000, 1_001],
    );
    expect(run.ghTimeouts).toEqual([60_000, 15_000, 15_000, 31_000, 9_000, 1_000]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr.match(/^::error::.*$/gm)).toEqual([
      expect.stringMatching(
        /^::error::Could not list the Cloud app releases on inkeep\/openknowledge: gh api page repos\/inkeep\/openknowledge\/releases\?per_page=100 failed after 3 requests \(2 of 2 listing retries used\): gh api .* did not complete \(allowance 1000ms, elapsed \d+ms\): .* \(caller deadline left no time to retry\)$/,
      ),
    ]);
  });

  test('a read stopped after GitHub sent a client-error status names that status as what ended the listing', async (context) => {
    const run = await printFloorWithGh(
      context,
      ['printf "HTTP/2.0 404 Not Found\\r\\n\\r\\n"', 'kill -TERM $$'].join('\n'),
      outsidePullRequest(),
    );
    expect(run.ghCalls).toBe(1);
    expect(run.stderr.match(/^::error::.*$/gm)).toEqual([
      `::error::Could not list the Cloud app releases: gh api page ${firstReleasePage} failed after 1 request (0 of 2 listing retries used): HTTP/2.0 404 Not Found: gh was stopped by SIGTERM`,
    ]);
    expect(run.stdout).toBe('');
    expect(run.status).toBe(1);
  });

  test('--print-floor prints the first release of the newest minor', async (context) => {
    const env = isolatedEnv;
    const run = await printFloorWithGh(
      context,
      answeredBy([
        ['0.89.22-cloud.22841', new Date().toISOString()],
        ['0.89.14-cloud.18155', new Date().toISOString()],
        ['0.88.3-cloud.12000', new Date().toISOString()],
      ]),
      env,
    );
    expect(run.stderr).not.toContain('::error::');
    expect(run.stdout).toBe('0.89.14-cloud.18155');
    expect(run.status).toBe(0);
  });
});

const released: PublicApiDocument = {
  components: {
    schemas: {
      Workspace: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          name: { type: 'string' },
          legacyId: { type: 'string', deprecated: true },
          kind: { const: 'workspace' },
        },
        required: ['workspaceId', 'name'],
      },
    },
  },
  paths: {
    '/v1/workspaces': {
      get: {
        parameters: [
          { in: 'query', name: 'cursor', schema: { type: 'string' } },
          { in: 'query', name: 'limit', schema: { type: 'integer', maximum: 100 } },
          { in: 'query', name: 'sort', schema: { type: 'string' } },
          { in: 'query', name: 'q', schema: { type: 'string', pattern: '^[a-z]+$' } },
          { in: 'query', name: 'legacy', schema: { type: 'string', deprecated: true } },
        ],
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    items: { type: 'array', items: { $ref: '#/components/schemas/Workspace' } },
                  },
                  required: ['items'],
                },
              },
            },
          },
        },
      },
    },
    '/v1/brains': {
      post: {
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['name'],
              },
            },
          },
        },
        responses: { '200': { description: 'OK' } },
      },
      patch: {
        requestBody: {
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        responses: { '200': { description: 'OK' } },
      },
    },
    '/v1/legacy-workspaces': {
      get: {
        deprecated: true,
        parameters: [{ in: 'query', name: 'limit', schema: { type: 'integer', maximum: 100 } }],
        responses: { '200': { description: 'OK' } },
      },
    },
    '/v1/members/{memberId}': {
      parameters: [{ in: 'path', name: 'memberId', required: true, schema: { type: 'string' } }],
      delete: { responses: { '204': { description: 'Removed' } } },
    },
  },
};

type ApiEdit = (document: Json) => void;

function apiEdited(edit: ApiEdit): PublicApiDocument {
  const copy = structuredClone(released) as Json;
  edit(copy);
  return copy;
}

describe('a Cloud API change against the latest released app', () => {
  test('compares a parameter, header or response shared under components as if written in place', () => {
    const shared = apiEdited((d) => {
      d.components.responses = { Page: d.paths['/v1/workspaces'].get.responses['200'] };
      d.components.parameters = { Query: d.paths['/v1/workspaces'].get.parameters[3] };
      d.paths['/v1/workspaces'].get.responses['200'] = { $ref: '#/components/responses/Page' };
      d.paths['/v1/workspaces'].get.parameters[3] = { $ref: '#/components/parameters/Query' };
    });
    expect(publicApiBreaks(released, shared)).toEqual([]);
    expect(publicApiBreaks(shared, released)).toEqual([]);
  });

  test('a credential an operation no longer accepts is a break, and a credential it adds is not', () => {
    const secured = (security: readonly Record<string, string[]>[]) =>
      apiEdited((d) => {
        d.security = [{ OkOAuth: [] }];
        d.paths['/v1/workspaces'].get.security = security;
      });
    const before = secured([{ OkOAuth: [] }, { OkBrowserSession: [] }]);
    expect(
      publicApiBreaks(before, secured([{ OkFirstPartyOAuth: [] }, { OkBrowserSession: [] }])),
    ).toEqual([
      'GET /v1/workspaces security: OkOAuth no longer accepted (now OkBrowserSession | OkFirstPartyOAuth)',
    ]);
    expect(publicApiBreaks(before, secured([{ OkOAuth: [] }]))).toEqual([
      'GET /v1/workspaces security: OkBrowserSession no longer accepted (now OkOAuth)',
    ]);
    expect(publicApiBreaks(before, secured([{ OkBrowserSession: [] }]))).toEqual([
      'GET /v1/workspaces security: OkOAuth no longer accepted (now OkBrowserSession)',
    ]);
    expect(
      publicApiBreaks(
        before,
        secured([{ OkOAuth: [] }, { OkBrowserSession: [] }, { OkUploadPartToken: [] }]),
      ),
    ).toEqual([]);
    expect(publicApiBreaks(secured([]), secured([{ OkOAuth: [] }]))).toEqual([
      'GET /v1/workspaces security: now requires a credential (now OkOAuth)',
    ]);
    expect(publicApiBreaks(before, secured([]))).toEqual([]);
    const inherited = apiEdited((d) => {
      d.security = [{ OkOAuth: [] }];
    });
    expect(publicApiBreaks(inherited, secured([{ OkOAuth: [] }]))).toEqual([]);
  });

  test('a released security scheme that now requires something else is a break, and new wording is not', () => {
    const withScheme = (scheme: Record<string, unknown>) =>
      apiEdited((d) => {
        d.security = [{ OkBrowserSession: [] }];
        d.components.securitySchemes = { OkBrowserSession: scheme };
      });
    const cookie = { type: 'apiKey', in: 'cookie', name: 'session', description: 'The cookie.' };
    expect(
      publicApiBreaks(withScheme(cookie), withScheme({ ...cookie, description: 'Reworded.' })),
    ).toEqual([]);
    expect(publicApiBreaks(withScheme(cookie), withScheme({ ...cookie, name: 'other' }))).toEqual([
      'security scheme OkBrowserSession: changed from {"in":"cookie","name":"session","type":"apiKey"} to {"in":"cookie","name":"other","type":"apiKey"}',
    ]);
    expect(publicApiBreaks(withScheme(cookie), withScheme({ ...cookie, in: 'header' }))).toEqual([
      'security scheme OkBrowserSession: changed from {"in":"cookie","name":"session","type":"apiKey"} to {"in":"header","name":"session","type":"apiKey"}',
    ]);
  });

  test('a credential break names what each replacement scheme the release does not define requires, so a later change to it is reported again', () => {
    const replacedWith = (firstParty: Record<string, unknown>) =>
      apiEdited((d) => {
        d.components.securitySchemes = {
          OkOAuth: { type: 'http', scheme: 'bearer' },
          OkFirstPartyOAuth: { ...firstParty, description: 'Desktop and CLI tokens.' },
        };
        d.paths['/v1/workspaces'].get.security = [{ OkFirstPartyOAuth: [] }];
      });
    const release = apiEdited((d) => {
      d.components.securitySchemes = { OkOAuth: { type: 'http', scheme: 'bearer' } };
      d.paths['/v1/workspaces'].get.security = [{ OkOAuth: [] }];
    });
    const bearer = { type: 'http', scheme: 'bearer' };
    const oauth = {
      type: 'oauth2',
      flows: {
        authorizationCode: {
          authorizationUrl: 'https://example.test/authorize',
          tokenUrl: 'https://example.test/token',
          scopes: { openid: 'Sign in.' },
        },
      },
    };
    expect(publicApiBreaks(release, replacedWith(bearer))).toEqual([
      'GET /v1/workspaces security: OkOAuth no longer accepted (now OkFirstPartyOAuth={"scheme":"bearer","type":"http"})',
    ]);
    expect(publicApiBreaks(release, replacedWith(oauth))).toEqual([
      'GET /v1/workspaces security: OkOAuth no longer accepted (now OkFirstPartyOAuth={"flows":{"authorizationCode":{"authorizationUrl":"https://example.test/authorize","scopes":["openid"],"tokenUrl":"https://example.test/token"}},"type":"oauth2"})',
    ]);
  });

  test.each<[string, ApiEdit, string]>([
    [
      'removing an operation',
      (d) => delete d.paths['/v1/workspaces'],
      'GET /v1/workspaces: operation removed or moved',
    ],
    [
      'moving an operation to another path',
      (d) => {
        d.paths['/v1/tenants'] = d.paths['/v1/workspaces'];
        delete d.paths['/v1/workspaces'];
      },
      'GET /v1/workspaces: operation removed or moved',
    ],
    [
      'removing a parameter',
      (d) => d.paths['/v1/workspaces'].get.parameters.splice(1, 1),
      'GET /v1/workspaces parameter query limit: removed',
    ],
    [
      'adding a required parameter',
      (d) =>
        d.paths['/v1/workspaces'].get.parameters.push({
          in: 'query',
          name: 'workspaceId',
          required: true,
          schema: { type: 'string' },
        }),
      'GET /v1/workspaces parameter query workspaceId: new required parameter',
    ],
    [
      'tightening a parameter limit',
      (d) => {
        d.paths['/v1/workspaces'].get.parameters[1].schema.maximum = 50;
      },
      'GET /v1/workspaces parameter query limit: maximum tightened to 50 (was maximum 100)',
    ],
    [
      'adding a required request field',
      (d) => {
        const schema = d.paths['/v1/brains'].post.requestBody.content['application/json'].schema;
        schema.properties.workspaceId = { type: 'string' };
        schema.required.push('workspaceId');
      },
      'POST /v1/brains request application/json.workspaceId: new required property',
    ],
    [
      'removing a response field behind a reference',
      (d) => delete d.components.schemas.Workspace.properties.name,
      'GET /v1/workspaces response 200.items.items.name: removed',
    ],
    [
      'making an optional parameter required',
      (d) => {
        d.paths['/v1/workspaces'].get.parameters[0].required = true;
      },
      'GET /v1/workspaces parameter query cursor: made required',
    ],
    [
      'limiting a free-form parameter to fixed values',
      (d) => {
        d.paths['/v1/workspaces'].get.parameters[2].schema.enum = ['name', 'created'];
      },
      'GET /v1/workspaces parameter query sort: now limited to ["name","created"]',
    ],
    [
      'removing a path-level parameter',
      (d) => {
        d.paths['/v1/members/{memberId}'].parameters = [];
      },
      'DELETE /v1/members/{memberId} parameter path memberId: removed',
    ],
    [
      'no longer accepting a request content type',
      (d) => {
        const content = d.paths['/v1/brains'].post.requestBody.content;
        content['application/x-www-form-urlencoded'] = content['application/json'];
        delete content['application/json'];
      },
      'POST /v1/brains request application/json: no longer accepted',
    ],
    [
      'making an optional request body required',
      (d) => {
        d.paths['/v1/brains'].patch.requestBody.required = true;
      },
      'PATCH /v1/brains: request body now required',
    ],
    [
      'no longer returning a response content type',
      (d) => {
        const content = d.paths['/v1/workspaces'].get.responses['200'].content;
        content['text/csv'] = content['application/json'];
        delete content['application/json'];
      },
      'GET /v1/workspaces response 200 application/json: no longer returned',
    ],
    [
      'tightening a deprecated operation that is still served',
      (d) => {
        d.paths['/v1/legacy-workspaces'].get.parameters[0].schema.maximum = 10;
      },
      'GET /v1/legacy-workspaces parameter query limit: maximum tightened to 10 (was maximum 100)',
    ],
    [
      'referring outside the component schemas',
      (d) => {
        d.paths['/v1/brains'].post.requestBody = { $ref: '#/components/requestBodies/Brain' };
      },
      '#/components/requestBodies/Brain: this check does not follow references outside #/components/schemas/',
    ],
    [
      'changing an input pattern',
      (d) => {
        d.paths['/v1/workspaces'].get.parameters[3].schema.pattern = '^[a-z]{1,8}$';
      },
      'GET /v1/workspaces parameter query q: pattern changed from "^[a-z]+$" to "^[a-z]{1,8}$"',
    ],
    [
      'changing a returned constant',
      (d) => {
        d.components.schemas.Workspace.properties.kind.const = 'team';
      },
      'GET /v1/workspaces response 200.items.items.kind: constant changed from "workspace" to "team"',
    ],
    [
      'removing a success response',
      (d) => {
        d.paths['/v1/brains'].post.responses = { '201': { description: 'Created' } };
      },
      'POST /v1/brains response 200: removed',
    ],
  ])('%s is refused', (_name, edit, expected) => {
    expect(publicApiBreaks(released, apiEdited(edit))).toContain(expected);
  });

  test.each<[string, ApiEdit]>([
    [
      'adding an operation, an optional parameter and a response field',
      (d) => {
        d.paths['/v1/workspaces/{workspaceId}'] = { get: { responses: {} } };
        d.paths['/v1/workspaces'].get.parameters.push({
          in: 'query',
          name: 'region',
          schema: { type: 'string' },
        });
        d.components.schemas.Workspace.properties.alias = { type: 'string' };
      },
    ],
    [
      'removing an operation the released app has deprecated',
      (d) => delete d.paths['/v1/legacy-workspaces'],
    ],
    [
      'removing a parameter the released app has deprecated',
      (d) => d.paths['/v1/workspaces'].get.parameters.pop(),
    ],
    [
      'removing an optional field the released app has deprecated',
      (d) => {
        delete d.components.schemas.Workspace.properties.legacyId;
      },
    ],
  ])('%s is allowed', (_name, edit) => {
    expect(publicApiBreaks(released, apiEdited(edit))).toEqual([]);
  });

  test('a required response field stays a break to remove or make optional, even when deprecated', () => {
    const requiredLegacy = apiEdited((d) => {
      d.components.schemas.Workspace.required = ['workspaceId', 'name', 'legacyId'];
    });
    const optional = apiEdited((d) => {
      d.components.schemas.Workspace.required = ['workspaceId', 'name'];
    });
    const removed = apiEdited((d) => {
      delete d.components.schemas.Workspace.properties.legacyId;
    });
    expect(publicApiBreaks(requiredLegacy, optional)).toEqual([
      'GET /v1/workspaces response 200.items.items.legacyId: no longer always returned',
    ]);
    expect(publicApiBreaks(requiredLegacy, removed)).toEqual([
      'GET /v1/workspaces response 200.items.items.legacyId: removed',
      'GET /v1/workspaces response 200.items.items.legacyId: no longer always returned',
    ]);
  });

  test('a closed response enum may open, not gain or drop a value, and opening it later is not a second break', () => {
    const withRole = (role: Record<string, unknown>) =>
      apiEdited((d) => {
        d.components.schemas.Workspace.properties.role = { type: 'string', ...role };
      });
    const closed = withRole({ enum: ['admin', 'member'] });
    expect(publicApiBreaks(closed, withRole({ 'x-extensible-enum': ['admin', 'member'] }))).toEqual(
      [],
    );
    const grown = ['admin', 'member', 'guest'];
    const line = 'GET /v1/workspaces response 200.items.items.role: enum gained "guest"';
    const grownClosed = withRole({ enum: grown });
    const grownOpen = withRole({ 'x-extensible-enum': grown });
    expect(publicApiBreaks(closed, grownClosed)).toEqual([line]);
    expect(publicApiBreaks(closed, grownOpen)).toEqual([line]);
    const opening = checkPublicApi(
      { kind: 'found', tag: 'v1.3.1', document: JSON.stringify(closed) },
      grownOpen,
      {},
      () => ({ kind: 'read', tag: 'v1.3.1', major: 1 }),
      { ref: 'base', document: grownClosed, accepted: {} },
    );
    expect(opening.status).toBe('reported');
    expect(opening.message).toContain(line);
    expect(publicApiBreaks(closed, withRole({ 'x-extensible-enum': ['admin'] }))).toEqual([
      'GET /v1/workspaces response 200.items.items.role: enum lost ["member"]',
    ]);
    const open = withRole({ 'x-extensible-enum': ['admin', 'member'] });
    expect(publicApiBreaks(open, withRole({ 'x-extensible-enum': ['admin'] }))).toEqual([
      'GET /v1/workspaces response 200.items.items.role: enum lost ["member"]',
    ]);
  });

  test('a break names the released app and how to retire an operation', () => {
    const result = checkPublicApi(
      { kind: 'found', tag: 'v0.84.1-cloud.1927', document: JSON.stringify(released) },
      apiEdited((d) => delete d.paths['/v1/workspaces']),
    );
    expect(result.status).toBe('breaking');
    expect(result.message).toContain('v0.84.1-cloud.1927');
    expect(result.message).toContain('To retire an operation, declare it with procedure(');
  });

  test('an accepted pattern change covers that change only', () => {
    const found = {
      kind: 'found',
      tag: 'v0.84.1-cloud.1927',
      document: JSON.stringify(released),
    } as const;
    const withPattern = (pattern: string) =>
      apiEdited((d) => {
        d.paths['/v1/workspaces'].get.parameters[3].schema.pattern = pattern;
      });
    const accepted = {
      'v0.84.1-cloud.1927': [
        'GET /v1/workspaces parameter query q: pattern changed from "^[a-z]+$" to "^[a-z0-9]+$"',
      ],
    };
    expect(checkPublicApi(found, withPattern('^[a-z0-9]+$'), accepted).status).toBe('current');
    expect(checkPublicApi(found, withPattern('^[a-z]{1,8}$'), accepted).status).toBe('breaking');
  });

  test('a break listed for the latest release passes, and only for that release', () => {
    const found = {
      kind: 'found',
      tag: 'v0.84.1-cloud.1927',
      document: JSON.stringify(released),
    } as const;
    const removed = apiEdited((d) => delete d.paths['/v1/workspaces']);
    const line = 'GET /v1/workspaces: operation removed or moved';
    const accepted = checkPublicApi(found, removed, { 'v0.84.1-cloud.1927': [line] });
    expect(accepted.status).toBe('current');
    expect(accepted.message).toContain(
      '1 accepted in packages/server/cloud-api-accepted-breaks.json',
    );
    expect(checkPublicApi(found, removed, { 'v0.84.1-cloud.1924': [line] }).status).toBe(
      'breaking',
    );
  });

  test('passes when no Cloud release is tagged and fails when the release cannot be read', () => {
    expect(checkPublicApi({ kind: 'none' }, released).status).toBe('current');
    expect(checkPublicApi({ kind: 'failed', message: 'offline' }, released)).toEqual({
      status: 'breaking',
      message: 'offline',
    });
    const garbled = checkPublicApi(
      { kind: 'found', tag: 'v1.0.0-cloud.1', document: '{' },
      released,
    );
    expect(garbled.status).toBe('breaking');
    expect(garbled.message).toContain('v1.0.0-cloud.1');
  });
});

describe('reading the latest Cloud release', () => {
  const ok = (stdout = ''): GitResult => ({ ok: true, stdout, stderr: '' });
  const failed = (stderr: string): GitResult => ({ ok: false, stdout: '', stderr });
  const listing = [
    'a\trefs/tags/v0.85.1-cloud.2019',
    'b\trefs/tags/v0.85.1-cloud.2127',
    'c\trefs/tags/v0.84.1-cloud.9999',
    'd\trefs/tags/v0.85.1-cloud.999',
  ].join('\n');

  function fakeGit(answers: Record<string, GitResult[]>) {
    const calls: string[] = [];
    const run = (args: readonly string[]): GitResult => {
      calls.push(args[0]);
      const queue = answers[args[0]] ?? [];
      return queue.length > 1 ? (queue.shift() as GitResult) : (queue[0] ?? failed('unexpected'));
    };
    return { run, calls };
  }

  test('the latest release is the highest version, compared numerically', () => {
    expect(newestCloudReleaseTag(listing)).toEqual({ tag: 'v0.85.1-cloud.2127', unrecognized: [] });
    expect(newestCloudReleaseTag('')).toEqual({ tag: null, unrecognized: [] });
  });

  test('a break-glass release is read as the newest release after the build it follows', () => {
    const withBreakGlass = `${listing}\ne\trefs/tags/v0.85.1-cloud.2127.1`;
    expect(newestCloudReleaseTag(withBreakGlass)).toEqual({
      tag: 'v0.85.1-cloud.2127.1',
      unrecognized: [],
    });
    expect(newestCloudReleaseTag(`${withBreakGlass}\nf\trefs/tags/v0.85.1-cloud.2128`)).toEqual({
      tag: 'v0.85.1-cloud.2128',
      unrecognized: [],
    });
  });

  test('reads the snapshot at the newest tag, fetching it when absent', () => {
    const git = fakeGit({
      'ls-remote': [ok(listing)],
      'rev-parse': [failed('')],
      fetch: [ok()],
      show: [ok('{"paths":{}}')],
    });
    expect(readLatestCloudRelease('origin', git.run)).toEqual({
      kind: 'found',
      tag: 'v0.85.1-cloud.2127',
      document: '{"paths":{}}',
    });
    expect(git.calls).toEqual(['ls-remote', 'rev-parse', 'rev-parse', 'fetch', 'show']);
  });

  test.each<[string, GitResult, readonly string[]]>([
    [
      'fetches the whole tag history into a full clone, so the clone never turns shallow',
      ok('false\n'),
      [
        'fetch',
        '--quiet',
        '--no-tags',
        'origin',
        'refs/tags/v0.85.1-cloud.2127:refs/tags/v0.85.1-cloud.2127',
      ],
    ],
    [
      'fetches the whole tag history when git cannot say whether the clone is shallow',
      failed('unknown option'),
      [
        'fetch',
        '--quiet',
        '--no-tags',
        'origin',
        'refs/tags/v0.85.1-cloud.2127:refs/tags/v0.85.1-cloud.2127',
      ],
    ],
    [
      'fetches only the tagged commit into an already shallow checkout',
      ok('true\n'),
      [
        'fetch',
        '--quiet',
        '--no-tags',
        '--depth=1',
        'origin',
        'refs/tags/v0.85.1-cloud.2127:refs/tags/v0.85.1-cloud.2127',
      ],
    ],
  ])('%s', (_name, shallowAnswer, expectedFetch) => {
    const fetches: (readonly string[])[] = [];
    const run = (args: readonly string[]): GitResult => {
      if (args[0] === 'ls-remote') return ok(listing);
      if (args[0] === 'rev-parse' && args[1] === '--verify') return failed('');
      if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return shallowAnswer;
      if (args[0] === 'fetch') {
        fetches.push(args);
        return ok();
      }
      if (args[0] === 'show') return ok('{}');
      return failed(`unexpected git ${args.join(' ')}`);
    };
    expect(readLatestCloudRelease('origin', run).kind).toBe('found');
    expect(fetches).toEqual([expectedFetch]);
  });

  test('retries a failed listing before giving up', () => {
    const git = fakeGit({
      'ls-remote': [failed('timeout'), ok(listing)],
      'rev-parse': [ok('sha')],
      show: [ok('{}')],
    });
    expect(readLatestCloudRelease('origin', git.run).kind).toBe('found');
    expect(git.calls.filter((call) => call === 'ls-remote')).toHaveLength(2);
  });

  test.each<[string, Record<string, GitResult[]>, string]>([
    [
      'the tags cannot be listed',
      { 'ls-remote': [failed('Could not resolve host')] },
      'Could not list the OpenKnowledge Cloud release tags from origin, so the Cloud API could not be compared with the latest released app: Could not resolve host',
    ],
    [
      'a listed tag cannot be read, even beside readable ones',
      { 'ls-remote': [ok(`${listing}\ne\trefs/tags/v0.86.0-cloud.3000-hotfix`)] },
      'origin lists release tags this check cannot read (refs/tags/v0.86.0-cloud.3000-hotfix)',
    ],
    [
      'the newest tag cannot be fetched',
      { 'ls-remote': [ok(listing)], 'rev-parse': [failed('')], fetch: [failed('denied')] },
      'Could not fetch v0.85.1-cloud.2127 from origin, the latest OpenKnowledge Cloud release: denied',
    ],
    [
      'the newest tag has no snapshot',
      { 'ls-remote': [ok(listing)], 'rev-parse': [ok('sha')], show: [failed('does not exist')] },
      'Could not read packages/core/openapi/public-api.v1.json at v0.85.1-cloud.2127, the latest OpenKnowledge Cloud release: does not exist',
    ],
  ])('fails, naming why, when %s', (_name, answers, message) => {
    const read = readLatestCloudRelease('origin', fakeGit(answers).run);
    expect(read.kind).toBe('failed');
    expect(read.kind === 'failed' && read.message).toContain(message);
  });

  test('reads a release from before the folder move at the folder name that release has', () => {
    const earlier = `v0.85.1-cloud.2127:${preMovePath('public/openknowledge/packages/core/openapi/public-api.v1.json')}`;
    const shown: string[] = [];
    const run = (args: readonly string[]): GitResult => {
      if (args[0] === 'rev-parse') return ok('public/openknowledge/packages/server/\n');
      shown.push(args[1]);
      return args[1] === earlier ? ok('{"openapi":"3.1.0"}') : failed('does not exist');
    };
    expect(showAtRevision(run, 'v0.85.1-cloud.2127', '../core/openapi/public-api.v1.json')).toEqual(
      ok('{"openapi":"3.1.0"}'),
    );
    expect(shown).toEqual(['v0.85.1-cloud.2127:./../core/openapi/public-api.v1.json', earlier]);
  });

  test('a path missing at both folder names reports both reads', () => {
    const earlier = preMovePath('public/openknowledge/packages/server/cloud-tool-contract.json');
    const run = (args: readonly string[]): GitResult =>
      args[0] === 'rev-parse'
        ? ok('public/openknowledge/packages/server/\n')
        : failed(`missing ${args[1]}`);
    expect(showAtRevision(run, 'tag', 'cloud-tool-contract.json')).toEqual(
      failed(`missing tag:./cloud-tool-contract.json; at ${earlier}: missing tag:${earlier}`),
    );
  });

  function preMoveRelease(onlyEarlier: Record<string, string>) {
    const earlierShows = new Map(
      Object.entries(onlyEarlier).map(([path, body]) => [
        `v0.85.1-cloud.2127:${preMovePath(`public/openknowledge/${path}`)}`,
        body,
      ]),
    );
    return (args: readonly string[]): GitResult => {
      if (args[0] === 'ls-remote') return ok(listing);
      if (args[0] === 'rev-parse' && args[1] === '--show-prefix')
        return ok('public/openknowledge/packages/server/\n');
      if (args[0] === 'show') {
        const body = earlierShows.get(args[1]);
        return body === undefined ? failed(`fatal: path does not exist in ${args[1]}`) : ok(body);
      }
      return ok('sha');
    };
  }

  test('both release readers read a release from before the folder move at the folder name it has', () => {
    const contract = currentSnapshot();
    const run = preMoveRelease({
      'packages/core/openapi/public-api.v1.json': '{"openapi":"3.1.0"}',
      'packages/server/cloud-tool-contract.json': contract,
    });
    expect(readLatestCloudRelease('origin', run)).toEqual({
      kind: 'found',
      tag: 'v0.85.1-cloud.2127',
      document: '{"openapi":"3.1.0"}',
    });
    expect(readServedToolContract('origin', run)).toMatchObject({
      kind: 'found',
      tag: 'v0.85.1-cloud.2127',
    });
  });

  test('the pull request base check reads a base from before the folder move, and only an absent snapshot reads as none', () => {
    const contract = currentSnapshot();
    const earlier = preMovePath('public/openknowledge/packages/server/cloud-tool-contract.json');
    const done = (status: number, stdout = '', stderr = '') =>
      ({ kind: 'completed', status, stdout, stderr }) as const;
    const base = (atEarlier: 'readable' | 'unreadable' | 'absent') => (args: readonly string[]) => {
      if (args[0] === 'rev-parse') return done(0, 'public/openknowledge/packages/server/\n');
      if (args[0] === 'show')
        return atEarlier === 'readable' && args[1] === `base:${earlier}`
          ? done(0, contract)
          : done(128, '', 'fatal: not in base');
      if (args[0] === 'ls-tree')
        return atEarlier !== 'absent' &&
          args.includes('--full-tree') &&
          args.at(-1)?.endsWith(`${earlier}`)
          ? done(0, `${earlier}\n`)
          : done(0);
      return done(128, '', 'fatal: could not fetch from promisor remote');
    };
    expect(readBaseSnapshot('base', undefined, base('readable'))).toBe(contract);
    expect(readBaseSnapshot('base', undefined, base('absent'))).toBeUndefined();
    expect(() => readBaseSnapshot('base', undefined, base('unreadable'))).toThrow(
      /Could not read cloud-tool-contract\.json at base: fatal: not in base/,
    );
    const stuck = (args: readonly string[]) =>
      args[0] === 'show'
        ? ({ kind: 'failed', message: 'git show stopped after 60s: ETIMEDOUT' } as const)
        : done(0);
    expect(() => readBaseSnapshot('base', undefined, stuck)).toThrow(
      /Could not read cloud-tool-contract\.json at base: .*ETIMEDOUT/,
    );
  });

  test('reports no release when the remote has no Cloud tags', () => {
    expect(readLatestCloudRelease('origin', fakeGit({ 'ls-remote': [ok('')] }).run)).toEqual({
      kind: 'none',
    });
  });

  test('configured release readers use the local tag without listing or fetching', () => {
    const tag = 'v0.85.1-cloud.2127';
    const calls: (readonly string[])[] = [];
    const run: Git = (args) => {
      calls.push(args);
      if (args[0] === 'rev-parse') return ok('commit');
      if (args[0] === 'show' && args[1]?.includes('public-api.v1.json')) return ok('{}');
      if (args[0] === 'show') return ok(serializeContract(baseline));
      return failed(`unexpected git ${args.join(' ')}`);
    };

    expect(readLatestCloudRelease('unreachable', run, tag)).toEqual({
      kind: 'found',
      tag,
      document: '{}',
    });
    expect(readServedToolContract('unreachable', run, tag)).toEqual({
      kind: 'found',
      tag,
      contract: baseline,
    });
    expect(calls.map(([command]) => command)).toEqual(['rev-parse', 'show', 'rev-parse', 'show']);
    expect(calls.every(([command]) => command !== 'ls-remote' && command !== 'fetch')).toBe(true);
  });

  test('configured release readers accept a break-glass tag', () => {
    const tag = 'v0.85.1-cloud.2127.1';
    const run: Git = (args) => {
      if (args[0] === 'rev-parse') return ok('commit');
      if (args[0] === 'show' && args[1]?.includes('public-api.v1.json')) return ok('{}');
      if (args[0] === 'show') return ok(serializeContract(baseline));
      return failed(`unexpected git ${args.join(' ')}`);
    };
    expect(readLatestCloudRelease('unreachable', run, tag)).toEqual({
      kind: 'found',
      tag,
      document: '{}',
    });
    expect(readServedToolContract('unreachable', run, tag)).toEqual({
      kind: 'found',
      tag,
      contract: baseline,
    });
  });

  test.each([
    ['malformed', 'v0.85.1-cloud', 'malformed'],
    ['malformed break-glass', 'v0.85.1-cloud.2127.1.1', 'malformed'],
    ['missing', 'v0.85.1-cloud.2127', 'refs/tags/v0.85.1-cloud.2127'],
  ])('configured release readers fail closed for a %s tag', (_name, tag, detail) => {
    const run: Git = (args) => {
      if (args[0] === 'rev-parse') return failed('tag unavailable');
      return failed(`unexpected git ${args.join(' ')}`);
    };
    const latest = readLatestCloudRelease('unreachable', run, tag);
    const served = readServedToolContract('unreachable', run, tag);
    expect(latest.kind).toBe('failed');
    expect(served.kind).toBe('failed');
    expect(latest.kind === 'failed' && latest.message).toContain(detail);
    expect(served.kind === 'failed' && served.message).toContain(detail);
  });

  test('configured release readers name the local show phase when the baseline is unreadable', () => {
    const tag = 'v0.85.1-cloud.2127';
    const run: Git = (args) => {
      if (args[0] === 'rev-parse') return ok('commit');
      if (args[0] === 'show') return failed('object missing');
      return failed(`unexpected git ${args.join(' ')}`);
    };
    const latest = readLatestCloudRelease('unreachable', run, tag);
    const served = readServedToolContract('unreachable', run, tag);
    expect(latest).toEqual({
      kind: 'failed',
      message: expect.stringContaining(`public-api.v1.json at configured local baseline ${tag}`),
    });
    expect(served).toEqual({
      kind: 'failed',
      message: expect.stringContaining(
        `cloud-tool-contract.json at configured local baseline ${tag}`,
      ),
    });
  });

  test('configured served reader fails when the local contract is not JSON', () => {
    const tag = 'v0.85.1-cloud.2127';
    const run: Git = (args) => {
      if (args[0] === 'rev-parse') return ok('commit');
      if (args[0] === 'show') return ok('{');
      return failed(`unexpected git ${args.join(' ')}`);
    };
    expect(readServedToolContract('unreachable', run, tag)).toEqual({
      kind: 'failed',
      message: expect.stringContaining(
        `Could not parse cloud-tool-contract.json at configured local baseline ${tag}`,
      ),
    });
  });

  test('an unpublished configured baseline fails distinctly without a remote fallback', () => {
    const calls: (readonly string[])[] = [];
    const run: Git = (args) => {
      calls.push(args);
      return failed('unexpected git call');
    };
    const expected = {
      kind: 'failed' as const,
      message:
        'The OpenKnowledge Cloud release baseline producer did not publish a tag; refusing to look up a fallback release.',
    };
    expect(readLatestCloudRelease('unreachable', run, '')).toEqual(expected);
    expect(readServedToolContract('unreachable', run, '')).toEqual(expected);
    expect(calls).toEqual([]);
  });
});

test.each<[string, unknown, unknown, string]>([
  [
    'removing an input variant',
    { anyOf: [{ type: 'string' }, { type: 'integer' }] },
    { anyOf: [{ type: 'string' }] },
    'GET /v1/x parameter query id.anyOf: variant {"type":"integer"} was removed or changed',
  ],
  [
    'replacing a type',
    { type: 'string' },
    { anyOf: [{ type: 'string' }] },
    'GET /v1/x parameter query id: type changed from "string" to none',
  ],
  [
    'giving an untyped parameter a schema',
    undefined,
    { type: 'string' },
    'GET /v1/x parameter query id: changed from none to {"type":"string"}',
  ],
])('%s names the old and new value', (_name, before, after, line) => {
  const document = (schema: unknown): PublicApiDocument => ({
    paths: {
      '/v1/x': {
        get: { parameters: [{ in: 'query', name: 'id', schema }], responses: {} },
      },
    },
  });
  expect(publicApiBreaks(document(before), document(after))).toEqual([line]);
});

describe('the accepted-breaks file', () => {
  test('maps each release tag to the break lines a reviewer accepted', () => {
    expect(parseAcceptedBreaks('{"v1.0.0-cloud.1": ["a: removed"]}')).toEqual({
      'v1.0.0-cloud.1': ['a: removed'],
    });
  });

  test.each([
    ['{', 'packages/server/cloud-api-accepted-breaks.json is not valid JSON'],
    ['null', 'must be an object mapping a release tag to a list of break lines'],
    ['{"v1.0.0-cloud.1": "a: removed"}', '"v1.0.0-cloud.1" must be a list of break lines'],
  ])('refuses %s, naming the file', (source, message) => {
    expect(parseAcceptedBreaks(source)).toContain(message);
  });
});

test('optional constant fields do not rename required-tag output variants', () => {
  const variant = (kind: string, scope?: string) => ({
    type: 'object',
    properties: { kind: { const: kind }, ...(scope ? { scope: { const: scope } } : {}) },
    required: ['kind'],
  });
  const result = (scope?: string, reverse = false) =>
    edited((contract) => {
      const branches = ['done', 'failed'].map((kind) => variant(kind, scope));
      contract.tools.exec.outputSchema.properties.result = {
        oneOf: reverse ? branches.reverse() : branches,
      };
    });
  expect(contractBreaks(result(), result('project'))).toEqual([]);
  expect(contractBreaks(result(), result('project', true))).toEqual([]);
  expect(contractBreaks(result('project'), result('document'))).toEqual([
    'exec output.result.oneOf[[["kind","done"]]].scope: constant changed from "project" to "document"',
    'exec output.result.oneOf[[["kind","failed"]]].scope: constant changed from "project" to "document"',
  ]);
  expect(
    contractBreaks(
      result(),
      edited((contract) => {
        contract.tools.exec.outputSchema.properties.result = {
          oneOf: ['done', 'failed', 'queued'].map((kind) => variant(kind, 'project')),
        };
      }),
    ),
  ).toEqual(['exec output.result.oneOf: the [["kind","queued"]] variant was added']);
  const apiResult = (scope?: string, kinds = ['done', 'failed']) =>
    apiEdited((document) => {
      document.paths['/v1/workspaces'].get.responses['200'].content[
        'application/json'
      ].schema.properties.items.items = { anyOf: kinds.map((kind) => variant(kind, scope)) };
    });
  expect(publicApiBreaks(apiResult(), apiResult('project'))).toEqual([]);
  expect(publicApiBreaks(apiResult('project'), apiResult('document'))).toHaveLength(2);
  expect(publicApiBreaks(apiResult(), apiResult('project', ['done', 'failed', 'queued']))).toEqual([
    'GET /v1/workspaces response 200.items.items.anyOf: the [["kind","queued"]] variant was added',
  ]);
});

describe('an output union marked open', () => {
  const variant = (kind: string, fields: Record<string, unknown> = {}) => ({
    type: 'object',
    properties: { kind: { const: kind }, ...fields },
    required: ['kind'],
  });
  const union = (open: boolean, branches: object[]) =>
    open ? { oneOf: branches, 'x-openknowledge-open-union': true } : { oneOf: branches };
  const toolResult = (open: boolean, branches: object[]) =>
    edited((contract) => {
      contract.tools.exec.outputSchema.properties.result = union(open, branches);
    });
  const reply = (open: boolean, branches: object[]) =>
    apiEdited((document) => {
      document.paths['/v1/workspaces'].get.responses['200'].content[
        'application/json'
      ].schema.properties.items.items = union(open, branches);
    });
  const outputs = (branches: object[]): CloudToolContract => {
    const output = { type: 'object', properties: { result: union(true, branches) } };
    return {
      tools: {
        ...toolResult(true, branches).tools,
        jobs: {
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object', anyOf: [output] },
          operationOutputs: { read: output },
          annotations: {},
        },
      },
    };
  };
  const changes = (before: object[], after: object[]) => ({
    reply: publicApiBreaks(reply(true, before), reply(true, after)),
    tools: contractBreaks(outputs(before), outputs(after)),
  });

  test.each(['oneOf', 'anyOf'])(
    'rejects a new kind in an open group under a closed reply %s',
    (choice) => {
      const grouped = (kinds: string[]) =>
        apiEdited((document) => {
          document.paths['/v1/workspaces'].get.responses['200'].content[
            'application/json'
          ].schema.properties.items.items = {
            [choice]: [
              union(
                true,
                kinds.map((kind) => variant(kind)),
              ),
              variant('other'),
            ],
            'x-openknowledge-closed-union': true,
          };
        });
      expect(publicApiBreaks(grouped(['a', 'b']), grouped(['a', 'b', 'c']))).toContainEqual(
        expect.stringMatching(/GET .*"c".*added/),
      );
    },
  );

  const closedReply = (choice: string, branches: object[]) =>
    apiEdited((document) => {
      document.paths['/v1/workspaces'].get.responses['200'].content[
        'application/json'
      ].schema.properties.items.items = {
        [choice]: branches,
        'x-openknowledge-closed-union': true,
      };
    });

  describe.each(['oneOf', 'anyOf'])('a closed %s reply', (choice) => {
    const [a, b, c] = ['a', 'b', 'c'].map((kind) => variant(kind));
    const nil = { type: 'null' };
    const group = (branches: object[]) => ({
      [choice]: branches,
      'x-openknowledge-closed-union': true,
    });

    test('accepts nullable regrouping and still rejects changes to null', () => {
      const base = closedReply(choice, [group([a, b]), c, nil]);
      const regrouped = closedReply(choice, [nil, b, group([c, a])]);
      const nonNullable = closedReply(choice, [group([a, b]), c]);
      expect(publicApiBreaks(base, regrouped)).toEqual([]);
      expect(publicApiBreaks(base, nonNullable)).toContainEqual(
        expect.stringMatching(/null.*removed/),
      );
      expect(publicApiBreaks(nonNullable, base)).toContainEqual(
        expect.stringMatching(/null.*added/),
      );
    });

    test('tracks a required kind across allOf members and component references', () => {
      const tag = {
        allOf: [{ $ref: '#/components/schemas/Fields', title: 'Fields' }, { required: ['kind'] }],
      };
      const reply = (branches: object[]) =>
        apiEdited((document) => {
          document.components.schemas.Fields = {
            type: 'object',
            properties: { kind: { $ref: '#/components/schemas/Tag' } },
          };
          document.components.schemas.Tag = { type: 'string', const: 'a' };
          document.paths['/v1/workspaces'].get.responses['200'].content['application/json'].schema =
            group(branches);
        });
      const base = reply([group([tag, b]), c]);
      expect(publicApiBreaks(base, reply([b, group([c, tag])]))).toEqual([]);
      expect(publicApiBreaks(base, reply([c, b]))).toContainEqual(
        expect.stringMatching(/GET .*"a".*removed/),
      );
    });
  });

  const subject = union(true, [variant('a'), variant('b')]);
  const label = { type: 'string' };

  const scopes = [
    ['additionalProperties', { type: 'object', properties: { subject, label } }],
    ['items', { type: 'array', prefixItems: [subject, label] }],
  ] as const;

  const scopedResponse = (schema: object, target: object) =>
    apiEdited((document) => {
      document.components.schemas.Result = target;
      document.paths['/v1/workspaces'].get.responses['200'].content['application/json'].schema =
        schema;
    });

  const result = { $ref: '#/components/schemas/Result' };

  test('an omission annotation keeps the referenced reply fields visible to comparison', () => {
    const reply = (usage: object, target: object) =>
      scopedResponse({ type: 'object', properties: { usage } }, target);
    const target = {
      type: 'object',
      properties: { label },
      required: ['label'],
      additionalProperties: {},
    };
    const annotated = { ...result, 'x-openknowledge-omitted-when': 'not_supported' };
    const before = reply(result, target);
    expect(publicApiBreaks(before, reply(annotated, target))).toEqual([]);
    expect(publicApiBreaks(before, reply(annotated, { ...target, required: [] }))).toContain(
      'GET /v1/workspaces response 200.usage.label: no longer always returned',
    );
  });

  test('honors closure beside a constrained reference', () => {
    const site = { ...result, 'x-openknowledge-closed-union': true, minProperties: 1 };
    const next = union(true, [...subject.oneOf, variant('c')]);
    expect(
      publicApiBreaks(scopedResponse(site, subject), scopedResponse(site, next)),
    ).toContainEqual(expect.stringMatching(/GET .*"c".*added/));
  });

  test('accepts an open reply extracted behind a reference with its type left in place', () => {
    const base = scopedResponse({ type: 'object', ...subject }, subject);
    const head = scopedResponse({ ...result, type: 'object' }, subject);
    expect(publicApiBreaks(base, head)).toEqual([]);
  });

  test('compares fields added to every branch of a closed union through allOf as the union whose branches carry them', () => {
    const warnings = { type: 'array', items: { type: 'string' } };
    const closed = (branches: object[]) => ({
      oneOf: branches,
      'x-openknowledge-closed-union': true,
    });
    const base = scopedResponse(
      closed([variant('a', { warnings }), variant('b', { warnings })]),
      {},
    );
    const composed = (branches: object[]) =>
      apiEdited((document) => {
        document.components.schemas.Result = closed(branches);
        document.components.schemas.WithWarnings = {
          type: 'object',
          properties: { warnings },
          description: 'The warnings a reply can carry.',
        };
        document.paths['/v1/workspaces'].get.responses['200'].content['application/json'].schema = {
          allOf: [
            { $ref: '#/components/schemas/Result' },
            { $ref: '#/components/schemas/WithWarnings' },
          ],
        };
      });
    expect(publicApiBreaks(base, composed([variant('a'), variant('b')]))).toEqual([]);
    expect(publicApiBreaks(base, composed([variant('a')]))).toContainEqual(
      expect.stringMatching(/GET .*"b".*removed/),
    );
  });

  test('accepts dropping a required list already enforced by the referenced reply', () => {
    const required = ['subject'];
    const target = { type: 'object', properties: { subject }, required };
    const base = scopedResponse({ ...result, required }, target);
    expect(publicApiBreaks(base, scopedResponse(result, target))).toEqual([]);
  });

  test('retains a kind whose requirement moves into allOf in either direction', () => {
    const a = variant('a');
    const b = variant('b');
    const { required, ...fields } = a;
    const split = { ...fields, allOf: [{ required }] };
    const direct = closedReply('oneOf', [a, b]);
    const moved = closedReply('oneOf', [b, split]);
    expect(publicApiBreaks(direct, moved)).toEqual([]);
    expect(publicApiBreaks(moved, direct)).toEqual([]);
  });

  test('compares retained fields when the kind moves to a referenced allOf member', () => {
    const tag = variant('a');
    const base = scopedResponse(union(true, [variant('a', { label }), variant('b')]), tag);
    const moved = (properties: object) =>
      scopedResponse(union(true, [{ allOf: [result], properties }, variant('b')]), tag);
    expect(publicApiBreaks(base, moved({ label }))).toEqual([]);
    expect(publicApiBreaks(base, moved({}))).toContainEqual(
      expect.stringMatching(/label.*removed/),
    );
  });

  test('accepts repeated null in anyOf groups but rejects overlap in oneOf', () => {
    const nil = { type: 'null' };
    const compare = (key: string) =>
      publicApiBreaks(
        closedReply(key, [...subject.oneOf, nil]),
        closedReply(
          key,
          subject.oneOf.map((row) => ({ [key]: [row, nil] })),
        ),
      );
    expect(compare('oneOf')).toContainEqual(expect.stringMatching(/null/));
    expect(compare('anyOf')).toEqual([]);
  });

  test.each(scopes)('accepts the %s bound retained on the known string', (keyword, target) => {
    const limit = { maxLength: 4 };
    const kept = { ...label, ...limit };
    const base = scopedResponse({ ...result, [keyword]: limit }, target);
    const named =
      keyword === 'items'
        ? { prefixItems: [subject, kept] }
        : { properties: { subject, label: kept } };
    const head = scopedResponse({ ...target, ...named, [keyword]: limit }, target);
    expect(publicApiBreaks(base, head)).toEqual([]);
    const wider = scopedResponse({ ...target, [keyword]: { maxLength: 7 } }, target);
    expect(publicApiBreaks(base, wider)).toContainEqual(expect.stringMatching(/no longer applies/));
  });

  test('keeps independent conjuncts aligned when an arm starts allowing extras explicitly', () => {
    const fields = { properties: { subject, label } };
    const count = { minProperties: 1 };
    const before = scopedResponse({ allOf: [count, fields] }, fields);
    const after = scopedResponse(
      { allOf: [{ ...count, additionalProperties: true }, fields] },
      fields,
    );
    expect(publicApiBreaks(before, after)).toEqual([]);
  });

  test('honors a pattern exemption and ignores string bounds on object alternatives', () => {
    const target = { type: 'object', properties: { subject, label } };
    const constraints = {
      patternProperties: { '^label$': label },
      additionalProperties: { maxLength: 4 },
    };
    const base = scopedResponse({ ...result, ...constraints }, target);
    const head = scopedResponse({ ...target, ...constraints }, target);
    expect(publicApiBreaks(base, head)).toEqual([]);
  });

  test.each(scopes)(
    'keeps %s beside a reference applicable to the known string',
    (keyword, target) => {
      const limit = { [keyword]: { maxLength: 4 } };
      const base = scopedResponse({ ...result, ...limit }, target);
      const loss =
        keyword === 'items'
          ? 'items no longer applies to the same prefix items'
          : 'additionalProperties no longer applies to properties ["label"]';
      expect(publicApiBreaks(base, scopedResponse({ ...target, ...limit }, target))).toContain(
        `GET /v1/workspaces response 200: ${loss}`,
      );
      expect(publicApiBreaks(base, scopedResponse({ allOf: [target, limit] }, target))).toEqual([]);
    },
  );

  test.each(scopes)(
    'detects when an independent %s limit moves out of allOf',
    (keyword, target) => {
      const schema = {
        ...target,
        [keyword]: true,
        allOf: [{ [keyword]: { maxLength: 4 } }],
      };
      const base = scopedResponse(schema, target);
      const moved = scopedResponse(
        { ...target, [keyword]: { maxLength: 4 }, allOf: [{ [keyword]: {} }] },
        target,
      );
      expect(publicApiBreaks(base, structuredClone(base))).toEqual([]);
      expect(publicApiBreaks(base, moved)).toContainEqual(expect.stringMatching(/GET .*response/));
    },
  );

  test('keeps the closed choice through allOf but lets an open field grow', () => {
    const grouped = (added: object[], field: object[]) =>
      closedReply('oneOf', [
        {
          allOf: [
            union(true, [variant('a', { value: union(true, field) }), variant('b'), ...added]),
            { type: 'object', properties: { label: { type: 'string' } } },
          ],
        },
        variant('other'),
      ]);
    const known = [variant('x'), variant('y')];
    expect(
      publicApiBreaks(grouped([], known), grouped([variant('c')], [...known, variant('z')])),
    ).toEqual([expect.stringMatching(/GET .*"c".*added/)]);
  });

  test.each(['oneOf', 'anyOf'])(
    'keeps known kinds when a closed %s regroups or reorders its branches',
    (choice) => {
      const group = (second: string) => ({
        [choice]: [variant('a'), variant(second)],
        'x-openknowledge-open-union': true,
      });
      const before = closedReply(choice, [group('b'), variant('c')]);
      const regrouped = publicApiBreaks(before, closedReply(choice, [group('c'), variant('b')]));
      const reordered = publicApiBreaks(before, closedReply(choice, [variant('c'), group('b')]));
      expect({ regrouped, reordered }).toEqual({ regrouped: [], reordered: [] });
    },
  );

  test('allows a new kind in an open field inside a closed reply group', () => {
    const grouped = (kinds: string[]) =>
      reply(false, [
        union(true, [
          variant('a', {
            value: union(
              true,
              kinds.map((kind) => variant(kind)),
            ),
          }),
          variant('b'),
        ]),
        variant('c'),
      ]);
    expect(publicApiBreaks(grouped(['x', 'y']), grouped(['x', 'y', 'z']))).toEqual([]);
  });

  test('exempts a new kind only in a /v1 reply', () => {
    const known = [variant('done'), variant('failed')];
    const added = [...known, variant('queued')];

    for (const reused of [
      [...known, variant('done')],
      [
        ...known,
        { ...variant('done', { stage: { const: 'final' } }), required: ['kind', 'stage'] },
      ],
      [...added, variant('queued')],
    ]) {
      expect(contractBreaks(toolResult(true, known), toolResult(true, reused))).toContainEqual(
        expect.stringMatching(/exec output.result.oneOf: .*reused/),
      );
      expect(publicApiBreaks(reply(true, known), reply(true, reused))).toContainEqual(
        expect.stringMatching(/GET .*oneOf: .*reused/),
      );
    }

    expect(contractBreaks(toolResult(false, known), toolResult(true, added))).toEqual([
      'exec output.result.oneOf: the [["kind","queued"]] variant was added',
    ]);
    expect(publicApiBreaks(reply(true, known), reply(true, [...added, { type: 'null' }]))).toEqual([
      'GET /v1/workspaces response 200.items.items.oneOf: the {"type":"null"} variant was added',
    ]);
    expect(publicApiBreaks(reply(true, known), reply(true, [variant('done')]))).toEqual([
      'GET /v1/workspaces response 200.items.items.oneOf: the [["kind","failed"]] variant was removed',
    ]);
    const doneAt = {
      type: 'object',
      properties: { kind: { const: 'done' }, at: { type: 'string' } },
      required: ['kind', 'at'],
    };
    expect(
      publicApiBreaks(
        reply(true, [doneAt, variant('failed')]),
        reply(true, [
          variant('done', { at: { type: 'string' } }),
          variant('failed'),
          variant('queued'),
        ]),
      ),
    ).toEqual([
      'GET /v1/workspaces response 200.items.items.oneOf[[["kind","done"]]].at: no longer always returned',
    ]);
    expect(changes(known, added)).toEqual({
      reply: [],
      tools: [
        'exec output.result.oneOf: the [["kind","queued"]] variant was added',
        'jobs read output.result.oneOf: the [["kind","queued"]] variant was added',
      ],
    });
  });

  const withId = (kind: string) => ({
    ...variant(kind, { id: { type: 'string' } }),
    required: ['kind', 'id'],
  });

  test('still reports lost fields of retained kinds when another kind disappears', () => {
    const before = [withId('done'), variant('failed'), variant('other')];
    const after = [variant('done'), variant('other')];
    const lost = (path: string) => [
      `${path}.oneOf: the [["kind","failed"]] variant was removed`,
      `${path}.oneOf[[["kind","done"]]].id: removed`,
      `${path}.oneOf[[["kind","done"]]].id: no longer always returned`,
    ];
    const { reply, tools } = changes(before, after);
    expect({ reply: reply.toSorted(), tools: tools.toSorted() }).toEqual({
      reply: lost('GET /v1/workspaces response 200.items.items').toSorted(),
      tools: [...lost('exec output.result'), ...lost('jobs read output.result')].toSorted(),
    });
  });

  const nested = (first: object, other: string) => [
    { oneOf: [first, variant(other)], 'x-openknowledge-closed-union': true },
    variant('gamma'),
  ];

  test('accepts an unchanged nested union in replies and both tool outputs', () => {
    const before = nested(withId('alpha'), 'beta');
    expect(changes(before, structuredClone(before))).toEqual({ reply: [], tools: [] });
  });

  test('keeps nested removals and field losses visible alongside a new reply kind', () => {
    const before = reply(true, nested(withId('alpha'), 'beta'));
    const after = reply(true, nested(variant('alpha'), 'delta'));
    const breaks = publicApiBreaks(before, after);
    expect(breaks).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/beta.*variant was removed/),
        expect.stringMatching(/alpha.*\.id: removed/),
        expect.stringMatching(/alpha.*\.id: no longer always returned/),
      ]),
    );
    expect(breaks).toHaveLength(3);
  });
});

test('a variant added to a keyed output union is a break, and one added to an input union is not', () => {
  const variant = (kind: string) => ({
    type: 'object',
    properties: { kind: { const: kind } },
    required: ['kind'],
  });
  const withResult = (kinds: string[]) =>
    edited((c) => {
      c.tools.exec.outputSchema.properties.result = { oneOf: kinds.map(variant) };
    });
  expect(
    contractBreaks(withResult(['done', 'failed']), withResult(['done', 'failed', 'queued'])),
  ).toEqual(['exec output.result.oneOf: the [["kind","queued"]] variant was added']);
  expect(
    contractBreaks(
      baseline,
      edited((c) => c.tools.exec.inputSchema.properties.op.oneOf.push(variant('peek'))),
    ),
  ).toEqual([]);
  const unkeyed = { type: 'object', properties: { note: { type: 'string' } } };
  expect(
    contractBreaks(
      withResult(['done']),
      edited((c) => {
        c.tools.exec.outputSchema.properties.result = { oneOf: [variant('done'), unkeyed] };
      }),
    ),
  ).toEqual([`exec output.result.oneOf: the ${JSON.stringify(unkeyed)} variant was added`]);
  const narrowed = (kinds: string[]) =>
    edited((c) => {
      c.tools.exec.outputSchema.properties.result = { allOf: kinds.map(variant) };
    });
  expect(contractBreaks(narrowed(['done']), narrowed(['done', 'queued']))).toEqual([]);
});

test('every same-tag output alternative is checked, while a preserving input alternative may widen', () => {
  const variant = (scope: string) => ({
    type: 'object',
    properties: { kind: { const: 'done' }, scope: { const: scope } },
    required: ['kind'],
  });
  const result = (scopes: string[], input = false) =>
    edited((contract) => {
      const union = { oneOf: scopes.map(variant) };
      if (input) contract.tools.exec.inputSchema.properties.op = union;
      else contract.tools.exec.outputSchema.properties.result = union;
    });
  for (const scopes of [
    ['document', 'project'],
    ['project', 'document'],
  ]) {
    expect(contractBreaks(result(['project']), result(scopes))).toContain(
      'exec output.result.oneOf[[["kind","done"]]].scope: constant changed from "project" to "document"',
    );
    expect(contractBreaks(result(['project'], true), result(scopes, true))).toEqual([]);
  }
  expect(contractBreaks(result(['project'], true), result(['document'], true))).toContain(
    'exec input.op.oneOf[[["kind","done"]]].scope: constant changed from "project" to "document"',
  );
});

test('constant requiredness changes keep their identity and obey directional required-set rules', () => {
  const result = (scopeRequired: boolean, input = false) =>
    edited((contract) => {
      const union = {
        oneOf: [
          {
            type: 'object',
            properties: { kind: { const: 'done' }, scope: { const: 'project' } },
            required: scopeRequired ? ['kind', 'scope'] : ['kind'],
          },
        ],
      };
      if (input) contract.tools.exec.inputSchema.properties.op = union;
      else contract.tools.exec.outputSchema.properties.result = union;
    });
  expect(contractBreaks(result(false), result(true))).toEqual([]);
  expect(contractBreaks(result(true, true), result(false, true))).toEqual([]);
  expect(contractBreaks(result(false, true), result(true, true))).toEqual([
    'exec input.op.oneOf[[["kind","done"]]].scope: made required',
  ]);
  expect(contractBreaks(result(true), result(false))).toEqual([
    'exec output.result.oneOf[[["kind","done"],["scope","project"]]].scope: no longer always returned',
  ]);
});

test('a new required secondary discriminator does not hide behind a less-specific output variant', () => {
  const variant = (mode?: string) => ({
    type: 'object',
    properties: { allowed: { const: false }, ...(mode ? { mode: { const: mode } } : {}) },
    required: mode ? ['allowed', 'mode'] : ['allowed'],
  });
  const result = (extra = false) =>
    edited((contract) => {
      contract.tools.exec.outputSchema.properties.result = {
        oneOf: [variant(), variant('membership'), ...(extra ? [variant('elevated')] : [])],
      };
    });
  expect(contractBreaks(result(), result(true))).toEqual([
    'exec output.result.oneOf: the [["allowed",false],["mode","elevated"]] variant was added',
  ]);
});

test('an output union without required discriminators still refuses an added branch', () => {
  const variant = (kind: string) => ({ type: 'object', properties: { kind: { const: kind } } });
  const result = (kinds: string[]) =>
    edited((contract) => {
      contract.tools.exec.outputSchema.properties.result = { oneOf: kinds.map(variant) };
    });
  expect(contractBreaks(result(['done', 'failed']), result(['done', 'failed', 'queued']))).toEqual([
    `exec output.result.oneOf: variant ${JSON.stringify(variant('queued'))} was added or changed`,
  ]);
});

const OK_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const CHECK_SCRIPT = fileURLToPath(new URL('./cloud-tool-contract.ts', import.meta.url));
const RELEASE_TAG = 'v0.0.1-cloud.1';
const UNREACHABLE_REMOTE = '/tmp/cloud-release-remote-unreachable-cloudreleasetags';

const isolatedEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith('GIT_') &&
        !key.startsWith('GITHUB_') &&
        key !== 'OK_STEP_DEADLINE_EPOCH_MS' &&
        key !== 'OK_CLOUD_RELEASE_REMOTE' &&
        key !== 'OK_CLOUD_LANDING_BRANCH' &&
        key !== 'OK_CLOUD_RELEASE_BASELINE_TAG',
    ),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: devNull,
};

interface ScratchRepo {
  readonly gitDir: string;
  readonly snapshotPreload: string;
  readonly commits: Readonly<
    Record<'fork' | 'main' | 'cloud' | 'onCloud' | 'onMain' | 'cloudIntoMain', string>
  >;
  readonly git: (args: readonly string[], input?: string) => string;
  readonly run: Git;
  readonly checkout: (branch: string, commit: string) => void;
}

async function withScratchRepo<T>(
  releasedApi: string,
  use: (repo: ScratchRepo) => T | Promise<T>,
  ledger: 'empty' | 'missing' = 'empty',
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'ok-contract-landing-'));
  try {
    const worktree = join(dir, 'repo');
    const created = fixtureGit(['init', '-q', worktree], { env: isolatedEnv });
    expect(created.status, created.stderr).toBe(0);
    const gitDir = join(worktree, '.git');
    const env = {
      ...isolatedEnv,
      GIT_DIR: gitDir,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
    };
    const git = (args: readonly string[], input?: string): string => {
      const result = fixtureGit(args, { env, input });
      expect(result.status, `git ${args.join(' ')}: ${result.stderr}`).toBe(0);
      return result.stdout.trim();
    };
    const run: Git = (args) => {
      const result = fixtureGit(args, { env });
      return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    };
    git(['config', 'maintenance.auto', 'false']);
    let blobs = 0;
    const blob = (content: string) => {
      const file = join(dir, `blob-${blobs++}`);
      writeFileSync(file, content);
      return git(['hash-object', '-w', file]);
    };
    const tree = (...entries: string[]) => git(['mktree'], `${entries.join('\n')}\n`);
    const openapi = tree(`100644 blob ${blob(releasedApi)}\tpublic-api.v1.json`);
    const snapshot = currentSnapshot();
    const snapshotPreload = writeToolSnapshotPreload(dir, snapshot, ledger);
    const server = tree(`100644 blob ${blob(snapshot)}\tcloud-tool-contract.json`);
    const packages = tree(
      `040000 tree ${tree(`040000 tree ${openapi}\topenapi`)}\tcore`,
      `040000 tree ${server}\tserver`,
    );
    const changesets = tree(`100644 blob ${blob('{}')}\tconfig.json`);
    const root = tree(`040000 tree ${changesets}\t.changeset`, `040000 tree ${packages}\tpackages`);
    const commit = (message: string, ...parents: string[]) =>
      git(['commit-tree', root, ...parents.flatMap((parent) => ['-p', parent]), '-m', message]);
    const fork = commit('fork');
    const main = commit('main', fork);
    const cloud = commit('cloud tip', commit('cloud', fork));
    const commits = {
      fork,
      main,
      cloud,
      onCloud: commit('on cloud', cloud),
      onMain: commit('on main', main),
      cloudIntoMain: commit('feature/preview into main', main, cloud),
    };
    git(['update-ref', 'refs/remotes/origin/main', main]);
    git(['update-ref', 'refs/remotes/origin/feature/preview', cloud]);
    git(['update-ref', `refs/tags/${RELEASE_TAG}`, fork]);
    const checkout = (branch: string, at: string) => {
      git(['update-ref', `refs/heads/${branch}`, at]);
      git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    };
    return await use({ gitDir, snapshotPreload, commits, git, run, checkout });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the branch a change lands on decides whether breaks against the latest Cloud release are refused', () => {
  const noEvent = (): string => {
    throw new Error('no event payload');
  };
  const noLocalBranches: Git = () => {
    throw new Error('a GitHub Actions run reads no local branches');
  };
  const inActions = (env: Record<string, string>, readFile: (path: string) => string = noEvent) =>
    releaseBreakPolicy({ env: { GITHUB_ACTIONS: 'true', ...env }, readFile, git: noLocalBranches });
  const pullRequest = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/9/merge' };
  const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch' };

  test.each<[string, Record<string, string>, 'refuse' | 'report', string]>([
    [
      'a pull request into feature/preview',
      { ...pullRequest, GITHUB_BASE_REF: 'feature/preview' },
      'report',
      'feature/preview',
    ],
    [
      'a pull request stacked on a branch of feature/preview',
      { ...pullRequest, GITHUB_BASE_REF: 'feat/stack-bottom' },
      'report',
      'feat/stack-bottom',
    ],
    ['a pull request into main', { ...pullRequest, GITHUB_BASE_REF: 'main' }, 'refuse', 'main'],
    [
      'a dispatched run of feature/preview',
      { ...dispatch, GITHUB_REF: 'refs/heads/feature/preview' },
      'report',
      'feature/preview',
    ],
    [
      'a dispatched run of a branch cut from feature/preview',
      { ...dispatch, GITHUB_REF: 'refs/heads/fix/cloud-thing' },
      'report',
      'fix/cloud-thing',
    ],
    ['a dispatched run of main', { ...dispatch, GITHUB_REF: 'refs/heads/main' }, 'refuse', 'main'],
  ])('%s', (_name, env, mode, branch) => {
    expect(inActions(env)).toEqual({ mode, because: expect.stringContaining(branch) });
  });

  test('a run whose branch GitHub Actions does not name refuses', () => {
    for (const env of [
      pullRequest,
      { ...dispatch, GITHUB_REF: `refs/tags/${RELEASE_TAG}` },
      dispatch,
      { GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: '' },
    ])
      expect(inActions(env)).toEqual({
        mode: 'refuse',
        because: expect.stringContaining('unknown'),
      });
  });

  test('a merge group lands on its base branch, and one whose event cannot be read refuses rather than reading its queue ref', () => {
    const eventPath = '/home/runner/work/_temp/_github_workflow/event.json';
    const queue = {
      GITHUB_EVENT_NAME: 'merge_group',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REF: 'refs/heads/gh-readonly-queue/main/pr-9-0123456789abcdef0123456789abcdef01234567',
    };
    const lands = (base_ref: unknown) => (path: string) => {
      expect(path).toBe(eventPath);
      return JSON.stringify({ merge_group: { base_ref } });
    };
    expect(inActions(queue, lands('refs/heads/main')).mode).toBe('refuse');
    expect(inActions(queue, lands('refs/heads/feature/preview')).mode).toBe('report');
    for (const readFile of [noEvent, () => '{', lands(undefined), lands(7), () => 'null'])
      expect(inActions(queue, readFile)).toEqual({
        mode: 'refuse',
        because: expect.stringContaining('unknown'),
      });
    const { GITHUB_EVENT_PATH: _path, ...unnamed } = queue;
    expect(inActions(unnamed, lands('refs/heads/feature/preview'))).toEqual({
      mode: 'refuse',
      because: expect.stringContaining('unknown'),
    });
  });

  test('a local checkout lands on main, even one cut from the retired feature/preview, whether or not origin still has that branch', async () => {
    await withScratchRepo('{}\n', ({ commits, checkout, git, run }) => {
      const landsOnMain = () => {
        const verdict = releaseBreakPolicy({ env: {}, readFile: noEvent, git: run });
        expect(verdict).toEqual({ mode: 'refuse', because: expect.stringContaining('main') });
        expect(verdict.because).not.toContain('unknown');
        expect(verdict.because).not.toContain('feature/preview');
      };
      for (const [branch, at] of [
        ['fix/cloud-thing', commits.onCloud],
        ['feature/preview', commits.cloud],
        ['fix/main-thing', commits.onMain],
        ['main', commits.main],
        ['fix/at-the-fork', commits.fork],
      ] as const) {
        checkout(branch, at);
        landsOnMain();
      }
      git(['update-ref', '-d', 'refs/remotes/origin/feature/preview']);
      checkout('fix/cloud-thing', commits.onCloud);
      landsOnMain();
      expect(releaseBreakPolicy({ env: {}, readFile: noEvent, git: run }).because).toContain(
        'OK_CLOUD_LANDING_BRANCH',
      );
    });
  });

  test('a local checkout without origin/main refuses and says which ref to fetch', async () => {
    await withScratchRepo('{}\n', ({ commits, checkout, git, run }) => {
      const local = () => releaseBreakPolicy({ env: {}, readFile: noEvent, git: run });
      checkout('fix/cloud-thing', commits.onCloud);
      git(['update-ref', '-d', 'refs/remotes/origin/main']);
      expect(local()).toEqual({ mode: 'refuse', because: expect.stringContaining('origin/main') });
    });
  });

  test('a local checkout that cannot be compared with a base branch names OK_CLOUD_LANDING_BRANCH and the origin ref it needs, and following that advice decides the landing', async () => {
    await withScratchRepo('{}\n', ({ commits, checkout, git, run }) => {
      const local = (env: Record<string, string> = {}) =>
        releaseBreakPolicy({ env, readFile: noEvent, git: run });
      const namesOverride = (because: string) => {
        expect(because).toContain('outside GitHub Actions');
        expect(because).toContain('OK_CLOUD_LANDING_BRANCH');
        expect(because).toContain('refs/remotes/origin/<branch>');
      };
      checkout('fix/cloud-thing', commits.onCloud);
      git(['update-ref', '-d', 'refs/remotes/origin/main']);
      const withoutMain = local();
      expect(withoutMain.mode).toBe('refuse');
      expect(withoutMain.because).toContain('cannot be compared with origin/main');
      namesOverride(withoutMain.because);
      expect(local({ OK_CLOUD_LANDING_BRANCH: 'feature/preview' }).mode).toBe('report');
      git(['update-ref', 'refs/remotes/origin/main', commits.main]);
      git(['update-ref', '-d', 'refs/remotes/origin/feature/preview']);
      expect(local({ OK_CLOUD_LANDING_BRANCH: 'feature/preview' }).mode).toBe('refuse');
    });
  });

  test('a local run lands on the branch OK_CLOUD_LANDING_BRANCH names, whatever the checkout was cut from', async () => {
    await withScratchRepo('{}\n', ({ commits, checkout, git, run }) => {
      const local = (env: Record<string, string> = {}) =>
        releaseBreakPolicy({ env, readFile: noEvent, git: run });
      const landsOn = (branch: string) => local({ OK_CLOUD_LANDING_BRANCH: branch });
      checkout('cloud-into-main', commits.cloudIntoMain);
      const intoMain = landsOn('main');
      expect(intoMain.mode).toBe('refuse');
      expect(intoMain.because).toContain('OK_CLOUD_LANDING_BRANCH');
      checkout('feature/preview', commits.cloud);
      expect(landsOn('main').mode).toBe('refuse');
      checkout('fix/main-thing', commits.onMain);
      expect(local().mode).toBe('refuse');
      const intoCloud = landsOn('feature/preview');
      expect(intoCloud.mode).toBe('report');
      expect(intoCloud.because).toContain('OK_CLOUD_LANDING_BRANCH');
      expect(intoCloud.because).toContain('feature/preview');
      git(['update-ref', 'refs/remotes/origin/feat/stack-bottom', commits.onCloud]);
      expect(landsOn('feat/stack-bottom')).toEqual({
        mode: 'report',
        because: expect.stringContaining('feat/stack-bottom'),
      });
    });
  });

  test('a local run whose OK_CLOUD_LANDING_BRANCH is not a branch fetched from origin refuses, naming the value', async () => {
    await withScratchRepo('{}\n', ({ commits, checkout, git, run }) => {
      const local = (env: Record<string, string> = {}) =>
        releaseBreakPolicy({ env, readFile: noEvent, git: run });
      checkout('fix/cloud-thing', commits.onCloud);
      git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
      expect(local().because).not.toContain('unknown');
      for (const named of [
        '',
        'origin/main',
        'refs/heads/main',
        'HEAD',
        'mian',
        'fix/cloud-thing',
      ]) {
        const verdict = local({ OK_CLOUD_LANDING_BRANCH: named });
        expect(verdict.mode, named).toBe('refuse');
        expect(verdict.because, named).toContain('unknown');
        expect(verdict.because, named).toContain(
          `OK_CLOUD_LANDING_BRANCH is ${JSON.stringify(named)}`,
        );
      }
    });
  });

  test('GitHub Actions decides from its own landing whatever OK_CLOUD_LANDING_BRANCH says, so a change landing on main still refuses', () => {
    const queueIntoMain = {
      GITHUB_EVENT_NAME: 'merge_group',
      GITHUB_EVENT_PATH: '/home/runner/work/_temp/_github_workflow/event.json',
      GITHUB_REF: 'refs/heads/gh-readonly-queue/main/pr-9-0123456789abcdef0123456789abcdef01234567',
    };
    const event = () => JSON.stringify({ merge_group: { base_ref: 'refs/heads/main' } });
    const toCloud = { OK_CLOUD_LANDING_BRANCH: 'feature/preview' };
    expect(inActions({ ...pullRequest, GITHUB_BASE_REF: 'main', ...toCloud })).toEqual({
      mode: 'refuse',
      because: expect.stringContaining('this pull request merges into main'),
    });
    expect(inActions({ ...queueIntoMain, ...toCloud }, event)).toEqual({
      mode: 'refuse',
      because: expect.stringContaining('this merge group lands on main'),
    });
    expect(inActions({ ...dispatch, GITHUB_REF: 'refs/heads/main', ...toCloud }).mode).toBe(
      'refuse',
    );
    expect(
      inActions({
        ...pullRequest,
        GITHUB_BASE_REF: 'feature/preview',
        OK_CLOUD_LANDING_BRANCH: 'main',
      }),
    ).toEqual({
      mode: 'report',
      because: expect.stringContaining('this pull request merges into feature/preview'),
    });
  });
});

describe('where a change does not land on main', () => {
  const found = {
    kind: 'found',
    tag: 'v0.84.1-cloud.1927',
    document: JSON.stringify(released),
  } as const;
  const removed = apiEdited((d) => delete d.paths['/v1/workspaces']);
  const broken = edited((c) => delete c.tools.brains);

  test('a release, or an accepted-breaks file, the check cannot read fails the gate where it is read', () => {
    for (const outcome of [
      checkPublicApi({ kind: 'failed', message: 'offline' }, removed),
      checkPublicApi({ ...found, document: '{' }, removed),
      checkPublicApi(found, removed, parseAcceptedBreaks('{')),
    ]) {
      expect(outcome.status).toBe('breaking');
    }
  });

  const runCheck = (
    tools: ReturnType<typeof checkContract>,
    api: ReturnType<typeof checkPublicApi> | undefined,
    githubActions: boolean,
  ) => {
    const written = { stdout: '', stderr: '' };
    const passes = writeCheckOutcomes(tools, api, {
      stdout: (text) => {
        written.stdout += text;
      },
      stderr: (text) => {
        written.stderr += text;
      },
      githubActions,
    });
    return { ...written, passes };
  };
  const staleSnapshot =
    'cloud-tool-contract.json is stale. Run: pnpm --dir packages/server run cloud-contract:write && pnpm --dir packages/cli run local-tool-contract:write && pnpm --dir packages/server run cloud-contract:check && pnpm --dir packages/cli run local-tool-contract:check';

  test.each([
    [0, false],
    [1, false],
    [1, true],
    [2, false],
  ] as const)('Cloud tools at major %i with a declaration %s', (major, pass) => {
    const read = releasedMajor(major, pass);
    const snapshot = serializeContract(baseline);
    const base = { ref: 'start', snapshot };
    const { result, report } = gateResult(serializeContract(broken), broken, read, base);
    expect(runCheck(result, undefined, true).passes).toBe(pass);
    expect((report ?? result).message).toContain('brains: tool removed or renamed');
    if (!pass) {
      expect(result.message).toContain('pnpm --dir packages/server run cloud-contract:write');
      expect(result.message).toContain('pnpm --dir packages/cli run local-tool-contract:write');
      expect(result.message).toContain('pnpm --dir packages/server run cloud-contract:check');
      expect(result.message).toContain('pnpm --dir packages/cli run local-tool-contract:check');
    } else {
      expect(report?.status).toBe('allowed');
      const stale = runCheck(gateResult(snapshot, broken, read).result, undefined, true);
      expect(stale.passes).toBe(false);
      expect(stale.stderr).toContain(staleSnapshot);
      expect(gateResult(undefined, broken, read, base).result.status).toBe('stale');
      expect(() => gateResult('{', broken, read, base)).toThrow();
    }
  });

  test('a stale or missing tool snapshot still fails the gate', () => {
    const regenerated = edited((c) => {
      c.tools.exec.inputSchema.properties.cwd = { type: 'string' };
    });
    for (const committed of [serializeContract(baseline), undefined]) {
      const result = checkContract(committed, regenerated, unread, 'report');
      expect(result.status).toBe('stale');
      expect(runCheck(result, undefined, false).passes).toBe(false);
    }
    const unregenerated = checkContract(
      serializeContract(baseline),
      broken,
      releasedMajor(0, true),
      'report',
    );
    expect(unregenerated.status).toBe('allowed');
    expect(runCheck(unregenerated, undefined, false).passes).toBe(false);
  });

  test('a tool break within a released app major is reported, not refused, and passes once the snapshot is regenerated', () => {
    expect(checkContract(serializeContract(baseline), broken, releasedMajor(1)).status).toBe(
      'breaking',
    );
    const reported = checkContract(serializeContract(baseline), broken, releasedMajor(1), 'report');
    expect(reported.status).toBe('reported');
    expect(reported.message).toContain('\n  - brains: tool removed or renamed\n');
    expect(reported.message).toContain('a change that lands on main');
    const sinceBase = gateResult(
      serializeContract(broken),
      broken,
      releasedMajor(1),
      { ref: 'base-sha', snapshot: serializeContract(baseline) },
      'report',
    );
    expect(sinceBase.result).toEqual({
      status: 'current',
      message: 'cloud-tool-contract.json is current.',
    });
    expect(sinceBase.report?.status).toBe('reported');
    expect(sinceBase.report?.message).toContain('Since base-sha: ');
    expect(sinceBase.report?.message).toContain('\n  - brains: tool removed or renamed\n');
  });

  test('a --check that fails on a reported tool break says at error level that the committed snapshot is stale, and still lists the break as a warning', () => {
    const tools = checkContract(serializeContract(baseline), broken, releasedMajor(1), 'report');
    expect(tools.status).toBe('reported');

    const actions = runCheck(tools, undefined, true);
    expect(actions.passes).toBe(false);
    expect(actions.stdout).toContain('\n  - brains: tool removed or renamed\n');
    const warning = actions.stdout.split('\n').find((line) => line.startsWith('::warning::'));
    expect(warning).toContain('%0A  - brains: tool removed or renamed%0A');
    expect(actions.stderr.split('\n')).toContain(staleSnapshot);
    expect(actions.stderr.split('\n')).toContain(`::error::${staleSnapshot}`);

    const local = runCheck(tools, undefined, false);
    expect(local.passes).toBe(false);
    expect(local.stdout).toContain('\n  - brains: tool removed or renamed\n');
    expect(local.stdout).not.toContain('::warning::');
    expect(local.stderr.split('\n')).toContain(staleSnapshot);
    expect(local.stderr).not.toContain('::error::');
  });

  test('a --check that compares no release passes on a current snapshot with nothing at error level', () => {
    const tools = checkContract(serializeContract(baseline), baseline, unread, 'report');
    expect(tools.status).toBe('current');

    const actions = runCheck(tools, undefined, true);
    expect(actions.passes).toBe(true);
    expect(actions.stdout).toBe('cloud-tool-contract.json is current.\n');
    expect(actions.stderr).toBe('');
    expect(runCheck(tools, checkPublicApi(found, removed), true).passes).toBe(false);
  });
});

describe('a break against the latest Cloud release where a change lands on main, before and after v1.0.0', () => {
  const found = {
    kind: 'found',
    tag: 'v0.84.1-cloud.1927',
    document: JSON.stringify(released),
  } as const;
  const removed = apiEdited((d) => delete d.paths['/v1/workspaces']);
  const breakLine = '  - GET /v1/workspaces: operation removed or moved';
  const stableAt =
    (tag: string, major: number): (() => NewestStable) =>
    () => ({ kind: 'read', tag, major });
  const unreadable = (): NewestStable => ({
    kind: 'failed',
    message: 'Could not list public stable release tags: Could not resolve host',
  });
  const outcomes = (api: ReturnType<typeof checkPublicApi>) => {
    const written = { stdout: '', stderr: '' };
    const passes = writeCheckOutcomes(
      checkContract(serializeContract(baseline), baseline, unread),
      api,
      {
        stdout: (text) => {
          written.stdout += text;
        },
        stderr: (text) => {
          written.stderr += text;
        },
        githubActions: true,
      },
    );
    return { ...written, passes };
  };

  test('while the newest public stable is 0.x, the break is reported, not refused, and points to the declaration', () => {
    const api = checkPublicApi(found, removed, {}, stableAt('v0.89.23', 0));
    expect(api.status).toBe('reported');
    expect(api.message).toContain(`\n${breakLine}\n`);
    expect(api.message).toContain('the newest public stable tag is v0.89.23');
    expect(api.message).toContain('.changeset/breaking-<name>.md');
    expect(api.message).toContain('some may already be on main');
    expect(api.message).toContain('declares only the breaks it introduces');
    expect(api.message).not.toContain('To retire an operation, declare it with procedure(');
    expect(api.message).not.toContain('Keep the old operation or field working');

    const run = outcomes(api);
    expect(run.passes).toBe(true);
    expect(run.stdout).toContain(`\n${breakLine}\n`);
    expect(run.stdout.split('\n').some((line) => line.startsWith('::warning::'))).toBe(true);
    expect(run.stderr).toBe('');
  });

  test('once the newest public stable is 1.x, the break is refused', () => {
    for (const tag of ['v1.0.0', 'v1.4.2', 'v2.0.0']) {
      const api = checkPublicApi(found, removed, {}, stableAt(tag, Number(tag[1])));
      expect(api.status, tag).toBe('breaking');
      expect(api.message, tag).toContain(`\n${breakLine}\n`);
      expect(api.message, tag).toContain(`the newest public stable tag is ${tag}`);
      expect(api.message, tag).toContain('To retire an operation, declare it with procedure(');
      const run = outcomes(api);
      expect(run.passes, tag).toBe(false);
      expect(run.stderr, tag).toContain(`\n${breakLine}\n`);
    }
  });

  describe('a check with --base refuses only the breaks the change adds', () => {
    const onBase = { ref: 'base0001', document: removed, accepted: {} };
    const renamed = apiEdited((d) => {
      delete d.paths['/v1/workspaces'];
      delete d.paths['/v1/brains'].post;
    });
    const addedLine = '  - POST /v1/brains: operation removed or moved';

    const stable = {
      ...found,
      tag: 'v1.0.0',
      baseline: 'stable',
      changesetFiles: new Set<string>(),
      toolSnapshot: serializeContract(baseline),
    } as const;
    const compareStable = (head: PublicApiDocument, base?: PublicApiDocument) =>
      checkPublicApi(
        stable,
        head,
        {},
        stableAt(stable.tag, 1),
        base ? { ref: 'base0001', document: base, accepted: {} } : undefined,
        releasedMajor(1, true),
      );

    test('rejects malformed responses before attributing a removal to the change or its base', () => {
      for (const responses of [
        null,
        { '200': null },
        { '200': { content: null } },
        { '200': { $ref: '#/components/responses/Page' } },
      ]) {
        const invalid = apiEdited((d) => {
          d.components.responses = { Page: null };
          d.paths['/v1/workspaces'].get.responses = responses;
        });
        const badRelease = { ...stable, document: JSON.stringify(invalid) };
        const fromRelease = checkPublicApi(
          badRelease,
          removed,
          {},
          stableAt(stable.tag, 1),
          undefined,
          releasedMajor(1, true),
        );
        expect(fromRelease.status).toBe('breaking');
        expect(fromRelease.message).toContain('at v1.0.0:');
        expect(compareStable(invalid).status).toBe('breaking');
        expect(compareStable(removed, invalid).message).toContain('at base0001:');
      }
      const deleted = apiEdited((d) => {
        const responses = d.paths['/v1/workspaces'].get.responses;
        responses['201'] = responses['200'];
        delete responses['200'];
      });
      expect(compareStable(deleted).status).toBe('reported');
    });

    test('stable comparisons cannot subtract or acknowledge an unfollowed link on any input', () => {
      const link = { $ref: 'other.json#/Next' };
      const addLink = (d: Json) => {
        d.paths['/v1/workspaces'].get.responses['200'].links = { example: link };
      };
      const linked = apiEdited(addLink);
      const mixed = apiEdited((d) => {
        addLink(d);
        delete d.paths['/v1/brains'].post;
      });
      const linkedRelease = { ...stable, document: JSON.stringify(linked) };
      const acknowledgement = publicApiBreaks(released, linked);
      for (const result of [
        compareStable(mixed, linked),
        compareStable(removed, linked),
        checkPublicApi(
          linkedRelease,
          removed,
          { [stable.tag]: acknowledgement },
          stableAt(stable.tag, 1),
          onBase,
          releasedMajor(1, true),
        ),
      ]) {
        expect(result.status).toBe('breaking');
        expect(result.message).toContain('other.json#/Next');
        expect(result.message).toContain('base0001');
      }
    });

    test('default responses and named example references are not literal schema data', () => {
      const ref = { $ref: 'other.json#/Error' };
      const withDefault = apiEdited((d) => {
        d.paths['/v1/workspaces'].get.responses.default = {
          content: { 'application/json': { schema: ref } },
        };
      });
      expect(checkPublicApi(found, withDefault, {}, stableAt('v0.9.0', 0)).status).toBe('breaking');
      const withExamples = (example: Json) =>
        apiEdited((d) => {
          const media = d.paths['/v1/workspaces'].get.responses['200'].content['application/json'];
          media.examples = { default: example };
          media.schema.default = ref;
          media.schema.examples = [ref];
        });
      expect(compareStable(withExamples(ref)).status).toBe('breaking');
      expect(compareStable(withExamples({ $ref: '#/components/schemas/Workspace' })).status).toBe(
        'breaking',
      );
      expect(compareStable(withExamples({ value: ref })).status).not.toBe('breaking');
      expect(publicApiBreaks(released, withExamples({ value: ref }))).not.toContainEqual(
        expect.stringContaining('other.json#/Error'),
      );
    });

    test('preserves fallback refusals and checks streamed item fields without reading literal link payloads', () => {
      const ref = { $ref: 'other.json#/Item' };
      const malformed = apiEdited((d) => {
        d.paths['/v1/workspaces'].get.responses = ref;
      });
      expect(checkPublicApi(found, malformed, {}, stableAt('v0.9.0', 0)).status).toBe('breaking');
      const streamed = apiEdited((d) => {
        d.paths['/v1/workspaces'].get.responses['200'].content['application/jsonl'] = {
          itemSchema: { type: 'object', properties: { example: ref } },
        };
      });
      expect(compareStable(streamed).status).toBe('breaking');
      const literal = apiEdited((d) => {
        d.paths['/v1/workspaces'].get.responses['200'].links = {
          next: { operationId: 'next', requestBody: { default: ref } },
        };
      });
      expect(compareStable(literal).status).toBe('current');
    });

    test('schema references cannot stand in for a path, request or response', () => {
      const ref = { $ref: '#/components/schemas/Workspace' };
      const edits: ApiEdit[] = [
        (d) => {
          d.paths['/v1/workspaces'] = ref;
        },
        (d) => {
          d.paths['/v1/brains'].post.requestBody = ref;
        },
        (d) => {
          d.paths['/v1/workspaces'].get.responses['200'] = ref;
        },
      ];
      for (const edit of edits)
        expect(compareStable(apiEdited(edit))).toMatchObject({
          status: 'breaking',
          message: expect.stringContaining('unsupported reference'),
        });
    });

    test('accepts recursive schemas and literal $ref data, not inherited targets or cyclic aliases', () => {
      const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
      const schema = (name: string) =>
        apiEdited((d) => {
          d.components.schemas.A = ref('B');
          d.components.schemas.B = ref('A');
          d.components.schemas.Workspace.properties.child = ref(name);
          d.components.schemas.Workspace.properties.$ref = { type: 'string' };
          d.components.schemas.Workspace.example = { $ref: 1 };
          d.paths['/v1/workspaces'].get.responses['200'].content['application/json'].schema =
            ref('Workspace');
        });
      expect(compareStable(schema('Workspace')).status).toBe('reported');
      expect(compareStable(schema('__proto__')).message).toContain('unresolved reference');
      expect(compareStable(schema('A')).message).toContain('circular reference');
      const literal = apiEdited((d) => {
        const media = d.paths['/v1/workspaces'].get.responses['200'].content['application/json'];
        media.example = { $ref: 1 };
        media.schema.properties.$ref = { $ref: 'other.json#/Name' };
      });
      expect(publicApiBreaks(released, literal)).toContainEqual(
        expect.stringContaining('other.json#/Name'),
      );
    });

    test('malformed operations and missing or nested external references are not removals', () => {
      const invalid = apiEdited((d) => {
        d.paths['/v1/workspaces'].get = null;
      });
      expect(compareStable(invalid)).toMatchObject({
        status: 'breaking',
        message: expect.stringContaining('working tree: invalid operation at GET /v1/workspaces'),
      });
      const missing = apiEdited((d) => {
        d.paths['/v1/workspaces'].get.responses['200'].content['application/json'].schema = {
          $ref: '#/components/schemas/Missing',
        };
      });
      expect(compareStable(missing)).toMatchObject({
        status: 'breaking',
        message: expect.stringContaining('unresolved reference #/components/schemas/Missing'),
      });
      const external = apiEdited((d) => {
        d.components.schemas.Workspace.properties.name = { $ref: 'other.json#/Name' };
        d.paths['/v1/workspaces'].get.responses['200'].content['application/json'].schema = {
          $ref: '#/components/schemas/Workspace',
        };
      });
      expect(compareStable(removed, external)).toMatchObject({
        status: 'breaking',
        message: expect.stringContaining('base0001: unsupported reference other.json#/Name'),
      });
      const mixed = structuredClone(external);
      delete mixed.paths?.['/v1/brains'];
      expect(compareStable(mixed, external)).toMatchObject({
        status: 'breaking',
        message: expect.stringContaining('working tree: unsupported reference other.json#/Name'),
      });
    });
    test.each([false, true])('v1 stable with and without a base, declared %s', (declared) => {
      for (const base of [undefined, onBase]) {
        const api = checkPublicApi(
          stable,
          renamed,
          {},
          stableAt(stable.tag, 1),
          base,
          releasedMajor(1, declared),
        );
        expect(api.status).toBe(declared ? 'reported' : 'breaking');
        expect(api.message).toContain(addedLine);
        expect(api.message).toContain(breakLine);
        if (base) expect(api.message).toContain('already on base0001');
        const run = outcomes(api);
        expect(run.passes).toBe(declared);
        if (declared) expect(run.stdout).toContain('::warning::');
      }
    });

    test('a declaration requires a readable, fully compared stable', () => {
      const unsupported = apiEdited((d) => {
        d.paths['/v1/brains'].post.requestBody = { $ref: '#/components/requestBodies/Brain' };
      });
      const read = stableAt(stable.tag, 1);
      const declared = releasedMajor(1, true);
      for (const api of [
        checkPublicApi(stable, removed, {}, unreadable, undefined, declared),
        checkPublicApi({ ...stable, document: '{' }, removed, {}, read, undefined, declared),
        checkPublicApi(stable, unsupported, {}, read, undefined, declared),
        checkPublicApi(stable, {}, {}, read, undefined, declared),
      ]) {
        expect(api.status).toBe('breaking');
        expect(outcomes(api).passes).toBe(false);
      }
    });

    test('a break already on the base is reported, not refused, once the newest public stable is 1.x', () => {
      const notRead = (): NewestStable => {
        throw new Error('the newest public stable was read for a change that adds no break');
      };
      const api = checkPublicApi(found, removed, {}, notRead, onBase);
      expect(api.status).toBe('reported');
      expect(api.message).toContain(`\n${breakLine}\n`);
      expect(api.message).toContain('already on base0001 break v0.84.1-cloud.1927');
      expect(outcomes(api).passes).toBe(true);
    });

    test('a break the change adds is refused once the newest public stable is 1.x, and the breaks on the base are listed apart from it', () => {
      const api = checkPublicApi(found, renamed, {}, stableAt('v1.0.0', 1), onBase);
      expect(api.status).toBe('breaking');
      const [refused, inherited] = api.message.split('already on base0001');
      expect(refused).toContain('changes since base0001 break v0.84.1-cloud.1927');
      expect(refused).toContain(`\n${addedLine}\n`);
      expect(refused).not.toContain(breakLine);
      expect(inherited).toContain(`\n${breakLine}\n`);
      expect(outcomes(api).passes).toBe(false);
    });

    test('while the newest public stable is 0.x, the break the change adds is reported as its own', () => {
      const api = checkPublicApi(found, renamed, {}, stableAt('v0.89.23', 0), onBase);
      expect(api.status).toBe('reported');
      expect(api.message).toContain('only the breaks this change adds since base0001');
      expect(api.message).not.toContain('some may already be on main');
    });

    test('an acknowledged break on the base is neither refused nor listed', () => {
      const accepted = {
        'v0.84.1-cloud.1927': ['GET /v1/workspaces: operation removed or moved'],
      };
      expect(checkPublicApi(found, removed, accepted, stableAt('v1.0.0', 1), onBase)).toEqual(
        checkPublicApi(found, removed, accepted, stableAt('v1.0.0', 1)),
      );
    });

    test("a break the base acknowledged and the change no longer does is the change's own", () => {
      const line = 'GET /v1/workspaces: operation removed or moved';
      const api = checkPublicApi(found, removed, {}, stableAt('v1.0.0', 1), {
        ...onBase,
        accepted: { 'v0.84.1-cloud.1927': [line] },
      });
      expect(api.status).toBe('breaking');
      expect(api.message).toContain('changes since base0001 break v0.84.1-cloud.1927');
      expect(api.message).toContain(`\n${breakLine}\n`);
      const otherRelease = {
        ...onBase,
        accepted: { 'v0.84.1-cloud.1900': [line] },
      };
      expect(checkPublicApi(found, removed, {}, stableAt('v1.0.0', 1), otherRelease).status).toBe(
        'reported',
      );
    });

    test('a reference the base already could not follow does not refuse the change', () => {
      const unfollowed = apiEdited((d) => {
        d.paths['/v1/brains'].post.requestBody = { $ref: '#/components/requestBodies/Brain' };
      });
      const api = checkPublicApi(found, unfollowed, {}, stableAt('v1.0.0', 1), {
        ref: 'base0001',
        document: unfollowed,
        accepted: {},
      });
      expect(api.status).toBe('reported');
      expect(checkPublicApi(found, unfollowed, {}, stableAt('v1.0.0', 1)).status).toBe('breaking');
    });

    test.each([
      ['length', { minLength: 2 }, { minLength: 5 }, { minLength: 3 }, { minLength: 6 }],
      ['upper length', { maxLength: 100 }, { maxLength: 20 }, { maxLength: 40 }, { maxLength: 10 }],
      ['minimum', { minimum: 2 }, { minimum: 5 }, { minimum: 3 }, { exclusiveMinimum: 5 }],
      ['maximum', { maximum: 10 }, { maximum: 5 }, { maximum: 7 }, { exclusiveMaximum: 5 }],
      [
        'exclusive minimum',
        { minimum: 2 },
        { exclusiveMinimum: 5 },
        { minimum: 5 },
        { minimum: 6 },
      ],
      [
        'exclusive maximum',
        { maximum: 10 },
        { exclusiveMaximum: 5 },
        { maximum: 5 },
        { maximum: 4 },
      ],
    ] as const)(
      'inherits a relaxed %s but refuses a further restriction',
      (name, original, parent, relaxed, tighter) => {
        const withLimit = (limit: Record<string, number>) =>
          apiEdited((d) => {
            const schema = { type: name.endsWith('length') ? 'string' : 'number', ...limit };
            d.paths['/v1/workspaces'].get.parameters = [{ in: 'query', name: 'q', schema }];
          });
        const release = { ...stable, document: JSON.stringify(withLimit(original)) };
        const compare = (limit: Record<string, number>) =>
          checkPublicApi(release, withLimit(limit), {}, stableAt(stable.tag, 1), {
            ref: 'base0001',
            document: withLimit(parent),
            accepted: {},
          });
        const inherited = compare(relaxed);
        expect(inherited.status).toBe('reported');
        expect(inherited.message).toContain('already on base0001');
        expect(outcomes(inherited).passes).toBe(true);
        const refused = compare(tighter);
        expect(refused.status).toBe('breaking');
        expect(refused.message).toContain("'@inkeep/openknowledge': minor");
        expect(refused.message).toContain('no installed version can notice');
      },
    );

    test("a pull request run without --base takes the merge commit's first parent as the base, fetching it when the checkout lacks it", () => {
      const merge = 'tree t\nparent base0001\nparent head0001\nauthor a\n\nMerge\nparent ignored';
      const pr = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request' };
      const calls: string[] = [];
      const git =
        (has: boolean, fetches: boolean, headText = merge) =>
        (args: readonly string[]) => {
          calls.push(args.join(' '));
          if (args[0] === 'cat-file' && args[1] === '-p')
            return { ok: true, stdout: headText, stderr: '' };
          if (args[0] === 'cat-file') return { ok: has, stdout: '', stderr: '' };
          return { ok: fetches, stdout: '', stderr: fetches ? '' : 'fatal: unreachable' };
        };
      expect(pullRequestBase(pr, git(true, false))).toBe('base0001');
      expect(calls.some((call) => call.startsWith('fetch'))).toBe(false);
      expect(pullRequestBase(pr, git(false, true))).toBe('base0001');
      expect(calls).toContain('fetch --quiet --no-tags --depth=1 origin base0001');
      expect(() => pullRequestBase(pr, git(false, false))).toThrow(
        'Could not fetch base0001, the base of this pull request',
      );
      expect(pullRequestBase(pr, git(true, true, 'tree t\nparent only0001\n'))).toBeUndefined();
      const noHead = (args: readonly string[]) =>
        args[1] === '-p'
          ? { ok: false, stdout: '', stderr: 'fatal: Not a valid object name HEAD' }
          : { ok: true, stdout: '', stderr: '' };
      expect(pullRequestBase(pr, noHead)).toBeUndefined();
      const unread = () => {
        throw new Error('git was read outside a pull request run');
      };
      expect(
        pullRequestBase({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch' }, unread),
      ).toBeUndefined();
      expect(pullRequestBase({ GITHUB_EVENT_NAME: 'pull_request' }, unread)).toBeUndefined();
    });

    test('the base snapshot and acknowledgments are read from the commit, before the folder move too, and an absent snapshot reads as none', () => {
      const document = JSON.stringify(removed);
      const fromServer = {
        api: '../core/openapi/public-api.v1.json',
        accepted: 'cloud-api-accepted-breaks.json',
      };
      const earlier = (file: string) =>
        preMovePath(posix.join('public/openknowledge/packages/server', file)) as string;
      const done = (status: number, stdout = '', stderr = '') =>
        ({ kind: 'completed', status, stdout, stderr }) as const;
      const at =
        (where: 'current' | 'earlier', files: Partial<Record<keyof typeof fromServer, string>>) =>
        (args: readonly string[]) => {
          if (args[0] === 'rev-parse') return done(0, 'public/openknowledge/packages/server/\n');
          for (const [name, content] of Object.entries(files)) {
            const file = fromServer[name as keyof typeof fromServer];
            const spec = where === 'current' ? `base0001:./${file}` : `base0001:${earlier(file)}`;
            if (args[0] === 'show' && args[1] === spec) return done(0, content);
            if (
              args[0] === 'ls-tree' &&
              where === 'earlier' &&
              args.includes('--full-tree') &&
              args.at(-1)?.endsWith(earlier(file))
            )
              return done(0, `${earlier(file)}\n`);
          }
          if (args[0] === 'show') return done(128, '', 'fatal: not in base0001');
          if (args[0] === 'ls-tree') return done(0);
          return done(128, '', 'fatal: unexpected read');
        };
      const accepted = { 'v0.84.1-cloud.1927': ['GET /v1/workspaces: operation removed or moved'] };
      expect(readBasePublicApi('base0001', at('current', { api: document }))).toEqual(onBase);
      expect(readBasePublicApi('base0001', at('earlier', { api: document }))).toEqual(onBase);
      expect(
        readBasePublicApi(
          'base0001',
          at('current', { api: document, accepted: JSON.stringify(accepted) }),
        ),
      ).toEqual({ ...onBase, accepted });
      expect(readBasePublicApi('base0001', at('current', {}))).toBeUndefined();
      expect(() => readBasePublicApi('base0001', at('current', { api: '{' }))).toThrow(
        'packages/core/openapi/public-api.v1.json at base0001 is not valid JSON',
      );
      expect(() =>
        readBasePublicApi('base0001', at('current', { api: document, accepted: '{' })),
      ).toThrow('packages/server/cloud-api-accepted-breaks.json at base0001 is unreadable');
    });
  });

  test('when the newest public stable cannot be read, the break is refused as before', () => {
    const api = checkPublicApi(found, removed, {}, unreadable);
    expect(api.status).toBe('breaking');
    expect(api.message).toContain('could not be read');
    expect(api.message).toContain('Could not resolve host');
    expect(outcomes(api).passes).toBe(false);
    expect(checkPublicApi(found, removed).status).toBe('breaking');
  });

  test('a comparison that could not follow a reference is refused whatever the newest public stable is', () => {
    const unfollowed = apiEdited((d) => {
      d.paths['/v1/brains'].post.requestBody = { $ref: '#/components/requestBodies/Brain' };
    });
    const notRead = (): NewestStable => {
      throw new Error('the newest public stable was read for an incomplete comparison');
    };
    for (const current of [
      unfollowed,
      apiEdited((d) => {
        d.paths['/v1/brains'].post.requestBody = { $ref: '#/components/requestBodies/Brain' };
        delete d.paths['/v1/workspaces'];
      }),
    ]) {
      const api = checkPublicApi(found, current, {}, notRead);
      expect(api.status).toBe('breaking');
      expect(api.message).toContain(
        '#/components/requestBodies/Brain: this check does not follow references outside #/components/schemas/',
      );
      expect(api.message).toContain('could not be compared with v0.84.1-cloud.1927');
      expect(outcomes(api).passes).toBe(false);
    }
  });

  test('an acknowledgment that lists the unfollowed-reference line does not turn the incomplete comparison into a pass or a report', () => {
    const line =
      '#/components/requestBodies/Brain: this check does not follow references outside #/components/schemas/';
    const unfollowed = apiEdited((d) => {
      d.paths['/v1/brains'].post.requestBody = { $ref: '#/components/requestBodies/Brain' };
    });
    const alsoRemoved = apiEdited((d) => {
      d.paths['/v1/brains'].post.requestBody = { $ref: '#/components/requestBodies/Brain' };
      delete d.paths['/v1/workspaces'];
    });
    const notRead = (): NewestStable => {
      throw new Error('the newest public stable was read for an incomplete comparison');
    };
    for (const current of [unfollowed, alsoRemoved]) {
      const accepted = { 'v0.84.1-cloud.1927': [line] };
      const api = checkPublicApi(found, current, accepted, notRead);
      expect(api.status).toBe('breaking');
      expect(api.message).toContain(`\n  - ${line}\n`);
      expect(api.message).toContain('could not be compared with v0.84.1-cloud.1927');
      expect(checkPublicApi(found, current, accepted).status).toBe('breaking');
    }
  });

  test('the newest public stable is read only for a break, and never turns an unreadable release into a report', () => {
    const notRead = (): NewestStable => {
      throw new Error('the newest public stable was read without a break');
    };
    expect(checkPublicApi(found, released, {}, notRead).status).toBe('current');
    expect(
      checkPublicApi(
        found,
        removed,
        { 'v0.84.1-cloud.1927': ['GET /v1/workspaces: operation removed or moved'] },
        notRead,
      ).status,
    ).toBe('current');
    expect(checkPublicApi({ kind: 'none' }, removed, {}, notRead).status).toBe('current');
    for (const outcome of [
      checkPublicApi({ kind: 'failed', message: 'offline' }, removed, {}, stableAt('v0.1.0', 0)),
      checkPublicApi({ ...found, document: '{' }, removed, {}, stableAt('v0.1.0', 0)),
      checkPublicApi(found, removed, parseAcceptedBreaks('{'), stableAt('v0.1.0', 0)),
    ])
      expect(outcome.status).toBe('breaking');
  });

  test('the /v1 baseline is the newest stable once it is v1.x and the newest Cloud release before that, and an unreadable stable picks neither', () => {
    const cloud: ReleaseRead = { kind: 'found', tag: 'v0.90.0-cloud.1', document: '{}' };
    const readStable = (tag: string): ReleaseRead => ({
      kind: 'found',
      tag,
      document: '{}',
      baseline: 'stable',
      changesetFiles: new Set(),
      toolSnapshot: serializeContract(baseline),
    });
    const notCloud = (): ReleaseRead => {
      throw new Error('the Cloud releases were read once a v1.x stable exists');
    };
    expect(readPublicApiBaseline(stableAt('v1.0.0', 1), notCloud, readStable)).toEqual(
      readStable('v1.0.0'),
    );
    expect(readPublicApiBaseline(stableAt('v2.3.1', 2), notCloud, readStable)).toEqual(
      readStable('v2.3.1'),
    );
    const notStable = (): ReleaseRead => {
      throw new Error('a stable release was read before a v1.x stable');
    };
    expect(readPublicApiBaseline(stableAt('v0.89.23', 0), () => cloud, notStable)).toBe(cloud);
    const notCloudEither = (): ReleaseRead => {
      throw new Error('the Cloud releases were read although the stable could not be');
    };
    expect(readPublicApiBaseline(unreadable, notCloudEither, notStable)).toEqual({
      kind: 'failed',
      message: expect.stringContaining('The newest public stable tag could not be read'),
    });
    const unfetched = (tag: string): ReleaseRead => ({
      kind: 'failed',
      message: `Could not fetch ${tag}, the newest stable OpenKnowledge release, from https://github.com/inkeep/openknowledge.git: fatal: unable to access`,
    });
    expect(readPublicApiBaseline(stableAt('v1.0.0', 1), notCloudEither, unfetched)).toEqual({
      kind: 'failed',
      message: expect.stringContaining(
        'Could not fetch v1.0.0, the newest stable OpenKnowledge release',
      ),
    });
  });

  test("a stable release is fetched from the public mirror, without its blobs, into a repository of its own that is removed after, and read at the mirror's path", () => {
    const calls: string[][] = [];
    const git =
      (fetches: boolean, shows: boolean): Git =>
      (args) => {
        calls.push([...args]);
        const command = args[3];
        if (command === 'init') return { ok: true, stdout: '', stderr: '' };
        if (command === 'ls-tree')
          return { ok: true, stdout: 'config.json\0breaking-old.md\0', stderr: '' };
        if (args.at(-1)?.endsWith('cloud-tool-contract.json'))
          return { ok: true, stdout: '{"tools":{}}', stderr: '' };
        if (command === 'fetch')
          return { ok: fetches, stdout: '', stderr: fetches ? '' : 'fatal: unreachable' };
        return shows
          ? { ok: true, stdout: '{"paths":{}}', stderr: '' }
          : { ok: false, stdout: '', stderr: 'fatal: path does not exist' };
      };
    expect(readStableRelease('v1.0.0', git(true, true))).toEqual({
      kind: 'found',
      tag: 'v1.0.0',
      document: '{"paths":{}}',
      baseline: 'stable',
      changesetFiles: new Set(['config.json', 'breaking-old.md']),
      toolSnapshot: '{"tools":{}}',
    });
    const repositories = new Set(calls.map(([gitDir]) => gitDir));
    expect(repositories.size).toBe(1);
    const [repository] = repositories;
    expect(repository).toMatch(/^--git-dir=/);
    expect(existsSync(repository.slice('--git-dir='.length))).toBe(false);
    expect(calls.map((call) => call.slice(1).join(' '))).toEqual([
      '-c maintenance.auto=false init --quiet',
      '-c maintenance.auto=false fetch --quiet --no-tags --depth=1 --filter=blob:none https://github.com/inkeep/openknowledge.git +refs/tags/v1.0.0:refs/tags/v1.0.0',
      '-c maintenance.auto=false show refs/tags/v1.0.0:packages/core/openapi/public-api.v1.json',
      '-c maintenance.auto=false ls-tree -z --name-only --full-tree refs/tags/v1.0.0:.changeset',
      '-c maintenance.auto=false show refs/tags/v1.0.0:packages/server/cloud-tool-contract.json',
    ]);
    expect(readStableRelease('v1.0.0', git(false, true))).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining(
        'Could not fetch v1.0.0, the newest stable OpenKnowledge release',
      ),
    });
    expect(readStableRelease('v1.0.0', git(true, false))).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining('packages/core/openapi/public-api.v1.json at v1.0.0'),
    });
  });

  test("reading a stable release leaves the checkout's history whole", () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-stable-read-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const mirror = join(dir, 'mirror.git');
    const checkout = join(dir, 'checkout.git');
    const gitIn = (gitDir: string, args: readonly string[], input?: string): string => {
      const result = fixtureGit(args, {
        env: {
          ...isolatedEnv,
          GIT_DIR: gitDir,
          GIT_AUTHOR_NAME: 'Fixture',
          GIT_AUTHOR_EMAIL: 'fixture@example.com',
          GIT_COMMITTER_NAME: 'Fixture',
          GIT_COMMITTER_EMAIL: 'fixture@example.com',
        },
        input,
      });
      expect(result.status, `git ${args.join(' ')}: ${result.stderr}`).toBe(0);
      return result.stdout.trim();
    };
    const document = '{"paths":{}}\n';
    gitIn(mirror, ['init', '-q', '--bare', mirror]);
    const mktree = (entry: string) => gitIn(mirror, ['mktree'], `${entry}\n`);
    const api = gitIn(mirror, ['hash-object', '-w', '--stdin'], document);
    const tools = gitIn(mirror, ['hash-object', '-w', '--stdin'], '{"tools":{}}');
    const server = mktree(`100644 blob ${tools}\tcloud-tool-contract.json`);
    const core = mktree(`040000 tree ${mktree(`100644 blob ${api}\tpublic-api.v1.json`)}\topenapi`);
    const packages = mktree(`040000 tree ${core}\tcore\n040000 tree ${server}\tserver`);
    const notes = mktree(`100644 blob ${api}\tconfig.json`);
    const tree = mktree(`040000 tree ${notes}\t.changeset\n040000 tree ${packages}\tpackages`);
    const earlier = gitIn(mirror, ['commit-tree', tree, '-m', 'earlier']);
    gitIn(mirror, [
      'update-ref',
      'refs/tags/v1.0.0',
      gitIn(mirror, ['commit-tree', tree, '-p', earlier, '-m', 'stable']),
    ]);
    gitIn(checkout, ['init', '-q', '--bare', checkout]);
    const empty = gitIn(checkout, ['mktree'], '');
    const first = gitIn(checkout, ['commit-tree', empty, '-m', 'first']);
    gitIn(checkout, [
      'update-ref',
      'refs/heads/main',
      gitIn(checkout, ['commit-tree', empty, '-p', first, '-m', 'second']),
    ]);
    const run: Git = (args) => {
      const result = fixtureGit(args, {
        env: {
          ...isolatedEnv,
          GIT_DIR: checkout,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `url.${mirror}.insteadOf`,
          GIT_CONFIG_VALUE_0: 'https://github.com/inkeep/openknowledge.git',
        },
      });
      return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    };
    expect(readStableRelease('v1.0.0', run)).toEqual({
      kind: 'found',
      tag: 'v1.0.0',
      document,
      baseline: 'stable',
      changesetFiles: new Set(['config.json']),
      toolSnapshot: '{"tools":{}}',
    });
    expect(gitIn(checkout, ['rev-parse', '--is-shallow-repository'])).toBe('false');
  });

  test('reading the newest public stable turns a failed listing into a refusal input, not an exception', () => {
    expect(readNewestStable(() => ({ major: 0, tag: 'v0.89.23' }))).toEqual({
      kind: 'read',
      major: 0,
      tag: 'v0.89.23',
    });
    expect(
      readNewestStable(() => {
        throw new Error(
          'The public mirror has no vX.Y.Z stable tag to read the released app major from.',
        );
      }),
    ).toEqual({
      kind: 'failed',
      message: 'The public mirror has no vX.Y.Z stable tag to read the released app major from.',
    });
  });
});

describe('the check where a change lands', () => {
  const route = '/v1/report-only-fixture';
  const breakLine = `  - GET ${route}: operation removed or moved`;
  const expectV1Break = (run: { status: number | null; stdout: string; stderr: string }) => {
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`\n${breakLine}\n`);
    expect(run.stderr).toContain('the newest public stable tag is v1.0.0');
    expect(run.stderr).toContain('ship a stable OpenKnowledge release built from that change');
    expect(run.stdout).not.toContain('::warning::');
    return run.stderr;
  };
  const releasedApi = () => {
    const current = JSON.parse(
      readFileSync(new URL('../../core/openapi/public-api.v1.json', import.meta.url), 'utf8'),
    ) as Json;
    current.paths[route] = { get: { responses: { '200': { description: 'OK' } } } };
    return `${JSON.stringify(current, null, 2)}\n`;
  };
  const check = (
    context: TestContext,
    repo: ScratchRepo,
    scenario: Record<string, string>,
    ...args: string[]
  ) =>
    runCloudChecker(
      ['--check', ...args],
      {
        ...isolatedEnv,
        GIT_DIR: repo.gitDir,
        GIT_WORK_TREE: OK_ROOT,
        OK_CLOUD_RELEASE_REMOTE: repo.gitDir,
        ...scenario,
      },
      context,
      CHECK_SCRIPT,
      repo.snapshotPreload,
    );
  const pullRequestInto = (base: string) => ({
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_BASE_REF: base,
    GITHUB_REF: 'refs/pull/9/merge',
  });
  const publicStable = (repo: ScratchRepo, tag: string | null, remote = repo.gitDir) => {
    if (tag !== null) repo.git(['update-ref', `refs/tags/${tag}`, repo.commits.fork]);
    return {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/inkeep/openknowledge.git',
    };
  };

  test('tag-only release baseline mode prints the tag and resolved commit', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      const run = await check(context, repo, {}, '--print-release-baseline');
      expect(run.status).toBe(0);
      expect(run.stderr).toBe('');
      expect(run.stdout).toBe(`tag=${RELEASE_TAG}\ncommit=${repo.commits.fork}\n`);
    });
  });

  test('served release baseline mode prints the tag and resolved commit', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      const run = await check(context, repo, {}, '--print-served-release-baseline');
      expect(run.status).toBe(0);
      expect(run.stderr).toBe('');
      expect(run.stdout).toBe(`tag=${RELEASE_TAG}\ncommit=${repo.commits.fork}\n`);
    });
  });

  test('served release baseline mode ignores an unrecognized matching-pattern tag', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      repo.git(['update-ref', 'refs/tags/v0.0.1-cloud.1-hotfix', repo.commits.fork]);
      const served = await check(context, repo, {}, '--print-served-release-baseline');
      expect(served.status).toBe(0);
      expect(served.stderr).toBe('');
      expect(served.stdout).toBe(`tag=${RELEASE_TAG}\ncommit=${repo.commits.fork}\n`);

      const latest = await check(context, repo, {}, '--print-release-baseline');
      expect(latest.status).toBe(1);
      expect(latest.stderr).toContain('release tags this check cannot read');
      expect(latest.stderr).toContain('refs/tags/v0.0.1-cloud.1-hotfix');
    });
  });

  test('tag-only release baseline mode refuses a remote with no Cloud tags', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      repo.git(['update-ref', '-d', `refs/tags/${RELEASE_TAG}`]);
      const run = await check(context, repo, {}, '--print-release-baseline');
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('no matching Cloud release tag was found');
    });
  });

  test('tag-only release baseline mode refuses a failed remote listing distinctly', async (context) => {
    const run = await runCloudChecker(
      ['--check', '--print-release-baseline'],
      {
        ...isolatedEnv,
        OK_CLOUD_RELEASE_REMOTE: '/tmp/cloud-release-remote-unreachable-cloudreleasetags',
      },
      context,
    );
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('Could not establish the OpenKnowledge Cloud release baseline');
    expect(run.stderr).toContain('Could not list the OpenKnowledge Cloud release tags');
  });

  test('a check that cannot list the Cloud releases names the offline release inputs, and naming a prepared tag lets it compare', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      const unreachable = {
        ...pullRequestInto('main'),
        OK_CLOUD_RELEASE_REMOTE: UNREACHABLE_REMOTE,
      };
      const refused = await check(context, repo, unreachable);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('Could not list the OpenKnowledge Cloud release tags');
      expect(refused.stderr).toContain('OK_CLOUD_RELEASE_BASELINE_TAG');
      expect(refused.stderr).toContain('OK_CLOUD_RELEASE_REMOTE');

      const compared = await check(context, repo, {
        ...unreachable,
        ...publicStable(repo, 'v0.9.0'),
        OK_CLOUD_RELEASE_BASELINE_TAG: RELEASE_TAG,
      });
      expect(compared.status, compared.stderr).toBe(0);
      expect(compared.stdout).toContain(breakLine);
      expect(compared.stdout).toContain(
        'Reported, not refused: the newest public stable tag is v0.9.0',
      );
      expect(compared.stdout).toContain(`Breaks against ${RELEASE_TAG} are checked`);
      expect(compared.stderr).not.toContain('Could not list the OpenKnowledge Cloud release tags');
    });
  });

  test.for(['--print-release-baseline', '--print-served-release-baseline'])(
    '%s, which ignores OK_CLOUD_RELEASE_BASELINE_TAG, does not recommend it when it cannot list the releases',
    async (mode, context) => {
      await withScratchRepo(releasedApi(), async (repo) => {
        const run = await check(
          context,
          repo,
          { OK_CLOUD_RELEASE_REMOTE: UNREACHABLE_REMOTE },
          mode,
        );
        expect(run.status).toBe(1);
        expect(run.stderr).toContain('Could not list the OpenKnowledge Cloud release tags');
        expect(run.stderr).not.toContain('OK_CLOUD_RELEASE_BASELINE_TAG');
      });
    },
  );

  test.for(['empty', 'missing'] as const)(
    'default --check on main with a readable baseline and %s waiver ledger',
    async (ledger, context) => {
      const api = readFileSync(
        new URL('../../core/openapi/public-api.v1.json', import.meta.url),
        'utf8',
      );
      const result = await withScratchRepo(
        api,
        (repo) => {
          expect(
            repo.git(['rev-parse', `${RELEASE_TAG}:packages/core/openapi/public-api.v1.json`]),
          ).toBe(repo.git(['hash-object', '--stdin'], api));
          return check(context, repo, {
            ...pullRequestInto('main'),
            OK_CLOUD_RELEASE_BASELINE_TAG: RELEASE_TAG,
            OK_CLOUD_RELEASE_REMOTE: UNREACHABLE_REMOTE,
          });
        },
        ledger,
      );
      if (ledger === 'empty') {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(`Breaks against ${RELEASE_TAG} are checked`);
      } else {
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/ENOENT: .*cloud-api-accepted-breaks\.json/);
      }
    },
  );

  const note = 'breaking-links.md';
  const minor = '---\n"@inkeep/openknowledge": minor\n---\n\nChange links.\n';
  const currentApi = readFileSync(
    new URL('../../core/openapi/public-api.v1.json', import.meta.url),
    'utf8',
  );
  const dispatch = {
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
  };
  const addRetiredTool = ({ tools }: CloudToolContract) => {
    tools.retired = { inputSchema: {}, outputSchema: null, annotations: {} };
  };
  function revision(
    repo: ScratchRepo,
    api: string,
    files: string[] | null,
    parents: string[],
    editTools: (contract: CloudToolContract) => void = () => {},
  ) {
    const root = join(repo.gitDir, '..');
    const git = (...args: string[]) => repo.git(['-C', root, `--work-tree=${root}`, ...args]);
    mkdirSync(join(root, 'packages/core/openapi'), { recursive: true });
    mkdirSync(join(root, 'packages/server'), { recursive: true });
    writeFileSync(join(root, 'packages/core/openapi/public-api.v1.json'), api);
    const tools = buildCloudToolContract();
    editTools(tools);
    writeFileSync(join(root, 'packages/server/cloud-tool-contract.json'), serializeContract(tools));
    if (files) {
      const notes = join(root, '.changeset');
      mkdirSync(notes, { recursive: true });
      writeFileSync(join(notes, 'config.json'), '{}');
      for (const file of files) writeFileSync(join(notes, file), minor);
    }
    git('add', '-A');
    return git(
      'commit-tree',
      git('write-tree'),
      ...parents.flatMap((parent) => ['-p', parent]),
      '-m',
      'snapshot',
    );
  }

  test.for([
    ['declared', false],
    ['declared', true],
    ['inherited', false],
    ['inherited', true],
    ['undeclared', false],
    ['undeclared', true],
  ] as const)(
    'PR %s with explicit base %s checks committed changes against its parent',
    async ([kind, explicit], context) => {
      await withScratchRepo(releasedApi(), async (repo) => {
        const files = ['breaking-earlier.md'];
        const scenario = { ...pullRequestInto('main'), ...publicStable(repo, 'v1.0.0') };
        const stable = revision(repo, releasedApi(), [], [], addRetiredTool);
        repo.git(['update-ref', 'refs/tags/v1.0.0', stable]);
        const inherited = kind === 'inherited';
        const base = revision(
          repo,
          inherited ? currentApi : releasedApi(),
          files,
          [repo.commits.main],
          inherited ? undefined : addRetiredTool,
        );
        if (kind === 'declared') files.push(note);
        const merge = revision(repo, currentApi, files, [base, repo.commits.cloud]);
        repo.checkout('pull-9-merge', merge);
        const run = await check(context, repo, scenario, ...(explicit ? [`--base=${base}`] : []));
        expect(run.status, run.stderr).toBe(kind === 'undeclared' ? 1 : 0);
        const output = kind === 'undeclared' ? run.stderr : run.stdout;
        expect(output).toContain(breakLine);
        if (inherited) expect(output).toContain(`already on ${base}`);
        expect(output).toContain('retired: tool removed or renamed');
      });
    },
  );

  const withExecInput =
    (properties: Json) =>
    ({ tools }: CloudToolContract) => {
      tools.exec = {
        ...tools.exec,
        inputSchema: {
          ...tools.exec.inputSchema,
          properties: { ...(tools.exec.inputSchema.properties as Json), ...properties },
        },
      };
    };
  const withExecWroteItem =
    (edit: (items: Json, properties: Json) => void) =>
    ({ tools }: CloudToolContract) => {
      const output = structuredClone(tools.exec.outputSchema) as Json;
      const wrote = (output.properties as Json).wrote as Json;
      const items = wrote.items as Json;
      edit(items, items.properties as Json);
      tools.exec = { ...tools.exec, outputSchema: output };
    };
  const withAccountSchemaVersionConst =
    (value: number | undefined) =>
    ({ tools }: CloudToolContract) => {
      const outputs = structuredClone(tools.account.operationOutputs) as Record<string, Json>;
      const schemaVersion = (outputs.get_my_theme.properties as Json).schemaVersion as Json;
      if (value === undefined) delete schemaVersion.const;
      else schemaVersion.const = value;
      tools.account = { ...tools.account, operationOutputs: outputs };
    };
  const withoutExec = ({ tools }: CloudToolContract) => {
    delete tools.exec;
  };
  test.for([
    {
      name: 'brings a removed tool back in a shape that breaks Stable, undeclared',
      finding: 'exec input.shell: removed',
      cli: true,
      editStable: withExecInput({ shell: { type: 'string' } }),
      editBase: withoutExec,
      outcome: 'refused',
    },
    {
      name: 'brings a removed tool back in a shape that breaks Stable, declared',
      finding: 'exec input.shell: removed',
      cli: true,
      editStable: withExecInput({ shell: { type: 'string' } }),
      editBase: withoutExec,
      outcome: 'declared',
    },
    {
      name: 'brings a removed input back with another type, undeclared',
      finding: 'exec input.summary: type no longer allows number',
      editStable: withExecInput({ summary: { type: 'number' } }),
      editBase: withExecInput({ summary: undefined }),
      outcome: 'refused',
    },
    {
      name: 'only relaxes a limit its base tightened, undeclared',
      finding: 'exec input.command: minLength tightened to 1 (was unbounded)',
      cli: true,
      editStable: withExecInput({ command: { type: 'string' } }),
      editBase: withExecInput({ command: { type: 'string', minLength: 5 } }),
      outcome: 'inherited',
    },
    {
      name: 'brings a removed required output field back with another type, undeclared',
      finding: 'exec output.wrote.items.path: type no longer allows number',
      editStable: withExecWroteItem((_items, properties) => {
        properties.path = { type: 'number' };
      }),
      editBase: withExecWroteItem((items, properties) => {
        delete properties.path;
        items.required = (items.required as string[]).filter((field) => field !== 'path');
      }),
      outcome: 'refused',
    },
    {
      name: 'brings a removed required output field back as optional, undeclared',
      finding: 'exec output.wrote.items.bytes: no longer always returned',
      editStable: withExecWroteItem((items) => {
        items.required = [...(items.required as string[]), 'bytes'];
      }),
      editBase: withExecWroteItem((_items, properties) => {
        delete properties.bytes;
      }),
      outcome: 'inherited',
    },
    {
      name: 'brings an additionalProperties schema back after base set it to false with another type, undeclared',
      finding: 'exec input.base.additionalProperties: type no longer allows number',
      editStable: withExecInput({
        base: {
          additionalProperties: { type: 'number' },
          propertyNames: { type: 'string' },
          type: 'object',
        },
      }),
      editBase: withExecInput({
        base: {
          additionalProperties: false,
          propertyNames: { type: 'string' },
          type: 'object',
        },
      }),
      outcome: 'refused',
    },
    {
      name: 'brings a removed tool back with a less safe readOnlyHint, undeclared',
      finding: 'exec: readOnlyHint changed to false',
      editStable: ({ tools }: CloudToolContract) => {
        tools.exec = {
          ...tools.exec,
          annotations: { ...tools.exec.annotations, readOnlyHint: true },
        };
      },
      editBase: withoutExec,
      outcome: 'refused',
    },
    {
      name: 'brings a dropped output constant back with another value, undeclared',
      finding: 'account get_my_theme output.schemaVersion: constant changed from 2 to 1',
      cli: true,
      editStable: withAccountSchemaVersionConst(2),
      editBase: withAccountSchemaVersionConst(undefined),
      outcome: 'refused',
    },
  ] as const)('a PR that $name is $outcome', async (row, context) => {
    const { editStable, editBase, finding, outcome } = row;
    const verify = (status: number, output: string, base: string) => {
      expect(status, output).toBe(outcome === 'refused' ? 1 : 0);
      expect(output).toContain('break v1.0.0');
      expect(output).toContain(`  - ${finding}\n`);
      if (outcome === 'refused') {
        expect(output).toContain('Refused: ');
        expect(output).toContain('Keep the old shape working');
        expect(output).toContain("'@inkeep/openknowledge': minor");
        expect(output).toContain('pnpm --dir packages/server run cloud-contract:write');
        expect(output).toContain('pnpm --dir packages/server run cloud-contract:check');
      } else if (outcome === 'inherited') expect(output).toContain(`already on ${base}`);
      else expect(output).toContain('Declared by this change:');
    };
    if ('cli' in row) {
      await withScratchRepo(currentApi, async (repo) => {
        const scenario = { ...pullRequestInto('main'), ...publicStable(repo, 'v1.0.0') };
        const stable = revision(repo, currentApi, [], [], editStable);
        repo.git(['update-ref', 'refs/tags/v1.0.0', stable]);
        const files = ['breaking-earlier.md'];
        const base = revision(repo, currentApi, files, [repo.commits.main], editBase);
        if (outcome === 'declared') files.push(note);
        const merge = revision(repo, currentApi, files, [base, repo.commits.cloud]);
        repo.checkout('pull-9-merge', merge);
        const run = await check(context, repo, scenario);
        verify(run.status, outcome === 'refused' ? run.stderr : run.stdout, base);
      });
      return;
    }
    const snapshot = (edit: (contract: CloudToolContract) => void) => {
      const contract: CloudToolContract = JSON.parse(currentSnapshot());
      edit(contract);
      return serializeContract(contract);
    };
    const output: string[] = [];
    const refused = checkStableTools(
      { tag: 'v1.0.0', toolSnapshot: snapshot(editStable) },
      { ref: 'base', snapshot: snapshot(editBase) },
      JSON.parse(currentSnapshot()),
      releasedMajor(1),
      {
        stdout: (text) => output.push(text),
        stderr: (text) => {
          throw new Error(text);
        },
        githubActions: true,
      },
    );
    verify(refused === undefined ? 0 : 1, refused ?? output.join(''), 'base');
  });

  test.for(['pending', 'shipped', 'unreadable', 'current', 'self'] as const)(
    'main compares with the Stable changesets (%s)',
    async (kind, context) => {
      await withScratchRepo(currentApi, async (repo) => {
        const scenario = { ...dispatch, ...publicStable(repo, 'v1.0.0') };
        const breaks = kind !== 'current';
        const files = kind === 'unreadable' ? null : kind === 'shipped' ? [note] : [];
        const stable = revision(
          repo,
          breaks ? releasedApi() : currentApi,
          files,
          [],
          breaks ? addRetiredTool : undefined,
        );
        repo.git(['update-ref', 'refs/tags/v1.0.0', stable]);
        const head = revision(repo, currentApi, [note], [repo.commits.main]);
        repo.checkout('main', head);
        const run = await check(
          context,
          repo,
          scenario,
          ...(kind === 'self' ? [`--base=${head}`] : []),
        );
        expect(run.status, run.stderr).toBe(kind === 'shipped' || kind === 'unreadable' ? 1 : 0);
        if (kind === 'unreadable')
          expect(run.stderr).toContain('Could not list .changeset at v1.0.0');
        else if (kind === 'current') {
          expect(run.stdout).toContain('The Cloud API is compatible');
          expect(run.stdout).not.toContain('::warning::');
        } else if (kind === 'self') expect(run.stdout).toContain(`already on ${head}`);
        else {
          const output = kind === 'shipped' ? run.stderr : run.stdout;
          expect(output).toContain(breakLine);
          expect(output).toContain('retired: tool removed or renamed');
          if (kind === 'pending') {
            expect(output).toContain(`the next Stable after v1.0.0: ${note}`);
            expect(output).not.toContain('this change adds');
            expect(output).not.toContain('This change declares the break');
          }
        }
      });
    },
  );

  test('the CLI applies the v1 policy to a tool removed since base with a current snapshot', async (context) => {
    const api = readFileSync(
      new URL('../../core/openapi/public-api.v1.json', import.meta.url),
      'utf8',
    );
    await withScratchRepo(api, async (repo) => {
      const before = buildCloudToolContract();
      before.tools.retired = { inputSchema: {}, outputSchema: null, annotations: {} };
      const blob = repo.git(['hash-object', '-w', '--stdin'], serializeContract(before));
      const tree = (entries: string) => repo.git(['mktree'], `${entries}\n`);
      const server = tree(`100644 blob ${blob}\tcloud-tool-contract.json`);
      const core = repo.git(['rev-parse', `${repo.commits.main}:packages/core`]);
      const packages = tree(`040000 tree ${core}\tcore\n040000 tree ${server}\tserver`);
      const base = repo.git([
        'commit-tree',
        tree(`040000 tree ${packages}\tpackages`),
        '-m',
        'old tools',
      ]);
      const run = await check(
        context,
        repo,
        {
          ...pullRequestInto('main'),
          ...publicStable(repo, 'v1.0.0'),
        },
        `--base=${base}`,
      );
      expect(run.status, run.stderr).toBe(1);
      expect(run.stderr).toContain('retired: tool removed or renamed');
    });
  });

  test('with --base on a commit that already carries the break, a pull request into main passes under a 1.x stable and lists the break as already there', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      const current = readFileSync(
        new URL('../../core/openapi/public-api.v1.json', import.meta.url),
        'utf8',
      );
      const mktree = (entries: string) => repo.git(['mktree'], `${entries}\n`);
      const api = repo.git(['hash-object', '-w', '--stdin'], current);
      const server = repo.git(['rev-parse', `${repo.commits.main}:packages/server`]);
      const core = mktree(
        `040000 tree ${mktree(`100644 blob ${api}\tpublic-api.v1.json`)}\topenapi`,
      );
      const root = mktree(
        `040000 tree ${mktree(`040000 tree ${core}\tcore\n040000 tree ${server}\tserver`)}\tpackages`,
      );
      const broken = repo.git(['commit-tree', root, '-p', repo.commits.main, '-m', 'break']);
      const scenario = {
        ...pullRequestInto('main'),
        ...publicStable(repo, 'v1.0.0'),
        OK_CLOUD_RELEASE_BASELINE_TAG: RELEASE_TAG,
      };
      const inherited = await check(context, repo, scenario, `--base=${broken}`);
      expect(inherited.status, inherited.stderr).toBe(0);
      expect(inherited.stdout).toContain(`already on ${broken} break v1.0.0`);
      expect(inherited.stdout).toContain(`${breakLine}\n`);
      const own = await check(context, repo, scenario, `--base=${repo.commits.main}`);
      expect(expectV1Break(own)).toContain(
        `since ${repo.commits.main} break v1.0.0, the newest stable OpenKnowledge release`,
      );
    });
  });

  test('a pull request run without --base takes its base from the merge commit, so a break its first parent carries does not fail it', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      const current = readFileSync(
        new URL('../../core/openapi/public-api.v1.json', import.meta.url),
        'utf8',
      );
      const mktree = (entries: string) => repo.git(['mktree'], `${entries}\n`);
      const api = repo.git(['hash-object', '-w', '--stdin'], current);
      const server = repo.git(['rev-parse', `${repo.commits.main}:packages/server`]);
      const core = mktree(
        `040000 tree ${mktree(`100644 blob ${api}\tpublic-api.v1.json`)}\topenapi`,
      );
      const root = mktree(
        `040000 tree ${mktree(`040000 tree ${core}\tcore\n040000 tree ${server}\tserver`)}\tpackages`,
      );
      const broken = repo.git(['commit-tree', root, '-p', repo.commits.main, '-m', 'break']);
      const merge = repo.git([
        'commit-tree',
        root,
        '-p',
        broken,
        '-p',
        repo.commits.cloud,
        '-m',
        'merge',
      ]);
      const scenario = {
        ...pullRequestInto('main'),
        ...publicStable(repo, 'v1.0.0'),
        OK_CLOUD_RELEASE_BASELINE_TAG: RELEASE_TAG,
      };
      repo.checkout('pull-9-merge', merge);
      const run = await check(context, repo, scenario);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain(`already on ${broken} break v1.0.0`);
      repo.checkout('pull-9-merge', repo.commits.cloudIntoMain);
      const own = await check(context, repo, scenario);
      expect(expectV1Break(own)).toContain(`since ${repo.commits.main} break v1.0.0`);
    });
  });

  test('an empty --base compares the whole tree, never the index', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      const run = await check(
        context,
        repo,
        {
          GITHUB_ACTIONS: 'true',
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          GITHUB_REF: 'refs/heads/main',
          ...publicStable(repo, 'v1.0.0'),
          OK_CLOUD_RELEASE_BASELINE_TAG: RELEASE_TAG,
        },
        '--base=',
      );
      expectV1Break(run);
      expect(run.stdout).not.toContain('already on');
    });
  });

  test('once a v1.x stable exists, /v1 is compared with that release, without consulting the Cloud releases', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      const run = await check(
        context,
        repo,
        {
          ...pullRequestInto('main'),
          ...publicStable(repo, 'v1.0.0'),
          OK_CLOUD_RELEASE_BASELINE_TAG: RELEASE_TAG,
          OK_CLOUD_RELEASE_REMOTE: UNREACHABLE_REMOTE,
        },
        `--base=${repo.commits.cloud}`,
      );
      expectV1Break(run);
      expect(run.stdout).toContain(
        'Breaks against v1.0.0 are checked because this pull request merges into main.\n',
      );
      expect(run.stderr).not.toContain('Could not list the OpenKnowledge Cloud release tags');
    });
  });

  test('the newest v1.x stable replaces the newest Cloud release as the /v1 baseline, so a break only the Cloud release sees does not count', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      const current = readFileSync(
        new URL('../../core/openapi/public-api.v1.json', import.meta.url),
        'utf8',
      );
      const mktree = (entries: string) => repo.git(['mktree'], `${entries}\n`);
      const api = repo.git(['hash-object', '-w', '--stdin'], current);
      const server = repo.git(['rev-parse', `${repo.commits.main}:packages/server`]);
      const core = mktree(
        `040000 tree ${mktree(`100644 blob ${api}\tpublic-api.v1.json`)}\topenapi`,
      );
      const notes = repo.git(['rev-parse', `${repo.commits.main}:.changeset`]);
      const root = mktree(
        `040000 tree ${notes}\t.changeset\n` +
          `040000 tree ${mktree(`040000 tree ${core}\tcore\n040000 tree ${server}\tserver`)}\tpackages`,
      );
      const stableCommit = repo.git(['commit-tree', root, '-m', 'stable']);
      repo.checkout('pull-9-merge', repo.commits.cloudIntoMain);
      const scenario = { ...pullRequestInto('main'), OK_CLOUD_RELEASE_BASELINE_TAG: RELEASE_TAG };
      const beforeV1 = await check(context, repo, { ...scenario, ...publicStable(repo, 'v0.9.0') });
      expect(beforeV1.stdout).toContain(`Breaks against ${RELEASE_TAG} are checked`);
      expect(beforeV1.stdout).toContain(`${breakLine}\n`);
      const stable = publicStable(repo, 'v1.2.0');
      repo.git(['update-ref', 'refs/tags/v1.2.0', stableCommit]);
      const fromV1 = await check(context, repo, { ...scenario, ...stable });
      expect(fromV1.status, fromV1.stderr).toBe(0);
      expect(fromV1.stdout).toContain(
        'The Cloud API is compatible with v1.2.0, the newest stable OpenKnowledge release.',
      );
    });
  });

  test('only a pull request into main checks the release and applies the stable policy', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      repo.checkout('pull-9-merge', repo.commits.cloudIntoMain);
      const cloud = await check(context, repo, {
        ...pullRequestInto('feature/preview'),
        OK_CLOUD_RELEASE_REMOTE: UNREACHABLE_REMOTE,
      });
      expect(cloud.stdout).toContain(
        'Breaks against the /v1 baseline release are not checked because this pull request merges into feature/preview, not main.\n',
      );
      expect(cloud.stdout + cloud.stderr).not.toContain(breakLine);
      expect(cloud.stderr).not.toContain('Could not list the OpenKnowledge Cloud release tags');
      expect(cloud.status).toBe(0);

      const beta = await check(context, repo, {
        ...pullRequestInto('main'),
        ...publicStable(repo, 'v0.89.23'),
      });
      expect(beta.stdout).toContain(
        `Breaks against ${RELEASE_TAG} are checked because this pull request merges into main.\n`,
      );
      expect(beta.stdout).toContain(`\n${breakLine}\n`);
      expect(beta.stdout).toContain('the newest public stable tag is v0.89.23');
      expect(beta.stdout).toContain('::warning::');
      expect(beta.stderr).not.toContain(breakLine);
      expect(beta.status).toBe(0);

      const stable = await check(context, repo, {
        ...pullRequestInto('main'),
        ...publicStable(repo, 'v1.0.0'),
      });
      expectV1Break(stable);
    });
  });

  test('a pull request into main fails when the newest public stable cannot be read, since its /v1 baseline is then unknown', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      const unlisted = await check(context, repo, {
        ...pullRequestInto('main'),
        ...publicStable(repo, null, join(repo.gitDir, '..', '..', 'absent-public-mirror')),
      });
      expect(unlisted.stderr).toContain('The newest public stable tag could not be read');
      expect(unlisted.stderr).toContain('Could not list public stable release tags');
      expect(unlisted.stdout).not.toContain('::warning::');
      expect(unlisted.status).toBe(1);

      const untagged = await check(context, repo, {
        ...pullRequestInto('main'),
        ...publicStable(repo, null),
      });
      expect(untagged.stderr).toContain('The newest public stable tag could not be read');
      expect(untagged.stderr).toContain('no vX.Y.Z stable tag');
      expect(untagged.status).toBe(1);
    });
  });

  test('a local checkout from either branch applies the same v1 policy as a pull request into main', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      for (const [branch, at] of [
        ['fix/cloud-thing', repo.commits.onCloud],
        ['fix/main-thing', repo.commits.onMain],
      ] as const) {
        repo.checkout(branch, at);
        const run = await check(context, repo, publicStable(repo, 'v1.0.0'));
        expectV1Break(run);
      }
    });
  });

  test('a local merge applies the v1 policy when OK_CLOUD_LANDING_BRANCH names main', async (context) => {
    await withScratchRepo(releasedApi(), async (repo) => {
      repo.checkout('cloud-into-main', repo.commits.cloudIntoMain);
      const run = await check(context, repo, {
        OK_CLOUD_LANDING_BRANCH: 'main',
        ...publicStable(repo, 'v1.0.0'),
      });
      expect(run.stdout).toContain(
        'Breaks against v1.0.0 are checked because OK_CLOUD_LANDING_BRANCH names main.\n',
      );
      expectV1Break(run);
    });
  });

  test('a pull request into main fails when the latest release cannot be read', async (context) => {
    await withScratchRepo('not json\n', async (repo) => {
      const run = await check(context, repo, pullRequestInto('main'));
      expect(run.stderr).toContain(`at ${RELEASE_TAG} is not valid JSON`);
      expect(run.status).toBe(1);
    });
  });
});

describe('the fragment format the Worker serves', () => {
  const HEAD = '9'.repeat(40);
  const RAISED = 'c'.repeat(40);
  const EARLIER = 'a'.repeat(40);
  const CREATED = 'f'.repeat(40);
  const raisedAt = Date.UTC(2026, 10, 20, 19, 34, 5);
  const hours = (n: number) => new Date(raisedAt + n * 60 * 60 * 1000).toISOString();
  const history = { [RAISED]: 2, [EARLIER]: 1, [CREATED]: 1 };
  interface Feed {
    readonly releases: readonly (readonly [string, string])[];
    readonly onFeed: readonly string[];
    readonly containing?: readonly string[];
    readonly built?: number;
    readonly commits?: Readonly<Record<string, number>>;
    readonly branches?: Readonly<Record<string, string>>;
  }
  const served = ({
    releases,
    onFeed,
    containing = [],
    built = 2,
    commits = history,
    branches = { main: 'ahead' },
  }: Feed) =>
    resolveServedFragmentFormat({
      readReleases: () =>
        releasesOnUpdateFeed(
          releases.map(([version, at]) => `v${version}\t${at}`).join('\n'),
          onFeed.map((version) => `v${version}`).join('\n'),
        ),
      readProtocolVersion: () => declaring(built),
      reads: {
        head: () => HEAD,
        protocolHistory: (from) => {
          if (from !== HEAD) throw new Error(`no history from ${from}`);
          return Object.keys(commits).join('\n');
        },
        protocolVersionAt: (ref) => {
          const format = commits[ref];
          if (format === undefined) throw new Error(`no protocol-version.ts at ${ref}`);
          return declaring(format);
        },
        compare: (base, head) => {
          if (!head.startsWith('v')) {
            const landed = branches[head];
            if (landed === undefined)
              throw new ContractReadError(`Could not compare ${base} with ${head}: Not Found`);
            return `${landed}\t${hours(0)}\n`;
          }
          const status = containing.includes(`${base.slice(0, 1)}:${head.slice(1)}`)
            ? 'ahead'
            : 'behind';
          return `${status}\t${hours(0)}\n`;
        },
      },
    });
  const beforeRaise = ['0.89.14-cloud.17821', hours(-13)] as const;
  const withRaise = ['0.89.14-cloud.18155', hours(2)] as const;

  test('is the previous format while no release on the update feed contains the raise', () => {
    expect(served({ releases: [beforeRaise], onFeed: ['0.89.14-cloud.17821'] })).toBe(1);
  });

  test('rises to a format raised on main once a release containing the raise is on the update feed, though feature/preview never had it', () => {
    expect(
      served({
        releases: [beforeRaise, withRaise],
        onFeed: ['0.89.14-cloud.17821', '0.89.14-cloud.18155'],
        containing: ['c:0.89.14-cloud.18155'],
        branches: { main: 'ahead', 'feature/preview': 'diverged' },
      }),
    ).toBe(2);
  });

  test('rises to the new format once a release containing the raise is on the update feed', () => {
    expect(
      served({
        releases: [beforeRaise, withRaise],
        onFeed: ['0.89.14-cloud.17821', '0.89.14-cloud.18155'],
        containing: ['c:0.89.14-cloud.18155'],
      }),
    ).toBe(2);
  });

  test('stays at the previous format while the release containing the raise is only in the private repository', () => {
    expect(
      served({
        releases: [beforeRaise, withRaise],
        onFeed: ['0.89.14-cloud.17821'],
        containing: ['c:0.89.14-cloud.18155'],
      }),
    ).toBe(1);
  });

  test('checks the commit that raised the format, not a later edit that kept it', () => {
    const LATER = 'b'.repeat(40);
    expect(
      served({
        releases: [beforeRaise, withRaise],
        onFeed: ['0.89.14-cloud.17821', '0.89.14-cloud.18155'],
        containing: ['c:0.89.14-cloud.18155'],
        commits: { [LATER]: 2, ...history },
      }),
    ).toBe(2);
  });

  test('keeps the new format when a later release on the feed lacks the raise', () => {
    expect(
      served({
        releases: [beforeRaise, withRaise, ['0.89.14-cloud.18190', hours(4)]],
        onFeed: ['0.89.14-cloud.17821', '0.89.14-cloud.18155', '0.89.14-cloud.18190'],
        containing: ['c:0.89.14-cloud.18155'],
      }),
    ).toBe(2);
  });

  test('an older build serves its own format, even once a release with a newer one is on the feed', () => {
    expect(
      served({
        releases: [beforeRaise, withRaise],
        onFeed: ['0.89.14-cloud.17821', '0.89.14-cloud.18155'],
        containing: ['c:0.89.14-cloud.18155'],
        built: 1,
        commits: { [EARLIER]: 1, [CREATED]: 1 },
      }),
    ).toBe(1);
  });

  test('serves the first declared format when the history reaches a commit from before the format existed', () => {
    const notes: string[] = [];
    expect(
      resolveServedFragmentFormat({
        readReleases: () => `v0.89.14-cloud.18155\t${hours(2)}`,
        readProtocolVersion: () => declaring(2),
        note: (line) => notes.push(line),
        reads: {
          head: () => HEAD,
          compare: () => `ahead\t${hours(0)}\n`,
          protocolHistory: () => `${RAISED}\n${EARLIER}`,
          protocolVersionAt: (ref) =>
            ref === RAISED ? declaring(2) : 'export const PROTOCOL_VERSION = 2 as const;\n',
        },
      }),
    ).toBe(2);
    expect(notes).toContain(
      'Fragment format 2 is the first packages/core/src/protocol-version.ts declared, so the Worker serves it.',
    );
  });

  test('fails rather than guess when a commit declares no format it can read', () => {
    expect(() =>
      resolveServedFragmentFormat({
        readReleases: () => `v0.89.14-cloud.18155\t${hours(2)}`,
        readProtocolVersion: () => declaring(2),
        reads: {
          head: () => HEAD,
          compare: () => `ahead\t${hours(0)}\n`,
          protocolHistory: () => RAISED,
          protocolVersionAt: () => 'export const FRAGMENT_FORMAT_VERSION: number = 2;\n',
        },
      }),
    ).toThrow(
      `packages/core/src/protocol-version.ts at ${RAISED} does not declare FRAGMENT_FORMAT_VERSION`,
    );
  });

  test.for([
    ['an unknown status', `unknown\t${hours(0)}\n`],
    ['no status', ''],
    ['a status without the commit date', 'ahead\n'],
  ] as const)('fails rather than guess when a release comparison answers %s', ([, reply]) => {
    expect(() =>
      resolveServedFragmentFormat({
        readReleases: () => `v0.89.14-cloud.18155\t${hours(2)}`,
        readProtocolVersion: () => declaring(2),
        reads: {
          head: () => HEAD,
          compare: (_base, head) => (head === 'main' ? `ahead\t${hours(0)}\n` : reply),
          protocolHistory: () => `${RAISED}\n${EARLIER}`,
          protocolVersionAt: (ref) => declaring(ref === RAISED ? 2 : 1),
        },
      }),
    ).toThrow(
      new ContractReadError(
        `Comparing ${RAISED} with v0.89.14-cloud.18155 answered ${JSON.stringify(reply.trim())}, not ahead, identical, behind or diverged followed by the commit's date, so whether it contains the change is unknown.`,
      ),
    );
  });

  test('fails when the releases cannot be listed', () => {
    expect(() =>
      resolveServedFragmentFormat({
        readReleases: () => {
          throw new ContractReadError(
            'Could not list the Cloud app releases on inkeep/openknowledge',
          );
        },
        readProtocolVersion: () => declaring(2),
      }),
    ).toThrow('Could not list the Cloud app releases on inkeep/openknowledge');
  });

  test('reads the format this checkout writes from its own protocol-version.ts', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../core/src/protocol-version.ts', import.meta.url)),
      'utf8',
    );
    expect(fragmentFormatIn(source, 'in this checkout')).toBe(FRAGMENT_FORMAT_VERSION);
  });
});

const HELD_FETCH_DEADLINE_MS = 5_000;
const HELD_UPLOAD_PACK_BOUND_MS = HELD_FETCH_DEADLINE_MS * 6;
const HELD_RELEASE_TAG = 'v0.1.0-cloud.1';
const HELD_RELEASE_SNAPSHOT = '{"openapi":"3.1.0"}\n';

const HELD_UPLOAD_PACK = `import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const [marker, bound, repo] = process.argv.slice(2);
const hold = !existsSync(marker);
process.stdout.on('error', () => process.exit(0));
const pack = spawn('git', ['upload-pack', repo], { stdio: ['pipe', 'pipe', 'inherit'] });
process.stdin.pipe(pack.stdin);
let held = false;
let tail = '';
pack.stdout.on('data', (chunk) => {
  if (held) return;
  process.stdout.write(chunk);
  if (!hold) return;
  tail = (tail + chunk.toString('latin1')).slice(-64);
  if (!tail.includes('packfile\\n')) return;
  held = true;
  pack.stdout.pause();
  writeFileSync(marker, '');
  setTimeout(() => process.exit(0), Number(bound));
});
`;

function heldReleaseFetch({ wrapped }: { wrapped: boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-held-fetch-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  });
  const git = (cwd: string, ...args: string[]) => {
    const result = fixtureGit(args, { cwd, env });
    expect(result.status, `git ${args.join(' ')}: ${result.stderr}`).toBe(0);
    return result.stdout.trim();
  };
  const remote = join(root, 'remote');
  const clone = join(root, 'clone');
  mkdirSync(remote);
  git(remote, 'init', '-q', '-b', 'main');
  git(remote, 'config', 'maintenance.auto', 'false');
  writeFileSync(join(remote, 'a.txt'), 'one\n');
  git(remote, 'add', '-A');
  git(remote, 'commit', '-q', '-m', 'one');
  git(root, 'clone', '-q', '--bare', '--depth=1', `file://${remote}`, clone);
  mkdirSync(join(remote, 'packages/core/openapi'), { recursive: true });
  writeFileSync(join(remote, 'packages/core/openapi/public-api.v1.json'), HELD_RELEASE_SNAPSHOT);
  writeFileSync(join(remote, 'b.bin'), randomBytes(1024 * 1024));
  git(remote, 'add', '-A');
  git(remote, 'commit', '-q', '-m', 'two');
  git(remote, 'tag', HELD_RELEASE_TAG);
  const marker = join(root, 'held');
  const holder = join(root, 'held-upload-pack.mjs');
  writeFileSync(holder, HELD_UPLOAD_PACK);
  git(
    clone,
    'config',
    'remote.origin.uploadpack',
    `'${process.execPath}' '${holder}' '${marker}' ${HELD_UPLOAD_PACK_BOUND_MS}`,
  );
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  }
  vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_DIR', clone);
  vi.stubEnv('GIT_WORK_TREE', fileURLToPath(new URL('../../..', import.meta.url)));
  if (wrapped) {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const real = spawnSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).stdout.trim();
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nif [ "$1" = fetch ]; then\n  '${real}' "$@" && exit 0\nfi\nexec '${real}' "$@"\n`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${env.PATH ?? ''}`);
  }
  return { marker };
}

for (const wrapped of [false, true]) {
  test.skipIf(process.platform === 'win32')(
    `a release fetch stopped at its deadline leaves no lock that fails its retry${wrapped ? ', when git runs behind a wrapper that keeps it as a child' : ''}`,
    () => {
      const { marker } = heldReleaseFetch({ wrapped });

      const read = readLatestCloudRelease('origin', checkerGit(HELD_FETCH_DEADLINE_MS));

      expect(existsSync(marker), 'the first fetch never reached its held packfile').toBe(true);
      expect(read).toEqual({
        kind: 'found',
        tag: HELD_RELEASE_TAG,
        document: HELD_RELEASE_SNAPSHOT,
      });
    },
  );
}
