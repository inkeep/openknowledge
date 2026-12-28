import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import {
  BrainConvertedError,
  BrainDatabaseMissingError,
  BrainFolderCopyError,
  BrainOpenElsewhereError,
  ConvergedBrainUnreadableError,
  ImportCheckError,
  NewerBrainLocatorError,
  UnsafeBrainMetadataError,
} from '@inkeep/openknowledge-local-brain';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { terminalSignInAdvice } from '../brain/sign-in-advice.ts';
import {
  brainServerStopAdvice,
  createImportProgressPrinter,
  formatBrainDatabaseMissing,
  formatBrainFolderCopy,
  formatBrainOpenElsewhere,
  formatLocalHostUpgradeNotices,
  isBrainConvertedError,
  isBrainDatabaseMissingError,
  isBrainFolderCopyError,
  isBrainOpenElsewhereError,
  isBrainOpenRefusedError,
  reportFirstOpen,
  reportImportAgain,
  upgradeFactsForThisOpen,
} from './local-import-notices.ts';

describe('createImportProgressPrinter', () => {
  test('a log prints phase changes and every ten percent, not every document', () => {
    const lines: string[] = [];
    const printer = createImportProgressPrinter((text) => lines.push(text), false);
    printer.report({ phase: 'scanning', done: 0, total: 0 });
    for (let done = 1; done <= 200; done++)
      printer.report({ phase: 'importing', done, total: 200 });
    printer.report({ phase: 'activating', done: 0, total: 0 });
    printer.finish();
    expect(lines[0]).toBe('Scanning Markdown files for the first import…\n');
    expect(lines.filter((line) => line.startsWith('Importing'))).toHaveLength(11);
    expect(lines).toContain('Importing documents 200 of 200\n');
    expect(lines.at(-1)).toBe('Finishing the import…\n');
  });

  test('a terminal redraws one line at most every 100 ms and ends it on finish', () => {
    const writes: string[] = [];
    let now = 0;
    const printer = createImportProgressPrinter(
      (text) => writes.push(text),
      true,
      () => now,
    );
    printer.report({ phase: 'importing', done: 1, total: 8843 });
    printer.report({ phase: 'importing', done: 2, total: 8843 });
    now = 150;
    printer.report({ phase: 'importing', done: 3120, total: 8843 });
    printer.finish();
    expect(writes).toEqual([
      '\r\x1b[2KImporting documents 1 of 8,843',
      '\r\x1b[2KImporting documents 3,120 of 8,843',
      '\n',
    ]);
  });

  test('after the boot import finishes, a later import says it imports the files again and finish ends its line', () => {
    const writes: string[] = [];
    const printer = createImportProgressPrinter(
      (text) => writes.push(text),
      true,
      () => 0,
    );
    printer.report({ phase: 'scanning', done: 0, total: 0 });
    printer.finish();
    printer.report({ phase: 'scanning', done: 0, total: 0 });
    printer.report({ phase: 'importing', done: 1, total: 2 });
    printer.finish();
    expect(writes).toEqual([
      '\r\x1b[2KScanning Markdown files for the first import…',
      '\n',
      '\r\x1b[2KScanning Markdown files to import them again…',
      '\r\x1b[2KImporting documents 1 of 2',
      '\n',
    ]);
  });
});

describe('brain database missing', () => {
  test('recognises the typed error and explains the re-import command', () => {
    const err = new BrainDatabaseMissingError(
      '/work/notes',
      'project-1',
      '/home/me/.openknowledge/projects/p/project.sqlite',
    );
    expect(isBrainDatabaseMissingError(err)).toBe(true);
    expect(isBrainDatabaseMissingError(new Error('ENOENT'))).toBe(false);
    const lines = formatBrainDatabaseMissing(err.databasePath);
    expect(lines.join('\n')).toContain('/home/me/.openknowledge/projects/p/project.sqlite');
    expect(lines.join('\n')).toMatch(/backup.*new ID.*comments, version history, Trash/);
    expect(lines.join('\n')).toContain(AGENT_ASKS_USER);
    expect(lines.at(-1)).toBe('  openknowledge start --reimport');
  });
});

