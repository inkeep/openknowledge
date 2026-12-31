import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from '@inkeep/openknowledge-server/brain-forwarding';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type BrainCommandOptions, createBrainCommand } from './index.ts';

function readOnlyOf(argv: readonly string[]) {
  const dispatch = vi.fn<BrainCommandOptions['dispatch']>(async () => ({
    content: [],
    structuredContent: {},
  }));
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch,
    local: async () => undefined,
    io: { out: () => {}, err: () => {} },
  });
  return cli.run([...argv]).then(() => dispatch.mock.calls.map(([call]) => call.readOnly));
}

test.each([
  { argv: ['brains'], readOnly: true },
  { argv: ['brains', 'list'], readOnly: true },
  { argv: ['workspaces', 'list'], readOnly: true },
  { argv: ['brains', 'update', '--brain', 'acme/docs', '--op.name', 'Docs'], readOnly: false },
  { argv: ['members', 'list', '--brain', 'acme/docs'], readOnly: true },
  {
    argv: [
      'members',
      'remove',
      '--brain',
      'acme/docs',
      '--op.userId',
      'u_2',
      '--op.ifMatch',
      '"current-role"',
    ],
    readOnly: false,
  },
  { argv: ['invitations', 'list', '--op.workspaceId', 'acme'], readOnly: true },
  {
    argv: ['invitations', 'delete', '--op.workspaceId', 'acme', '--op.invitationId', 'inv_1'],
    readOnly: false,
  },
])('$argv sends readOnly $readOnly, from the operation it selects', async ({ argv, readOnly }) => {
  expect(await readOnlyOf(argv)).toEqual([readOnly]);
});

test.each([
  { env: { CLAUDECODE: '1' }, client: 'claude-code' },
  { env: { CODEX_THREAD_ID: 't1' }, client: 'codex' },
  { env: { OK_AGENT_NAME: 'my-agent' }, client: 'my-agent' },
  { env: {}, client: undefined },
])(
  'a tool call names the agent running the CLI ($client) as its client, and a person typing it names none',
  async ({ env, client }) => {
    const dispatch = vi.fn<BrainCommandOptions['dispatch']>(async () => ({
      content: [],
      structuredContent: {},
    }));
    const cli = createBrainCommand({
      name: 'test-ok',
      version: '1.2.3',
      cwd: '/invoked',
      env,
      dispatch,
      local: async () => undefined,
      io: { out: () => {}, err: () => {} },
    });
    await cli.run(['exec', '--brain', 'acme/docs', 'ls']);
    expect(dispatch.mock.calls.map(([call]) => call.client)).toEqual([
      client === undefined ? { version: '1.2.3' } : { name: client, version: '1.2.3' },
    ]);
  },
);

test.each([
  { argv: ['workspaces'], says: /^Choose an operation for `test-ok workspaces`: .*\blist\b/ },
  {
    argv: ['workspaces', '--op.name', 'Acme'],
    says: /^Choose an operation for `test-ok workspaces`: .*\blist\b/,
  },
  {
    argv: ['skills', 'instaled'],
    says: /^Unknown operation 'instaled'\. Choose an operation for `test-ok skills`: .*\binstalled\b/,
  },
])('$argv is refused with the operations there are', async ({ argv, says }) => {
  const dispatch = vi.fn();
  const err = vi.fn();
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch,
    io: { out: () => {}, err },
  });
  expect(await cli.run(argv)).toBe(64);
  expect(err.mock.calls.join('')).toMatch(says);
  expect(dispatch).not.toHaveBeenCalled();
});

const CONSENT_REFUSAL = {
  content: [],
  isError: true,
  structuredContent: {
    error: {
      code: 'upload-consent-required',
      message: 'Ask the user first.',
      retryable: false,
      data: {
        folder: '/notes',
        files: 4,
        bytes: 12,
        approvalId: 'question-1',
        uploadTo:
          'a new Cloud brain in the workspace Acme, which everyone in that workspace can open and edit',
      },
    },
  },
};

const PARTIAL_COUNT_REFUSAL = {
  content: [],
  isError: true,
  structuredContent: {
    error: {
      code: 'upload-consent-required',
      message: 'Ask the user first.',
      retryable: false,
      data: { folder: '/notes', files: 1, bytes: 12, countComplete: false },
    },
  },
};

function consentCli(
  confirm?: (question: string) => Promise<boolean | undefined>,
  refusal: CallToolResult = CONSENT_REFUSAL,
  err: (text: string) => void = () => {},
) {
  const dispatch = vi.fn(async (call: { arguments: Record<string, unknown> }) =>
    (call.arguments.op as { uploadConsent?: boolean }).uploadConsent === true
      ? { content: [], structuredContent: { result: 'synced', folder: '/notes' } }
      : refusal,
  );
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch,
    local: async () => undefined,
    io: { out: () => {}, err },
    ...(confirm === undefined ? {} : { confirm }),
  });
  return {
    run: (argv: readonly string[]) => cli.run([...argv]),
    lastOp: () => dispatch.mock.calls.at(-1)?.[0].arguments.op,
    sent: () =>
      dispatch.mock.calls.map(
        ([call]) => (call.arguments.op as { uploadConsent?: boolean }).uploadConsent,
      ),
  };
}

test('in a terminal, a folder upload refused for consent asks the person and resends with their yes', async () => {
  const asked: string[] = [];
  const cli = consentCli(async (question) => {
    asked.push(question);
    return true;
  });
  await cli.run(['brains', 'create_from_folder', '--op.folder', '/notes']);
  expect(asked).toEqual([
    'The folder /notes has 4 files. Files that ignore rules or size limits skip stay on this computer. Upload the others to a new Cloud brain in the workspace Acme, which everyone in that workspace can open and edit? [y/N] ',
  ]);
  expect(cli.sent()).toEqual([undefined, true]);
  expect(cli.lastOp()).toMatchObject({ approvalId: 'question-1' });
});

