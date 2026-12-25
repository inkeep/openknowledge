import * as nodeFs from 'node:fs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { TERMINAL_CLI_IDS } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  ALL_EDITOR_IDS,
  EDITOR_TARGETS,
  userMcpTarget,
} from '../../../cli/src/commands/editors.ts';
import {
  readExistingMcpEntry,
  writeUserMcpConfigs,
} from '../../../cli/src/commands/mcp-config-write.ts';
import { classifyExistingMcpEntry } from '../../../cli/src/commands/mcp-entry-classification.ts';
import { writeUserSkill } from '../../../cli/src/integrations/write-user-skill.ts';
import type { McpWiringDetection } from '../shared/ipc-channels.ts';
import { commandWrapperPathInBundle } from './bundle-paths.ts';
import { detectEditorsForSetup, type EditorPresenceProbes } from './integrations-settings.ts';
import {
  type McpWiringCliSurface,
  type McpWiringDispatchTarget,
  prepareFirstRunSkills,
  readMcpStatusMarker,
  runMcpWiringOnFirstLaunch,
  writeMcpStatusMarker,
} from './mcp-wiring.ts';
import {
  computePathInstallDescriptor,
  ensureCliOnPath,
  pathInstallMarkerPath,
  pathInstallOutcome,
  removePathShimFromRcFiles,
} from './path-install.ts';

vi.mock('../shared/desktop-variant.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/desktop-variant.ts')>();
  return { ...actual, DESKTOP_VARIANT: actual.DESKTOP_VARIANTS.cloud };
});

const SILENT = { info() {}, warn() {}, error() {}, event() {} };
const SENDER_ID = 7;

const NO_COMMANDS = Object.fromEntries(TERMINAL_CLI_IDS.map((id) => [id, false]));
let probeEditorPresence: () => Promise<EditorPresenceProbes>;

function install(commands: Record<string, boolean>, schemeHandler: Record<string, boolean> = {}) {
  probeEditorPresence = async () => ({
    cliOnPath: { ...NO_COMMANDS, ...commands },
    schemeHandler,
  });
}

const cli: McpWiringCliSurface = {
  detectEditors: () => detectEditorsForSetup(probeEditorPresence),
  writeUserMcpConfigs: (writeOpts) => writeUserMcpConfigs(writeOpts),
  readExistingMcpEntry: (editorId, home) =>
    readExistingMcpEntry(userMcpTarget(editorId, 'cloud'), '', home),
  classifyExistingMcpEntry: (editorId, home) =>
    classifyExistingMcpEntry(userMcpTarget(editorId, 'cloud'), '', home),
  allEditorIds: ALL_EDITOR_IDS,
  editorTargets: { ...EDITOR_TARGETS, pi: userMcpTarget('pi', 'cloud') },
};