describe('brain folder copy notice', () => {
  test('recognizes the copy refusal and names both folders and the locator to delete', () => {
    const err = new BrainFolderCopyError('/work/copy', '/work/original', 'project-1');
    expect(isBrainFolderCopyError(err)).toBe(true);
    expect(isBrainFolderCopyError(new Error('copy'))).toBe(false);
    expect(formatBrainFolderCopy(err)).toEqual([
      '/work/copy holds the same OpenKnowledge brain as /work/original, which still exists.',
      'Open /work/original instead.',
      `To use /work/copy as a separate brain, delete ${err.locatorPath} and run openknowledge start again.`,
    ]);
  });
});

describe('notices on Beta', () => {
  function runBeta(install: 'app' | 'npm') {
    const root = mkdtempSync(join(tmpdir(), 'ok-notice-edition-'));
    const entry = process.argv[1];
    onTestFinished(() => {
      process.argv[1] = entry;
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    });
    if (install === 'app') writeFileSync(join(root, 'app.asar'), '');
    process.argv[1] = join(root, 'cli', 'dist', 'cli.mjs');
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
  }

  test.each([
    ['app', 'openknowledge-beta'],
    ['npm', 'openknowledge'],
  ] as const)('name the start command that the %s install provides', (install, command) => {
    runBeta(install);
    const missing = formatBrainDatabaseMissing('/data/project.sqlite').join('\n');
    expect(missing).toContain(`  ${command} start --reimport`);
    expect(missing).toContain('~/.openknowledge-beta was removed');
    const copy = new BrainFolderCopyError('/work/copy', '/work/original', 'project-1');
    expect(formatBrainFolderCopy(copy).join('\n')).toContain(`and run ${command} start again.`);
  });
});

describe('brain open elsewhere notice', () => {
  const npmEntry = '/usr/lib/node_modules/@inkeep/openknowledge/dist/cli.mjs';
  const npxEntry =
    '/home/jane/.npm/_npx/0123456789abcdef/node_modules/@inkeep/openknowledge/dist/cli.mjs';
  const npmBeta =
    ' In the terminal where you run the npm CLI, set OPENKNOWLEDGE_CHANNEL to beta first.';

  test.each([
    ['the npm package', terminalSignInAdvice('stable', 'cli', npmEntry), 'openknowledge', ''],
    [
      'the npm package on the Beta channel',
      terminalSignInAdvice('beta', 'cli', npmEntry),
      'openknowledge',
      npmBeta,
    ],
    [
      'npx',
      terminalSignInAdvice('stable', 'cli', npxEntry, '1.2.3'),
      'npx -y @inkeep/openknowledge@1.2.3',
      '',
    ],
    ["the Beta app's command", terminalSignInAdvice('beta', 'app'), 'openknowledge-beta', ''],
  ])('names the folder the brain is open from and the commands %s has', (_, cli, command, note) => {
    const err = new BrainOpenElsewhereError('/work/renamed', '/work/notes', 4242, 'project-1');
    expect(isBrainOpenElsewhereError(err)).toBe(true);
    expect(isBrainOpenElsewhereError(new Error('busy'))).toBe(false);
    expect(formatBrainOpenElsewhere(err, brainServerStopAdvice(cli), cli.command)).toEqual([
      'This brain is already open from /work/notes (pid 4242).',
      `Closing its window doesn't stop it. Run \`${command} stop <brain>\` for a brain the app runs, or press Ctrl+C where \`${command} start\` runs.${note}`,
      `Then run ${command} start in /work/renamed again.`,
    ]);
  });

  test('says the holding folder is unknown when its lock record cannot be read', () => {
    const err = new BrainOpenElsewhereError('/work/renamed', null, 0, 'project-1');
    expect(err.message).toContain('from a folder that could not be determined');
    expect(formatBrainOpenElsewhere(err, 'Stop it.', 'openknowledge')[0]).toBe(
      'This brain is already open in another OpenKnowledge process; its folder could not be determined.',
    );
  });
});

describe('brain converted notice', () => {
  const conversion = {
    state: 'converted' as const,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
    at: new Date(0).toISOString(),
  };

  test('recognizes the local brain refusal', () => {
    const error = new BrainConvertedError('/work/handbook', conversion);
    expect(isBrainConvertedError(error)).toBe(true);
    expect(isBrainConvertedError(new Error('other'))).toBe(false);
  });
});

