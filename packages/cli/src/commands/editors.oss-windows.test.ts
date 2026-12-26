import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SYSTEM_POWERSHELL } from './windows-launcher-history.test-helper.ts';

const installed = vi.hoisted(() => new Set<string>());
const denied = vi.hoisted(() => new Set<string>());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      installed.has(String(path)) || actual.existsSync(path),
    statSync: (path: Parameters<typeof actual.statSync>[0]) => {
      if (denied.has(String(path))) {
        throw Object.assign(new Error(`EACCES: permission denied, stat '${String(path)}'`), {
          code: 'EACCES',
        });
      }
      return installed.has(String(path)) ? actual.statSync('.') : actual.statSync(path);
    },
  };
});

const {
  buildManagedServerEntry,
  CHAIN_WIN_V7,
  EDITOR_TARGETS,
  entryRunsOwnManagedServer,
  isEntryUpToDate,
  isOwnManagedEntry,
  isReclaimableOwnEntry,
  openCodeEntryRunsOwnManagedServer,
} = await import('./editors.ts');

const openCodeTarget = EDITOR_TARGETS.opencode;
assert(openCodeTarget.format !== 'file');

const POWERSHELL_SINGLE_QUOTES = new Set(["'", '\u2018', '\u2019', '\u201A', '\u201B']);

function readPowerShellCall(script: string): { literal: string; rest: string } {
  if (!script.startsWith('& ') || !POWERSHELL_SINGLE_QUOTES.has(script[2] ?? '')) {
    throw new Error(`not a call of a single-quoted path: ${script}`);
  }
  let literal = '';
  let i = 3;
  for (; i < script.length; i++) {
    const c = script[i] ?? '';
    if (POWERSHELL_SINGLE_QUOTES.has(c)) {
      if (!POWERSHELL_SINGLE_QUOTES.has(script[i + 1] ?? '')) break;
      i++;
    }
    literal += c;
  }
  if (i >= script.length) throw new Error(`unterminated single-quoted path: ${script}`);
  return { literal, rest: script.slice(i + 1) };
}

function useWindowsOss(onTestFinished: (cleanup: () => void) => void, installDir: string) {
  const execPath = win32.join(installDir, 'OpenKnowledge-OSS.exe');
  const wrapper = win32.join(installDir, 'resources', 'cli', 'bin', 'openknowledge-oss.cmd');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalExecPath = process.execPath;
  installed.add(wrapper);
  onTestFinished(() => {
    installed.delete(wrapper);
    if (platform) Object.defineProperty(process, 'platform', platform);
    process.execPath = originalExecPath;
  });
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  process.execPath = execPath;
  return wrapper;
}