let root: string;
let home: string;
let cloudExe: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-first-run-')));
  home = join(root, 'home');
  cloudExe = join(root, 'OpenKnowledge Cloud.app', 'Contents', 'MacOS', 'OpenKnowledge Cloud')
    .split(sep)
    .join('/');
  const wrapper = commandWrapperPathInBundle(cloudExe, 'cloud', 'darwin');
  mkdirSync(dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, '#!/bin/sh\nexit 0\n');
  for (const dir of ['.claude', '.cursor']) mkdirSync(join(home, dir), { recursive: true });
  install({ claude: true, cursor: true });
  for (const name of [
    'CLAUDE_CONFIG_DIR',
    'PI_CODING_AGENT_DIR',
    'CODEX_HOME',
    'COPILOT_HOME',
    'XDG_CONFIG_HOME',
    'APPDATA',
    'LOCALAPPDATA',
  ])
    vi.stubEnv(name, undefined);
  vi.stubEnv('OK_BUNDLED_SKILLS_DIR', join(import.meta.dirname, '../../../server/assets/skills'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function pathInstallSurface() {
  const env = { HOME: home, SHELL: '/bin/zsh' };
  return {
    computeDescriptor: () =>
      computePathInstallDescriptor({
        home,
        platform: 'darwin',
        env,
        executablePath: cloudExe,
        logger: SILENT,
      }),
    applyConsent: async (status: 'granted' | 'declined') => {
      const result = await ensureCliOnPath({
        executablePath: cloudExe,
        isPackaged: true,
        platform: 'darwin',
        home,
        bundleVersion: '0.90.0-cloud.0',
        env,
        spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
        logger: SILENT,
        consentDecision: { status, at: '2026-10-16T00:00:00.000Z' },
      });
      if (result.status === 'skipped') return { ok: true as const };
      return pathInstallOutcome(result);
    },
  };
}

function firstRun(
  events: Array<Record<string, unknown>> = [],
  forceShow = false,
  pathInstall = pathInstallSurface(),
) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const shown: unknown[] = [];
  const target: McpWiringDispatchTarget = {
    id: SENDER_ID,
    send(channel, payload) {
      if (channel === 'ok:mcp-wiring:show') shown.push(payload);
    },
    once() {},
    removeListener() {},
  };
  const handle = runMcpWiringOnFirstLaunch({
    isPackaged: true,
    forceShow,
    executablePath: cloudExe,
    home,
    platform: 'darwin',
    ipcMain: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
        if (handlers.has(channel))
          throw new Error(`Attempted to register a second handler for '${channel}'`);
        handlers.set(channel, fn);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    } as unknown as Parameters<typeof runMcpWiringOnFirstLaunch>[0]['ipcMain'],
    cli,
    pathInstall,
    prepareSkills: prepareFirstRunSkills,
    immediateDispatchTarget: target,
    logger: { ...SILENT, event: (e) => events.push(e) },
  });
  const skip = () =>
    handlers.get('ok:mcp-wiring:skip')?.({ sender: { id: SENDER_ID } }) as Promise<{ ok: boolean }>;
  const confirm = (request: Record<string, unknown>) =>
    handlers.get('ok:mcp-wiring:confirm')?.({ sender: { id: SENDER_ID } }, request) as Promise<{
      ok: boolean;
      error?: string;
    }>;
  const detection = () =>
    handlers.get('ok:mcp-wiring:detected-editors')?.({}) as Promise<McpWiringDetection | null>;
  const detectedEditors = async () => (await detection())?.editors.map(({ id }) => id) ?? null;
  return { confirm, skip, shown, detection, detectedEditors, armed: handle.armed };
}

function fileSnapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const stat = nodeFs.lstatSync(path);
    if (stat.isDirectory()) continue;
    const body = stat.isSymbolicLink() ? `-> ${readlinkSync(path)}` : readFileSync(path, 'utf8');
    out.set(relative(dir, path).split(sep).join('/'), `${stat.mtimeMs}:${body}`);
  }
  return out;
}

function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after.keys()].filter((path) => before.get(path) !== after.get(path)).sort();
}