describe('brain open refusals', () => {
  test('recognises an unreadable recorded database and an unsafe metadata folder, and nothing else', () => {
    expect(
      isBrainOpenRefusedError(
        new ConvergedBrainUnreadableError(
          '/work/notes',
          '/s/project.sqlite',
          'unreadable',
          'EACCES',
        ),
      ),
    ).toBe(true);
    expect(isBrainOpenRefusedError(new UnsafeBrainMetadataError('/work/notes/.ok'))).toBe(true);
    expect(isBrainOpenRefusedError(new NewerBrainLocatorError(4))).toBe(false);
    expect(isBrainOpenRefusedError(new Error('Brain metadata directory is unsafe'))).toBe(false);
  });
});

describe('formatLocalHostUpgradeNotices', () => {
  const docs = 'Learn more: https://openknowledge.com/docs/reference/local-host-upgrade';

  test('prints nothing when the folder host reports neither fact', () => {
    expect(formatLocalHostUpgradeNotices({})).toEqual([]);
    expect(formatLocalHostUpgradeNotices({ earlierBrainDatabases: [] })).toEqual([]);
  });

  test('a rebuilt brain warns about missing data and names its backup', () => {
    const rebuildBackup = '/state/backups/brain/2026-12-14';
    expect(formatLocalHostUpgradeNotices({ rebuildBackup })).toEqual([
      [
        'Rebuilt this brain from its folder.',
        'Version history, comments, Trash and unsynced edits may be missing.',
        `Keep the backup at ${rebuildBackup}`,
        `${docs}#recover-a-page-after-a-local-database-rebuild`,
      ],
    ]);
  });

  test("names where an older version's changes were set aside", () => {
    expect(
      formatLocalHostUpgradeNotices({ setAsideDatabase: '/state/projects/older/project.sqlite' }),
    ).toEqual([
      [
        'An older version of OpenKnowledge had opened this folder. The changes it made here were set aside and are kept in:',
        '  /state/projects/older/project.sqlite',
        docs,
      ],
    ]);
  });

  test('lists every earlier brain database and asks not to delete it', () => {
    expect(
      formatLocalHostUpgradeNotices({
        earlierBrainDatabases: [
          '/state/projects/a/project.sqlite',
          '/state/projects/b/project.sqlite',
        ],
      }),
    ).toEqual([
      [
        'Comments, version history and Trash from an earlier brain may be missing here.',
        'The files in this folder are intact. Earlier database files are kept at:',
        '  /state/projects/a/project.sqlite',
        '  /state/projects/b/project.sqlite',
        'Do not delete them.',
        `${docs}#notices-about-kept-databases`,
      ],
    ]);
  });
});

describe('upgradeFactsForThisOpen', () => {
  const setAsideDatabase = '/state/projects/older/project.sqlite';
  const earlierBrainDatabases = ['/state/projects/a/project.sqlite'];
  const rebuildBackup = '/state/backups/brain/2026-12-14T16-24-00.000Z';

  test('keeps the facts the open that found them reports', () => {
    expect(
      upgradeFactsForThisOpen({
        rebuildBackup,
        rebuiltOnThisOpen: true,
        setAsideDatabase,
        setAsideOnThisOpen: true,
        earlierBrainDatabases,
        earlierBrainsOnThisOpen: true,
      }),
    ).toEqual({ rebuildBackup, setAsideDatabase, earlierBrainDatabases });
  });

  test('drops the facts an earlier open already reported', () => {
    expect(
      upgradeFactsForThisOpen({ rebuildBackup, setAsideDatabase, earlierBrainDatabases }),
    ).toEqual({});
  });
});