test('the terminal question for the folder of a local brain says what the refusal says about that brain', async () => {
  const asked: string[] = [];
  const cli = consentCli(
    async (question) => {
      asked.push(question);
      return false;
    },
    {
      ...CONSENT_REFUSAL,
      structuredContent: {
        error: {
          ...CONSENT_REFUSAL.structuredContent.error,
          data: {
            ...CONSENT_REFUSAL.structuredContent.error.data,
            localBrain: 'The folder is already the local brain “Field\u001b[2J notes”.',
          },
        },
      },
    },
  );
  await cli.run(['brains', 'bind_folder', '--brain', 'acme/notes', '--op.folder', '/notes']);
  expect(asked).toEqual([
    'The folder /notes has 4 files. The folder is already the local brain “Field[2J notes”. Files that ignore rules or size limits skip stay on this computer. Upload the others to a new Cloud brain in the workspace Acme, which everyone in that workspace can open and edit? [y/N] ',
  ]);
});

test('a count the folder walk could not finish is asked about as a lower bound', async () => {
  const asked: string[] = [];
  const cli = consentCli(async (question) => {
    asked.push(question);
    return false;
  }, PARTIAL_COUNT_REFUSAL);
  await cli.run(['brains', 'create_from_folder', '--op.folder', '/notes']);
  expect(asked).toEqual([
    'The folder /notes has at least 1 file. Files that ignore rules or size limits skip stay on this computer. Upload the others to OpenKnowledge Cloud? [y/N] ',
  ]);
});

test('control characters in the folder or the destination never reach the terminal question', async () => {
  const asked: string[] = [];
  const cli = consentCli(
    async (question) => {
      asked.push(question);
      return false;
    },
    {
      ...CONSENT_REFUSAL,
      structuredContent: {
        error: {
          ...CONSENT_REFUSAL.structuredContent.error,
          data: {
            ...CONSENT_REFUSAL.structuredContent.error.data,
            folder: '/no\r\ntes\u0007',
            files: 4,
            bytes: 12,
            uploadTo:
              'a new Cloud brain in the workspace \u001b[2JAc\u009b\u007fme\u001b]0;x\u0007',
          },
        },
      },
    },
  );
  await cli.run(['brains', 'create_from_folder', '--op.folder', '/notes']);
  expect(asked).toEqual([
    'The folder /notes has 4 files. Files that ignore rules or size limits skip stay on this computer. Upload the others to a new Cloud brain in the workspace [2JAcme]0;x? [y/N] ',
  ]);
});

const GUIDE = 'https://openknowledge.com/docs/migrate/v0-to-v1';

function v0Folder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'ok-v0-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, '.ok'));
  return folder;
}

function refusalFor(folder: string, more: { localBrain?: string } = {}): CallToolResult {
  const { error } = CONSENT_REFUSAL.structuredContent;
  return {
    ...CONSENT_REFUSAL,
    structuredContent: { error: { ...error, data: { ...error.data, folder, ...more } } },
  };
}

test('a v0 folder names the migration guide before anybody is asked to upload it', async () => {
  const folder = v0Folder();
  const said: string[] = [];
  const say = (text: string) => {
    said.push(text);
  };
  const cli = consentCli(
    async (question) => {
      say(question);
      return false;
    },
    refusalFor(folder),
    say,
  );
  await cli.run(['brains', 'create_from_folder', '--op.folder', folder]);
  expect(said).toEqual([
    expect.stringContaining(GUIDE),
    expect.stringContaining('[y/N]'),
    'Nothing was uploaded.\n',
  ]);
});

test.each([
  ['a new folder', {}, true],
  ['one that is a brain already', { localBrain: 'It holds the local brain Notes.' }, false],
])(
  'an upload that JSON asks for names the migration guide for %s',
  async (_which, more, isNamed) => {
    const folder = v0Folder();
    const err = vi.fn();
    const op = { kind: 'create_from_folder', folder };
    await consentCli(undefined, refusalFor(folder, more), err).run([
      'brains',
      '--args',
      JSON.stringify({ op }),
    ]);
    const said = err.mock.calls.join('');
    expect(said).toContain('Ask the user first.');
    expect(said.includes(GUIDE)).toBe(isNamed);
  },
);

test.each([
  ['a no', false],
  ['Ctrl+C or Ctrl+D', undefined],
])('%s in the terminal sends nothing more and exits as cancelled', async (_, answer) => {
  const cli = consentCli(async () => answer);
  expect(
    await cli.run(['brains', 'bind_folder', '--brain', 'acme/notes', '--op.folder', '/notes']),
  ).toBe(130);
  expect(cli.sent()).toEqual([undefined]);
});

test('without a terminal, or with consent explicitly withheld, nobody is asked', async () => {
  const quiet = consentCli();
  await quiet.run(['brains', 'create_from_folder', '--op.folder', '/notes']);
  expect(quiet.sent()).toEqual([undefined]);
  const asked: string[] = [];
  const withheld = consentCli(async (question) => {
    asked.push(question);
    return true;
  });
  await withheld.run([
    'brains',
    'create_from_folder',
    '--op.folder',
    '/notes',
    '--no-op.uploadConsent',
  ]);
  expect(asked).toEqual([]);
  expect(withheld.sent()).toEqual([false]);
});