describe('Cloud first-run Finish', () => {
  test('Finish installs once for shared tools, reports both skips and removes only the app copy on reopen', async () => {
    const hand = join(home, '.claude/skills/openknowledge');
    mkdirSync(hand, { recursive: true });
    writeFileSync(join(hand, 'SKILL.md'), '---\nname: openknowledge\n---\nMy instructions.\n');
    writeFileSync(join(hand, 'notes.md'), 'Keep this alongside the skill.');
    const original = fileSnapshot(hand);
    mkdirSync(join(home, '.codex'));
    mkdirSync(join(home, '.gemini/config'), { recursive: true });
    const shared = join(root, 'shared');
    mkdirSync(shared);
    symlinkSync(shared, join(home, '.gemini/config/skills'), 'junction');
    const installed = join(home, '.agents/skills/openknowledge/SKILL.md');

    const setup = firstRun();
    expect(setup.shown[0]).toMatchObject({
      origin: 'first-run',
      globalSkills: [
        {
          id: 'discovery',
          installed: false,
          paths: ['~/.agents/skills/openknowledge'],
          skipped: [
            { root: '~/.claude/skills', reason: 'name-taken' },
            { root: '~/.gemini/config/skills', reason: 'folder-linked' },
          ],
        },
      ],
    });
    expect(await setup.confirm({ editorIds: [], skills: ['discovery'] })).toEqual({ ok: true });
    expect(readMcpStatusMarker(home)).toMatchObject({ configured: false, firstRunVersion: 2 });
    expect(readFileSync(installed, 'utf8')).toContain('openknowledge-channel: cloud');
    expect(existsSync(join(home, '.cursor/skills'))).toBe(false);
    expect(fileSnapshot(hand)).toEqual(original);
    expect(readdirSync(shared)).toEqual([]);

    const reopened = firstRun([], true);
    expect(reopened.shown[0]).toMatchObject({
      origin: 'reconfigure',
      globalSkills: [{ installed: true }],
    });
    expect(await reopened.confirm({ editorIds: [], skills: [] })).toEqual({ ok: true });
    expect(existsSync(installed)).toBe(false);
    expect(fileSnapshot(hand)).toEqual(original);
    expect(readdirSync(shared)).toEqual([]);
    expect(firstRun([], true).shown[0]).toMatchObject({ globalSkills: [{ installed: false }] });
  });

  test('an unticked first-run Finish over an edited copy completes, records setup and names the copy it left in place', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    expect(writeUserSkill('claude', home).action).toBe('written');
    const skill = join(home, '.claude/skills/openknowledge/SKILL.md');
    writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nMy own note.\n`);
    expect(readMcpStatusMarker(home)).toBeNull();

    const setup = firstRun();
    expect(setup.shown[0]).toMatchObject({ origin: 'first-run' });
    expect(await setup.confirm({ editorIds: [], skills: [] })).toEqual({
      ok: true,
      skillCopiesKept: ['~/.claude/skills/openknowledge'],
    });
    expect(readFileSync(skill, 'utf8')).toContain('My own note.');
    expect(readMcpStatusMarker(home)).toMatchObject({ configured: false, firstRunVersion: 2 });
  });

  test('a write failure after opening setup keeps the marker absent and lets Finish retry', async () => {
    const setup = firstRun();
    const root = join(home, '.claude/skills');
    writeFileSync(root, 'occupied');
    const failed = await setup.confirm({ editorIds: [], skills: ['discovery'] });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain(root);
    expect(readMcpStatusMarker(home)).toBeNull();
    expect(readFileSync(root, 'utf8')).toBe('occupied');

    rmSync(root);
    expect(await setup.confirm({ editorIds: [], skills: ['discovery'] })).toEqual({ ok: true });
    expect(existsSync(join(root, 'openknowledge/SKILL.md'))).toBe(true);
    expect(readMcpStatusMarker(home)).toMatchObject({ configured: false, firstRunVersion: 2 });
  });

  test('unticking the Skill after a partial failure removes the copy that succeeded', async () => {
    mkdirSync(join(home, '.codex'));
    const setup = firstRun();
    const blocked = join(home, '.claude/skills');
    const installed = join(home, '.agents/skills/openknowledge/SKILL.md');
    writeFileSync(blocked, 'occupied');
    const failed = await setup.confirm({ editorIds: [], skills: ['discovery'] });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain(blocked);
    expect(readFileSync(installed, 'utf8')).toContain('openknowledge-channel: cloud');
    expect(await setup.confirm({ editorIds: [], skills: [] })).toEqual({ ok: true });
    expect(existsSync(installed)).toBe(false);
    expect(readFileSync(blocked, 'utf8')).toBe('occupied');
  });

  test('Finish with no Skill choice writes only the terminal command, its rc blocks and the first-run marker', async () => {
    const { confirm } = firstRun();
    const before = fileSnapshot(home);

    expect(await confirm({ editorIds: [], pathInstall: true })).toEqual({ ok: true });

    const changed = changedFiles(before, fileSnapshot(home));
    expect(changed).toEqual(
      expect.arrayContaining(['.zprofile', '.zshrc', '.openknowledge-cloud/mcp-status.json']),
    );
    expect(
      changed.filter(
        (path) =>
          path !== '.zprofile' && path !== '.zshrc' && !path.startsWith('.openknowledge-cloud/'),
      ),
    ).toEqual([]);
    expect(changed.some((path) => path.startsWith('.openknowledge-cloud/bin/'))).toBe(true);
    expect(existsSync(join(home, '.claude/skills'))).toBe(false);
    expect(readMcpStatusMarker(home)).toMatchObject({ configured: false, firstRunVersion: 2 });
  });

  test('Finish with the terminal command unticked writes no command link, env.sh or PATH record', async () => {
    const { confirm } = firstRun();
    const before = fileSnapshot(home);

    expect(await confirm({ editorIds: [], pathInstall: false })).toEqual({ ok: true });

    expect(changedFiles(before, fileSnapshot(home))).toEqual([
      '.openknowledge-cloud/mcp-status.json',
    ]);
    expect(existsSync(join(home, '.openknowledge-cloud', 'bin'))).toBe(false);
    expect(existsSync(join(home, '.openknowledge-cloud', 'env.sh'))).toBe(false);
    expect(existsSync(pathInstallMarkerPath(home, 'darwin', {}))).toBe(false);
  });

  test('Skip writes only the first-run marker', async () => {
    const { skip } = firstRun();
    const before = fileSnapshot(home);

    expect(await skip()).toEqual({ ok: true });

    expect(changedFiles(before, fileSnapshot(home))).toEqual([
      '.openknowledge-cloud/mcp-status.json',
    ]);
    expect(readMcpStatusMarker(home)).toMatchObject({ configured: false });
  });

  test('offers the tools Settings finds, started or not, and no tool that only left its folder behind', async () => {
    mkdirSync(join(home, '.hermes'));
    install({ claude: true, codex: true });
    const { confirm, detectedEditors } = firstRun();
    expect(existsSync(join(home, '.codex'))).toBe(false);

    expect(await detectedEditors()).toEqual(['claude', 'codex']);
    expect(await confirm({ editorIds: ['claude', 'codex', 'hermes'], pathInstall: false })).toEqual(
      { ok: true },
    );

    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toContain(
      '[mcp_servers.openknowledge-cloud]',
    );
    expect(readdirSync(join(home, '.hermes'))).toEqual([]);
    expect(readMcpStatusMarker(home)).toMatchObject({ editors: ['claude', 'codex'] });
  });

  test('a tool that was only just installed gets the Skill too, in the folder setup named with the tools', async () => {
    for (const dir of ['.claude', '.cursor']) rmSync(join(home, dir), { recursive: true });
    install({ codex: true });
    const setup = firstRun();
    expect(setup.shown[0]).toMatchObject({ globalSkills: [{ paths: [] }] });

    expect(await setup.detection()).toMatchObject({
      editors: [{ id: 'codex' }],
      globalSkills: [{ id: 'discovery', paths: ['~/.agents/skills/openknowledge'], skipped: [] }],
    });
    expect(await setup.confirm({ editorIds: ['codex'], skills: ['discovery'] })).toEqual({
      ok: true,
    });

    expect(existsSync(join(home, '.codex', 'config.toml'))).toBe(true);
    expect(existsSync(join(home, '.agents/skills/openknowledge/SKILL.md'))).toBe(true);
  });

  test.each([
    { finish: 'before the tools are listed', asked: false, folders: ['.claude'] },
    { finish: 'with the tools listed', asked: true, folders: ['.agents', '.claude'] },
  ])(
    'the Skill goes only into the folders setup had named, at a second Finish too: $finish',
    async ({ asked, folders }) => {
      install({ codex: true });
      const setup = firstRun();
      if (asked) await setup.detection();
      const request = {
        editorIds: asked ? ['codex'] : [],
        pathInstall: true,
        skills: ['discovery'],
      };
      const skillFolders = () =>
        ['.agents', '.claude', '.cursor'].filter((dir) =>
          existsSync(join(home, dir, 'skills/openknowledge/SKILL.md')),
        );

      mkdirSync(join(home, '.zprofile'));
      expect(await setup.confirm(request)).toMatchObject({
        ok: false,
        notSetUp: ['terminal-command'],
      });
      expect(skillFolders()).toEqual(folders);

      rmSync(join(home, '.zprofile'), { recursive: true });
      mkdirSync(join(home, '.codex'), { recursive: true });
      expect(await setup.confirm(request)).toEqual({ ok: true });
      expect(skillFolders()).toEqual(folders);
    },
  );

  test('a list that arrives while Finish is at work adds no folder to it', async () => {
    const answer = Promise.withResolvers<EditorPresenceProbes>();
    probeEditorPresence = () => answer.promise;
    const terminalCommand = pathInstallSurface();
    const setup = firstRun([], false, {
      ...terminalCommand,
      applyConsent: async (status) => {
        answer.resolve({ cliOnPath: { ...NO_COMMANDS, codex: true }, schemeHandler: {} });
        expect(await listed).toMatchObject({ editors: [{ id: 'codex' }] });
        return terminalCommand.applyConsent(status);
      },
    });
    const listed = setup.detection();

    expect(
      await setup.confirm({ editorIds: [], pathInstall: true, skills: ['discovery'] }),
    ).toEqual({ ok: true });
    expect(existsSync(join(home, '.claude/skills/openknowledge/SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });

  test('a check for AI tools that never ends keeps neither the window, Finish nor Skip waiting', async () => {
    probeEditorPresence = () => new Promise(() => {});
    const setup = firstRun();
    void setup.detectedEditors();

    expect(setup.shown).toHaveLength(1);
    expect(await setup.confirm({ editorIds: [], pathInstall: false })).toEqual({ ok: true });
    expect(await firstRun([], true).skip()).toEqual({ ok: true });
  });

  test("offers Pi's native global MCP when Pi is installed, and writes it when ticked", async () => {
    install({ pi: true });
    const { confirm, detectedEditors } = firstRun();

    expect(await detectedEditors()).toEqual(['pi']);
    expect(await confirm({ editorIds: ['pi'], pathInstall: false })).toEqual({ ok: true });

    const piConfig = JSON.parse(readFileSync(join(home, '.pi', 'agent', 'mcp.json'), 'utf8'));
    expect(Object.keys(piConfig.mcpServers)).toEqual(['openknowledge-cloud']);
    expect(readMcpStatusMarker(home)).toMatchObject({ configured: true, editors: ['pi'] });
  });

  test('ticking the global MCP writes Cloud entries only for detected tools, never Claude Desktop', async () => {
    const claudeDesktopConfig = join(
      home,
      'Library',
      'Application Support',
      'Claude',
      'claude_desktop_config.json',
    );
    mkdirSync(dirname(claudeDesktopConfig), { recursive: true });
    install({ claude: true, cursor: true }, { 'claude-code': true });
    const { confirm } = firstRun();

    expect(
      await confirm({ editorIds: ['claude', 'cursor', 'claude-desktop'], pathInstall: false }),
    ).toEqual({ ok: true });

    const cursorConfig = JSON.parse(
      readFileSync(EDITOR_TARGETS.cursor.configPath('', home), 'utf8'),
    );
    expect(Object.keys(cursorConfig.mcpServers)).toEqual(['openknowledge-cloud']);
    expect(readExistingMcpEntry(EDITOR_TARGETS.claude, '', home)).not.toBeNull();
    expect(existsSync(claudeDesktopConfig)).toBe(false);
    expect(readMcpStatusMarker(home)).toMatchObject({
      configured: true,
      editors: ['claude', 'cursor'],
    });
  });

  test('a Finish whose Cursor config cannot be written keeps the Claude entry, leaves no marker and can be retried', async () => {
    const cursorConfig = EDITOR_TARGETS.cursor.configPath('', home);
    const { confirm } = firstRun();
    rmSync(dirname(cursorConfig), { recursive: true });
    writeFileSync(dirname(cursorConfig), 'occupied');

    const result = await confirm({ editorIds: ['claude', 'cursor'], pathInstall: false });

    expect(result).toMatchObject({ ok: false, notSetUp: ['cursor'] });
    expect(result.error).toContain(cursorConfig);
    expect(readExistingMcpEntry(userMcpTarget('claude', 'cloud'), '', home)).not.toBeNull();
    expect(readFileSync(dirname(cursorConfig), 'utf8')).toBe('occupied');
    expect(readMcpStatusMarker(home)).toBeNull();

    rmSync(dirname(cursorConfig));
    mkdirSync(dirname(cursorConfig));
    expect(await confirm({ editorIds: ['claude', 'cursor'], pathInstall: false })).toEqual({
      ok: true,
    });
    expect(readExistingMcpEntry(userMcpTarget('cursor', 'cloud'), '', home)).not.toBeNull();
    expect(readMcpStatusMarker(home)).toMatchObject({
      configured: true,
      editors: ['claude', 'cursor'],
    });
  });

  test('a PATH block that fails in one rc file leaves no marker, keeps what was written and names the PATH', async () => {
    mkdirSync(join(home, '.zprofile'));
    const { confirm } = firstRun();

    const result = await confirm({ editorIds: ['cursor'], pathInstall: true });

    expect(result).toMatchObject({ ok: false, notSetUp: ['terminal-command'] });
    expect(result.error).toContain('.zprofile');
    expect(readMcpStatusMarker(home)).toBeNull();
    expect(readFileSync(join(home, '.zshrc'), 'utf8')).toContain(
      '# >>> openknowledge cloud cli >>>',
    );
    expect(readExistingMcpEntry(EDITOR_TARGETS.cursor, '', home)).not.toBeNull();
  });

  test('Finish logs which machine pieces were chosen and nothing else', async () => {
    const events: Array<Record<string, unknown>> = [];
    const { confirm } = firstRun(events);

    await confirm({ editorIds: ['cursor'], pathInstall: false, skills: ['discovery'] });

    expect(events.filter((e) => e.event === 'first_run.finished')).toEqual([
      {
        event: 'first_run.finished',
        severity: 'info',
        terminal: false,
        discovery: true,
        globalMcp: true,
      },
    ]);
  });

  test('with no terminal row to answer, Finish logs the terminal command off', async () => {
    const events: Array<Record<string, unknown>> = [];
    const { confirm } = firstRun(events);

    await confirm({ editorIds: ['cursor'] });

    expect(events.filter((e) => e.event === 'first_run.finished')).toEqual([
      {
        event: 'first_run.finished',
        severity: 'info',
        terminal: false,
        discovery: false,
        globalMcp: true,
      },
    ]);
  });

  test('the default Finish logs the terminal command on and the rest off', async () => {
    const events: Array<Record<string, unknown>> = [];
    const { confirm } = firstRun(events);

    await confirm({ editorIds: [], pathInstall: true });

    expect(events.filter((e) => e.event === 'first_run.finished')).toEqual([
      {
        event: 'first_run.finished',
        severity: 'info',
        terminal: true,
        discovery: false,
        globalMcp: false,
      },
    ]);
  });
});

describe('Cloud first run, once per version of it', () => {
  test('a marker the old first run wrote brings the new first run back once', async () => {
    writeMcpStatusMarker(home, {
      configured: true,
      configuredAt: '2026-09-01T00:00:00.000Z',
      editors: ['claude'],
    });

    const upgraded = firstRun();
    expect(upgraded.shown).toEqual([expect.objectContaining({ origin: 'first-run' })]);
    expect(await upgraded.skip()).toEqual({ ok: true });

    const nextLaunch = firstRun();
    expect(nextLaunch.armed).toBe(false);
    expect(nextLaunch.shown).toEqual([]);
  });

  test('after Finish the first run does not show again', async () => {
    const first = firstRun();
    expect(first.shown).toHaveLength(1);
    expect(await first.confirm({ editorIds: [], pathInstall: true })).toEqual({ ok: true });

    const nextLaunch = firstRun();
    expect(nextLaunch.armed).toBe(false);
    expect(nextLaunch.shown).toEqual([]);
  });

  test('a command link with no rc block offers the terminal command and writes nothing until Finish', async () => {
    await pathInstallSurface().applyConsent('granted');
    removePathShimFromRcFiles({
      home,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
      logger: SILENT,
    });
    const markerPath = pathInstallMarkerPath(home, 'darwin', {});
    const { consent: _withdrawn, ...undecided } = JSON.parse(readFileSync(markerPath, 'utf8'));
    nodeFs.writeFileSync(markerPath, JSON.stringify(undecided));
    expect(existsSync(join(home, '.openknowledge-cloud', 'bin', 'openknowledge-cloud'))).toBe(true);
    const before = fileSnapshot(home);

    const run = firstRun();

    expect(run.shown).toEqual([
      expect.objectContaining({
        pathInstall: expect.objectContaining({ shellDetected: true, alreadyInstalled: false }),
      }),
    ]);
    expect(changedFiles(before, fileSnapshot(home))).toEqual([]);
    expect(await run.confirm({ editorIds: [], pathInstall: true })).toEqual({ ok: true });
    expect(readFileSync(join(home, '.zprofile'), 'utf8')).toContain(
      '# >>> openknowledge cloud cli >>>',
    );
  });
});

test('Skip emits a distinct first-run completion without adoption', async () => {
  const events: Array<Record<string, unknown>> = [];
  const { skip } = firstRun(events);
  expect(await skip()).toEqual({ ok: true });
  expect(events.filter((event) => event.event === 'first_run.finished')).toEqual([
    {
      event: 'first_run.finished',
      severity: 'info',
      outcome: 'skipped',
      terminal: false,
      discovery: false,
      globalMcp: false,
    },
  ]);
});