describe('reportFirstOpen', () => {
  function reporter(stopping = false) {
    const lines: string[] = [];
    const fatal: unknown[] = [];
    return {
      lines,
      fatal,
      report: {
        stopping: () => stopping,
        note: (line: string) => lines.push(`note: ${line}`),
        ready: (line: string) => lines.push(`ready: ${line}`),
        failed: (line: string) => lines.push(`failed: ${line}`),
        fatal: (err: unknown) => fatal.push(err),
      },
    };
  }

  test('says pages are readable while the first import is checked, then that editing is ready', async () => {
    const { lines, fatal, report } = reporter();
    await reportFirstOpen(Promise.resolve(), report);
    expect(lines).toEqual([
      'note: Checking the first import. Pages are readable now, and editing starts when the check finishes.',
      'ready: Ready for editing.',
    ]);
    expect(fatal).toEqual([]);
  });

  test('an open started by Import again says the new import is being checked, then that editing is ready', async () => {
    const { lines, fatal, report } = reporter();
    await reportFirstOpen(Promise.resolve(), report, { importAgain: true });
    expect(lines).toEqual([
      'note: Checking the new import. Pages are readable now, and editing starts when the check finishes.',
      'ready: Ready for editing.',
    ]);
    expect(fatal).toEqual([]);
  });

  test('a failed check names the damaged files and says the brain stays readable, without stopping the server', async () => {
    const { lines, fatal, report } = reporter();
    const failure = new ImportCheckError([{ file: 'notes/a.md', mismatch: 'stored-copy' }], 1);
    await reportFirstOpen(Promise.reject(failure), report);
    expect(lines.slice(1)).toEqual([
      `failed: ${failure.message}`,
      'failed: Pages stay readable, but the brain takes no changes.',
      'failed: To try again, select Import again in the editor, or stop this server and run openknowledge start again. Either way, OpenKnowledge copies each page again and checks the new copies.',
      'failed: Learn more: https://openknowledge.com/docs/reference/local-host-upgrade#when-the-import-check-fails',
    ]);
    expect(failure.message).toContain('notes/a.md');
    expect(fatal).toEqual([]);
  });

  test('any other failure of the open is fatal', async () => {
    const { lines, fatal, report } = reporter();
    const failure = new Error('the database is gone');
    await reportFirstOpen(Promise.reject(failure), report);
    expect(lines).toHaveLength(1);
    expect(fatal).toEqual([failure]);
  });

  test('says nothing more once the server is stopping', async () => {
    for (const opening of [Promise.resolve(), Promise.reject(new Error('closed'))]) {
      const { lines, fatal, report } = reporter(true);
      await reportFirstOpen(opening, report);
      expect(lines).toHaveLength(1);
      expect(fatal).toEqual([]);
    }
  });
});

describe('reportImportAgain', () => {
  function outputs(stopping = false) {
    const output: string[] = [];
    const fatal: unknown[] = [];
    const progress = createImportProgressPrinter(
      (text) => output.push(`progress: ${text}`),
      true,
      () => 0,
    );
    progress.report({ phase: 'scanning', done: 0, total: 0 });
    progress.finish();
    progress.report({ phase: 'importing', done: 1, total: 2 });
    return {
      output,
      fatal,
      progress,
      report: {
        stopping: () => stopping,
        note: (line: string) => output.push(`note: ${line}`),
        ready: (line: string) => output.push(`ready: ${line}`),
        failed: (line: string) => output.push(`failed: ${line}`),
        fatal: (err: unknown) => {
          output.push('fatal');
          fatal.push(err);
        },
      },
    };
  }

  test('a new import ends the copy progress line, then says it is being checked, then that editing is ready', async () => {
    const { output, fatal, progress, report } = outputs();
    await reportImportAgain({ kind: 'opening', opening: Promise.resolve() }, progress, report);
    expect(output.slice(-4)).toEqual([
      'progress: \r\x1b[2KImporting documents 1 of 2',
      'progress: \n',
      'note: Checking the new import. Pages are readable now, and editing starts when the check finishes.',
      'ready: Ready for editing.',
    ]);
    expect(fatal).toEqual([]);
  });

  test('a new import or a failure that arrives once the server is stopping ends the copy progress line and says nothing more', async () => {
    for (const event of [
      { kind: 'opening', opening: Promise.resolve() },
      { kind: 'failed', error: new Error('closed') },
    ] as const) {
      const { output, fatal, progress, report } = outputs(true);
      await reportImportAgain(event, progress, report);
      expect(output.slice(-2)).toEqual([
        'progress: \r\x1b[2KImporting documents 1 of 2',
        'progress: \n',
      ]);
      expect(fatal).toEqual([]);
    }
  });

  test('an Import again that failed before any new import opened is reported as that failure alone', async () => {
    const { output, fatal, progress, report } = outputs();
    const failure = new Error('another server holds the folder');
    await reportImportAgain({ kind: 'failed', error: failure }, progress, report);
    expect(output.slice(-3)).toEqual([
      'progress: \r\x1b[2KImporting documents 1 of 2',
      'progress: \n',
      'fatal',
    ]);
    expect(fatal).toEqual([failure]);
  });
});