beforeEach(() => {
  vi.stubEnv('SystemRoot', 'C:\\Windows');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function launchedBy(command: string, entry: Record<string, unknown>): Record<string, unknown> {
  return Array.isArray(entry.command)
    ? { ...entry, command: [command, ...entry.command.slice(1)] }
    : { ...entry, command };
}

describe('the Windows OpenKnowledge-OSS MCP entry', () => {
  it.for([
    { label: 'a plain install path', dir: 'C:\\Program Files\\OpenKnowledge-OSS' },
    {
      label: 'a path PowerShell could read as code',
      dir: "C:\\Users\\Ann O'Brien\\Apps $env:X `n \u2019q\u2019; & calc (1)\\OpenKnowledge-OSS",
    },
  ])(
    'starts the installed wrapper through PowerShell for $label',
    ({ dir }, { onTestFinished }) => {
      const wrapper = useWindowsOss(onTestFinished, dir);
      const entry = buildManagedServerEntry({ mode: 'published', platformName: 'win32' });

      expect(entry.command).not.toMatch(/\.(cmd|bat)$/i);
      expect(entry.command).toBe(SYSTEM_POWERSHELL);
      const args = entry.args as string[];
      expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
      expect(args).toHaveLength(4);
      expect(readPowerShellCall(args[3] ?? '')).toEqual({
        literal: wrapper,
        rest: ' mcp; exit $LASTEXITCODE',
      });
    },
  );

  it('recognizes exactly the entry it writes, in the JSON and OpenCode shapes', ({
    onTestFinished,
  }) => {
    useWindowsOss(onTestFinished, "C:\\Users\\Ann O'Brien\\OpenKnowledge-OSS");
    const entry = buildManagedServerEntry({ mode: 'published', platformName: 'win32' });
    const openCode = openCodeTarget.buildEntry('', {});

    expect(openCode).toEqual({
      type: 'local',
      enabled: true,
      command: [entry.command, ...(entry.args as string[])],
    });
    expect.soft(isOwnManagedEntry(entry)).toBe(true);
    expect.soft(isEntryUpToDate(entry)).toBe(true);
    expect.soft(entryRunsOwnManagedServer(entry)).toBe(true);
    expect.soft(isOwnManagedEntry(openCode)).toBe(true);
    expect.soft(isEntryUpToDate(openCode)).toBe(true);
    expect.soft(openCodeEntryRunsOwnManagedServer(openCode)).toBe(true);

    const otherWrapper = 'C:\\Other\\OpenKnowledge-OSS\\resources\\cli\\bin\\openknowledge-oss.cmd';
    installed.add(otherWrapper);
    onTestFinished(() => {
      installed.delete(otherWrapper);
    });
    const otherInstall = {
      command: 'powershell',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `& '${otherWrapper}' mcp; exit $LASTEXITCODE`,
      ],
    };
    const stableWindows = {
      command: 'powershell',
      args: ['-NoProfile', '-NonInteractive', '-Command', CHAIN_WIN_V7],
    };
    expect.soft(isOwnManagedEntry(otherInstall)).toBe(false);
    expect.soft(isOwnManagedEntry(stableWindows)).toBe(false);
    const edited = { ...entry, env: { CUSTOM: 'keep' } };
    const editedLocal = { ...openCode, environment: edited.env };
    expect.soft(isOwnManagedEntry(edited)).toBe(false);
    expect.soft(isOwnManagedEntry(editedLocal)).toBe(false);
    expect.soft(entryRunsOwnManagedServer(edited)).toBe(true);
    expect.soft(openCodeEntryRunsOwnManagedServer(editedLocal)).toBe(true);
    expect.soft(entryRunsOwnManagedServer({ ...edited, enabled: false })).toBe(false);
    expect.soft(openCodeEntryRunsOwnManagedServer({ ...editedLocal, enabled: false })).toBe(false);
    expect.soft(entryRunsOwnManagedServer(otherInstall)).toBe(false);
  });

  it('never treats a missing command that is not an OSS wrapper as its own', ({
    onTestFinished,
  }) => {
    useWindowsOss(onTestFinished, 'C:\\Program Files\\OpenKnowledge-OSS');
    for (const command of ['C:\\Tools\\missing-server.cmd', 'C:\\Tools\\openknowledge-oss.cmd']) {
      const foreign = {
        command: 'powershell',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `& '${command}' mcp; exit $LASTEXITCODE`,
        ],
      };

      expect.soft(isOwnManagedEntry(foreign)).toBe(false);
      expect.soft(isReclaimableOwnEntry(foreign)).toBe(false);
    }
  });

  it('reclaims an entry only once the wrapper it records is gone, in the JSON and OpenCode shapes', ({
    onTestFinished,
  }) => {
    const earlier = useWindowsOss(
      onTestFinished,
      "C:\\Users\\Ann O'Brien\\Downloads\\OpenKnowledge-OSS",
    );
    const recorded = buildManagedServerEntry({ mode: 'published', platformName: 'win32' });
    const recordedOpenCode = openCodeTarget.buildEntry('', {});
    const currentDir = 'C:\\Program Files\\OpenKnowledge-OSS';
    const current = win32.join(currentDir, 'resources', 'cli', 'bin', 'openknowledge-oss.cmd');
    installed.add(current);
    onTestFinished(() => {
      installed.delete(current);
    });
    process.execPath = win32.join(currentDir, 'OpenKnowledge-OSS.exe');

    expect.soft(isOwnManagedEntry(recorded)).toBe(false);
    expect.soft(isOwnManagedEntry(recordedOpenCode)).toBe(false);
    expect.soft(isReclaimableOwnEntry(recorded)).toBe(false);
    expect.soft(isReclaimableOwnEntry(recordedOpenCode)).toBe(false);

    denied.add(earlier);
    installed.delete(earlier);
    expect.soft(isReclaimableOwnEntry(recorded)).toBe(false);
    expect.soft(isReclaimableOwnEntry(recordedOpenCode)).toBe(false);

    denied.delete(earlier);
    expect.soft(isOwnManagedEntry(recorded)).toBe(false);
    expect.soft(isOwnManagedEntry(recordedOpenCode)).toBe(false);
    expect.soft(isReclaimableOwnEntry(recorded)).toBe(true);
    expect.soft(isReclaimableOwnEntry(recordedOpenCode)).toBe(true);
    expect.soft(isEntryUpToDate(recorded)).toBe(false);
    const { args } = buildManagedServerEntry({ platformName: 'win32' });
    assert(Array.isArray(args));
    expect(readPowerShellCall(String(args[3])).literal).toBe(current);
  });

  it('reclaims the entry an earlier build wrote with bare powershell for the live wrapper, without trusting it, in both shapes', ({
    onTestFinished,
  }) => {
    useWindowsOss(onTestFinished, "C:\\Users\\Ann O'Brien\\OpenKnowledge-OSS");
    for (const current of [
      buildManagedServerEntry({ mode: 'published', platformName: 'win32' }),
      openCodeTarget.buildEntry('', {}),
    ]) {
      const legacy = launchedBy('powershell', current);
      expect.soft(isReclaimableOwnEntry(legacy)).toBe(true);
      expect.soft(isOwnManagedEntry(legacy)).toBe(false);
      expect.soft(isEntryUpToDate(legacy)).toBe(false);
      const runsOwn = Array.isArray(legacy.command)
        ? openCodeEntryRunsOwnManagedServer(legacy)
        : entryRunsOwnManagedServer(legacy);
      expect.soft(runsOwn).toBe(true);
      expect.soft(isReclaimableOwnEntry({ ...legacy, env: { CUSTOM: 'keep' } })).toBe(false);
      expect.soft(isReclaimableOwnEntry(launchedBy('pwsh', current))).toBe(false);
    }
  });

  it('reclaims the entry a machine whose Windows lives in another folder wrote for this wrapper, without trusting or running it, in both shapes', ({
    onTestFinished,
  }) => {
    useWindowsOss(onTestFinished, "C:\\Users\\Ann O'Brien\\OpenKnowledge-OSS");
    for (const current of [
      buildManagedServerEntry({ mode: 'published', platformName: 'win32' }),
      openCodeTarget.buildEntry('', {}),
    ]) {
      const elsewhere = launchedBy(
        'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        current,
      );
      expect.soft(isReclaimableOwnEntry(elsewhere)).toBe(true);
      expect.soft(isOwnManagedEntry(elsewhere)).toBe(false);
      expect.soft(isEntryUpToDate(elsewhere)).toBe(false);
      const runsOwn = Array.isArray(elsewhere.command)
        ? openCodeEntryRunsOwnManagedServer(elsewhere)
        : entryRunsOwnManagedServer(elsewhere);
      expect.soft(runsOwn).toBe(false);
      expect.soft(isReclaimableOwnEntry({ ...elsewhere, env: { CUSTOM: 'keep' } })).toBe(false);
      expect
        .soft(isReclaimableOwnEntry(launchedBy('D:\\Tools\\powershell.exe', current)))
        .toBe(false);
    }
  });

  it('owns the entry a machine whose Windows folder reads C:\\WINDOWS wrote for this wrapper, in both shapes', ({
    onTestFinished,
  }) => {
    useWindowsOss(onTestFinished, "C:\\Users\\Ann O'Brien\\OpenKnowledge-OSS");
    vi.stubEnv('SystemRoot', 'C:\\WINDOWS');
    const written = [
      buildManagedServerEntry({ mode: 'published', platformName: 'win32' }),
      openCodeTarget.buildEntry('', {}),
    ];
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    for (const entry of written) {
      expect.soft(isOwnManagedEntry(entry)).toBe(true);
      expect.soft(isEntryUpToDate(entry)).toBe(true);
      expect.soft(isReclaimableOwnEntry(entry)).toBe(true);
    }
  });

  it.for([
    { label: 'spelled in another case', root: 'C:\\WINDOWS' },
    { label: 'in another folder', root: 'D:\\Windows' },
  ])(
    'reclaims an entry another machine wrote for an earlier wrapper, with its Windows folder $label, once that wrapper is gone',
    ({ root }, { onTestFinished }) => {
      const earlier = useWindowsOss(onTestFinished, 'C:\\Users\\ann\\Downloads\\OpenKnowledge-OSS');
      vi.stubEnv('SystemRoot', root);
      const recorded = buildManagedServerEntry({ mode: 'published', platformName: 'win32' });
      vi.stubEnv('SystemRoot', 'C:\\Windows');
      const currentDir = 'C:\\Program Files\\OpenKnowledge-OSS';
      const current = win32.join(currentDir, 'resources', 'cli', 'bin', 'openknowledge-oss.cmd');
      installed.add(current);
      onTestFinished(() => {
        installed.delete(current);
      });
      process.execPath = win32.join(currentDir, 'OpenKnowledge-OSS.exe');

      expect.soft(isReclaimableOwnEntry(recorded)).toBe(false);
      installed.delete(earlier);
      expect.soft(isReclaimableOwnEntry(recorded)).toBe(true);
      expect.soft(isOwnManagedEntry(recorded)).toBe(false);
    },
  );

  it('reclaims a bare-powershell entry for an earlier wrapper only once that wrapper is gone', ({
    onTestFinished,
  }) => {
    const earlier = useWindowsOss(onTestFinished, 'C:\\Users\\ann\\Downloads\\OpenKnowledge-OSS');
    const recorded = launchedBy(
      'powershell',
      buildManagedServerEntry({ mode: 'published', platformName: 'win32' }),
    );
    const currentDir = 'C:\\Program Files\\OpenKnowledge-OSS';
    const current = win32.join(currentDir, 'resources', 'cli', 'bin', 'openknowledge-oss.cmd');
    installed.add(current);
    onTestFinished(() => {
      installed.delete(current);
    });
    process.execPath = win32.join(currentDir, 'OpenKnowledge-OSS.exe');

    expect.soft(isReclaimableOwnEntry(recorded)).toBe(false);
    installed.delete(earlier);
    expect.soft(isReclaimableOwnEntry(recorded)).toBe(true);
    expect.soft(isOwnManagedEntry(recorded)).toBe(false);
  });
});
