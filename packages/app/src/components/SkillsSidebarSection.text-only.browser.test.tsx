import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { toast } from '@/lib/toast';
import { localApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  type BrainStandIn,
  brainSkill,
  refuse,
  serveBrain,
  skillRecord,
} from '@/test-utils/brain-stand-in.test-helper';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { type ResolvedNavigationTarget, skillFileNavigationTarget } from './navigation-targets';

type Decoration = { text?: string; title?: string } | null;
interface CapturedTree {
  paths: readonly string[];
  onSelectionChange: (selected: readonly string[]) => void;
  renderRowDecoration: (context: { item: { path: string } }) => Decoration;
  initialSelectedPaths?: readonly string[];
}

let tree: CapturedTree | null = null;
let previewTabsEnabled = true;
const dispositions: (string | undefined)[] = [];
let contextMenuPath = 'Brain/';
let activeTarget: ResolvedNavigationTarget | null = null;
let openTabs: string[] = [];
const opened: {
  kind: string;
  scope?: string;
  name?: string;
  path?: string;
  flavor?: string;
  target?: string;
  host?: string;
}[] = [];

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));
vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: (options: Parameters<typeof actual.useFileTree>[0] & CapturedTree) => {
      useEffect(() => {
        tree = options;
      });
      return actual.useFileTree(options);
    },
  };
});
vi.doMock('@/components/OkFileTree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/OkFileTree')>();
  return {
    ...actual,
    OkFileTree: ({
      renderContextMenu,
    }: {
      renderContextMenu: (
        item: { path: string },
        context: { close: (options: { restoreFocus: boolean }) => void },
      ) => ReactNode;
    }) => <div>{renderContextMenu({ path: contextMenuPath }, { close: () => {} })}</div>,
  };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      openTarget: (target: (typeof opened)[number], options?: { disposition?: string }) => {
        opened.push(target);
        dispositions.push(options?.disposition);
      },
      activePath: null,
      activeTarget,
      openTabs,
      activateTab: () => {},
    }),
  };
});
vi.doMock('@/components/skill-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/skill-actions')>();
  return {
    ...actual,
    useSkillActions: () => ({ dialogs: null }),
    SkillContextMenuItems: () => null,
    SkillFileContextMenuItems: () => null,
    SkillManagedContextMenuItems: () => null,
    SkillRevealMenuItem: () => null,
  };
});
vi.doMock('@/components/ExploreSkills', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ExploreSkills')>();
  return {
    ...actual,
    ExploreSkills: () => <div data-testid="explore-skills" />,
  };
});

const { switchBrainScope } = await import('@/lib/brain-scope');
const { deviceSkill, serveDeviceSkills } = await import('@/lib/device-skills.test-helper');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { setServerSkillMoves } = await import('@/lib/server-skill-moves');
const { SkillsSidebarSection } = await import('./SkillsSidebarSection');
const { hashFromStudioPath } = await import('@/lib/doc-hash');
const { skillFileTabId } = await import('@/editor/editor-tabs');

const skills: SkillsListEntry[] = [
  {
    name: 'pdf',
    description: 'Read PDFs.',
    scope: 'project',
    path: '.claude/skills/pdf/SKILL.md',
    installed: true,
    hosts: ['claude'],
    hubOffered: true,
  },
  {
    name: 'odd',
    scope: 'project',
    path: '.claude/skills/odd/SKILL.md',
    installed: true,
    hosts: ['claude'],
    hubOffered: true,
    unservableReason: 'name_mismatch',
  },
  {
    name: 'later',
    scope: 'project',
    path: '.claude/skills/later/SKILL.md',
    installed: true,
    hosts: ['claude'],
    hubOffered: true,
    unservableReason: 'a-reason-from-a-newer-server' as never,
  },
  {
    name: 'invalid-meta',
    scope: 'project',
    path: '.claude/skills/invalid-meta/SKILL.md',
    installed: true,
    hosts: ['claude'],
    hubOffered: true,
    unservableReason: 'metadata_invalid',
  },
];

let brain: BrainStandIn;
let brainListNumber = 0;
let pdfReference: string;

beforeEach(() => {
  pdfReference = `references/list-${++brainListNumber}.md`;
});

const listing = (...rows: SkillsListEntry[]) => rows.map(skillRecord);

function brainSkillsForCase(): SkillsListEntry[] {
  return skills.map((skill) =>
    skill.name === 'pdf' ? { ...skill, filePaths: [pdfReference] } : skill,
  );
}

async function renderDock() {
  setBrainRuntime(true);
  render(
    <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': previewTabsEnabled }}>
      <SkillsSidebarSection dockExpanded />
    </PersonalSettingsTestProvider>,
  );
  await waitFor(() => expect(tree?.paths).toContain(`Brain/pdf/${pdfReference}`));
  return tree as CapturedTree;
}

describe('Skills dock on the text-only runtime', () => {
  beforeEach(() => {
    tree = null;
    previewTabsEnabled = true;
    dispositions.length = 0;
    contextMenuPath = 'Brain/';
    brain = serveBrain(listing(...brainSkillsForCase()));
  });

  afterEach(() => {
    cleanup();
    switchBrainScope({ brainPath: null });
    setBrainRuntime(false);
  });

  test('the Brain row menu creates and explores skills but offers no upload', async () => {
    await renderDock();
    expect(screen.queryByRole('menuitem', { name: 'New skill' })).not.toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Explore skills' })).not.toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Upload skill' })).toBeNull();
  });

  test('a New skill the server refuses to save keeps the dialog open with what was typed', async () => {
    brain.answer('brains.skills.replace', () => refuse('STORAGE_FULL', 'Disk is full'));
    const notices = vi.spyOn(toast, 'show');
    onTestFinished(() => {
      notices.mockRestore();
      toast.clearAll();
    });
    await renderDock();

    fireEvent.click(screen.getByRole('menuitem', { name: 'New skill' }));
    const dialog = screen.getByRole('dialog', { name: 'New skill' });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'drafted' } });
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Typed by hand.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() =>
      expect(notices).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' })),
    );
    expect(brain.sent('brains.skills.replace')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'New skill' })).toBe(dialog);
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('drafted');
    expect(screen.getByLabelText<HTMLTextAreaElement>('Description').value).toBe('Typed by hand.');
  });

  test('a New skill the server saves closes the dialog', async () => {
    brain.answer('brains.skills.replace', () => brainSkill('drafted'));
    await renderDock();

    fireEvent.click(screen.getByRole('menuitem', { name: 'New skill' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'drafted' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New skill' })).toBeNull());
    expect(brain.sent('brains.skills.replace')).toHaveLength(1);
    expect(opened.at(-1)).toMatchObject({ target: '.agents/skills/drafted/SKILL.md' });
  });

  test('the installed OpenKnowledge skill opens as the read-only built-in preview of the brain copy', async () => {
    const behavior: SkillsListEntry = {
      name: 'openknowledge',
      description: 'How to use OpenKnowledge.',
      scope: 'project',
      path: '.claude/skills/openknowledge/SKILL.md',
      installed: true,
      hosts: ['claude'],
      hubOffered: true,
      managed: true,
    };
    brain.answerSkills(listing(...brainSkillsForCase(), behavior));
    await renderDock();
    await waitFor(() => expect(tree?.paths).toContain('Brain/openknowledge/SKILL.md'));

    opened.length = 0;
    act(() => tree?.onSelectionChange(['Brain/openknowledge/SKILL.md']));

    expect(opened.at(-1)).toMatchObject({
      kind: 'skill-preview',
      flavor: 'builtin',
      source: '.claude/skills/openknowledge',
      name: 'openknowledge',
      level: 'project',
    });
  });

  test.each([true, false])('opens a skill file with preview tabs set to %s', async (enabled) => {
    previewTabsEnabled = enabled;
    await renderDock();
    act(() => tree?.onSelectionChange(['Brain/pdf/SKILL.md']));
    await waitFor(() => expect(dispositions.at(-1)).toBe(enabled ? 'preview' : 'permanent'));
  });

  test("a skill's SKILL.md opens at its Studio address and its other files at their file address", async () => {
    window.history.replaceState(null, '', window.location.pathname);
    await renderDock();
    opened.length = 0;

    act(() => tree?.onSelectionChange(['Brain/pdf/SKILL.md']));
    await waitFor(() =>
      expect(window.location.hash).toBe(hashFromStudioPath('.claude/skills/pdf/SKILL.md')),
    );
    expect(opened.at(-1)).toMatchObject({
      kind: 'doc',
      documentPath: '.claude/skills/pdf/SKILL.md',
      view: 'studio',
    });

    const reference = `.claude/skills/pdf/${pdfReference}`;
    publishListedDocuments([reference]);
    onTestFinished(() => __resetPageListCacheForTests());
    act(() => tree?.onSelectionChange([`Brain/pdf/${pdfReference}`]));
    await waitFor(() => expect(window.location.hash).toBe(`#/.claude/skills/pdf/${pdfReference}`));
    expect(opened.at(-1)).toEqual({ kind: 'doc', target: reference, documentPath: reference });
    window.history.replaceState(null, '', window.location.pathname);
  });

  test('a skill that will not reach agents over MCP carries a badge naming why, even for a reason this version does not know; a servable one carries none', async () => {
    const { paths, renderRowDecoration } = await renderDock();
    const badge = renderRowDecoration({ item: { path: 'Brain/odd/' } });
    expect(badge?.text).toBe('Not on MCP');
    expect(badge?.title).toContain('the folder name differs from the name in SKILL.md');
    expect(renderRowDecoration({ item: { path: 'Brain/pdf/' } })).toBeNull();
    expect(renderRowDecoration({ item: { path: 'Brain/invalid-meta/' } })?.title).toContain(
      'metadata must map text keys to text values',
    );
    expect(paths.some((p) => p.startsWith('Brain/later'))).toBe(true);
    expect(renderRowDecoration({ item: { path: 'Brain/later/' } })).toEqual({
      text: 'Not on MCP',
      title: "Agents connected over MCP don't get this skill.",
    });
  });
});

const machineGlobal = deviceSkill('notes', {
  description: 'Take notes.',
  path: '.claude/skills/notes/SKILL.md',
  hosts: ['claude'],
});

const machineDetected = {
  name: 'handy',
  description: 'Handy.',
  path: '/home/u/.codex/skills/handy',
  hosts: ['codex'],
  filePaths: ['SKILL.md', 'references/notes.md'],
  plugin: null,
  outsideBrain: true,
};

function onStoreBrain({ serverSkillMoves }: { serverSkillMoves: boolean }): LocalEndpointStandIn {
  setServerSkillMoves(serverSkillMoves);
  const endpoint = serveDeviceSkills([machineGlobal]);
  endpoint.answerLocal('device.detectedSkills.list', () => ({
    items: [machineDetected],
    nextCursor: null,
  }));
  return endpoint;
}

describe('Skills dock on a store brain beside this machine', () => {
  let endpoint: LocalEndpointStandIn;
  let editableDoc = '__extskill__/handy';
  let editRefusal: string | null = null;
  const localRequests: string[] = [];

  beforeEach(() => {
    tree = null;
    previewTabsEnabled = true;
    dispositions.length = 0;
    contextMenuPath = 'Global/';
    editableDoc = '__extskill__/handy';
    editRefusal = null;
    localRequests.length = 0;
    endpoint = onStoreBrain({ serverSkillMoves: true });
    brain = serveBrain(listing(...brainSkillsForCase()));
    const beneath = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = localApiRoute(input);
      if (route === null) return beneath(input, init);
      localRequests.push(route);
      if (route !== 'skills/open-external') return Response.json({ items: [], nextCursor: null });
      if (editRefusal !== null) return refuse('EXCLUDED_FROM_BRAIN', editRefusal);
      return Response.json(
        editableDoc.startsWith('__extskill__/')
          ? { path: '/Users/pat/.claude/skills/handy/SKILL.md', id: null }
          : { path: editableDoc, id: 'doc_01m84fxabffy585zndgfaen1a8' },
      );
    });
  });

  afterEach(() => {
    cleanup();
    switchBrainScope({ brainPath: null });
    setServerSkillMoves(false);
    setBrainRuntime(false);
  });

  test("lists this machine's global and detected skills beside the brain's", async () => {
    await renderDock();
    await waitFor(() => {
      expect(tree?.paths.some((p) => p.startsWith('Global/notes'))).toBe(true);
      expect(tree?.paths.some((p) => p.startsWith('Global/handy'))).toBe(true);
    });
    const asked = endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`);
    expect(asked).toContain('GET /v1/local/device/skills');
    expect(asked).toContain('GET /v1/local/device/detected-skills');
  });

  test('New skill keeps the draft when another writer claimed the Global name after listing', async () => {
    const writes: unknown[] = [];
    endpoint.answerLocal('device.skills.replace', async (request) => {
      writes.push(await request.json());
      return refuse('DOCUMENT_ALREADY_EXISTS', 'Taken');
    });
    const notices = vi.spyOn(toast, 'show');
    onTestFinished(() => {
      notices.mockRestore();
      toast.clearAll();
    });
    await renderDock();
    await waitFor(() => expect(tree?.paths).toContain('Global/notes/SKILL.md'));
    opened.length = 0;
    fireEvent.click(screen.getByRole('menuitem', { name: 'New skill' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'drafted' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() =>
      expect(notices.mock.calls.map(([notice]) => renderedMessageText(notice.title))).toContain(
        'A skill named drafted already exists here',
      ),
    );
    expect(writes).toEqual([expect.objectContaining({ createOnly: true, body: '' })]);
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('drafted');
    expect(opened).toEqual([]);
  });

  test('a global skill opens over HTTP in a tab that names its one copy', async () => {
    await renderDock();
    await waitFor(() => expect(tree?.paths).toContain('Global/notes/SKILL.md'));
    opened.length = 0;
    act(() => tree?.onSelectionChange(['Global/notes/SKILL.md']));
    expect(opened.at(-1)).toMatchObject({
      kind: 'skill-file',
      scope: 'global',
      name: 'notes',
      path: 'SKILL.md',
      host: 'claude',
    });
  });

  test.each([
    ['one of its tools', { host: 'claude' }],
    ['a tab that names no tool', {}],
  ])(
    'a global skill already open in %s goes back to that tab when another tool gets the same copy',
    async (_, tab) => {
      endpoint.answerLocal('device.skills.list', () => ({
        items: [deviceSkill('notes', { hosts: ['agents', 'claude'] })],
        etag: null,
        hostAliases: {},
        nextCursor: null,
      }));
      openTabs = [skillFileTabId({ scope: 'global', name: 'notes', path: 'SKILL.md', ...tab })];
      onTestFinished(() => {
        openTabs = [];
      });
      await renderDock();
      await waitFor(() => expect(tree?.paths).toContain('Global/notes/SKILL.md'));
      opened.length = 0;
      act(() => tree?.onSelectionChange(['Global/notes/SKILL.md']));
      expect(opened.at(-1)).toMatchObject({ kind: 'skill-file', name: 'notes' });
      expect(opened.at(-1)?.host).toBe('host' in tab ? tab.host : undefined);
    },
  );

  test('the second copy of a forked global skill opens as a read-only preview of that copy', async () => {
    const fork = '.codex/skills/shared/SKILL.md';
    endpoint.answerLocal('device.skills.list', () => ({
      items: [deviceSkill('shared', { forks: [{ host: 'codex', path: fork, description: null }] })],
      etag: null,
      hostAliases: {},
      nextCursor: null,
    }));
    await renderDock();
    await waitFor(() =>
      expect(tree?.paths.filter((p) => p.startsWith('Global/shared'))).toEqual([
        'Global/shared (.agents)/SKILL.md',
        'Global/shared (codex)/SKILL.md',
      ]),
    );

    opened.length = 0;
    act(() => tree?.onSelectionChange(['Global/shared (codex)/SKILL.md']));
    expect(opened).toEqual([
      expect.objectContaining({
        kind: 'skill-preview',
        flavor: 'detected',
        source: fork,
        name: 'shared',
        subtitle: 'codex',
        level: 'global',
      }),
    ]);

    opened.length = 0;
    act(() => tree?.onSelectionChange(['Global/shared (.agents)/SKILL.md']));
    expect(opened).toEqual([
      expect.objectContaining({ kind: 'skill-file', scope: 'global', name: 'shared' }),
    ]);
  });

  const previewOf = (
    host: string,
    flavor: 'detected' | 'builtin' = 'detected',
  ): ResolvedNavigationTarget => {
    const source = `.${host || 'agents'}/skills/shared/SKILL.md`;
    return {
      kind: 'skill-preview',
      target: `${flavor}/${source}/shared`,
      flavor,
      source,
      name: 'shared',
      subtitle: host,
      level: 'global',
    };
  };
  const fileOf = (host?: string) =>
    skillFileNavigationTarget({ scope: 'global', name: 'shared', path: 'SKILL.md', host });

  test.each([
    { open: 'an address that names no copy', target: fileOf(), marked: ['.agents'] },
    { open: 'the listed copy', target: fileOf('agents'), marked: ['.agents'] },
    { open: 'the address of another copy', target: fileOf('claude'), marked: ['claude'] },
    { open: 'the preview of another copy', target: previewOf('claude'), marked: ['claude'] },
    { open: 'a built-in skill', target: previewOf('', 'builtin'), marked: ['.agents'] },
    { open: 'a copy that no row names', target: fileOf('cursor'), marked: [] },
  ])(
    'with $open open, only its own row is marked and another copy opens on a click',
    async ({ target, marked }) => {
      const other = 'codex';
      activeTarget = target;
      onTestFinished(() => {
        activeTarget = null;
      });
      endpoint.answerLocal('device.skills.list', () => ({
        items: [
          deviceSkill('shared', {
            forks: ['claude', 'codex'].map((host) => ({
              host,
              path: `.${host}/skills/shared/SKILL.md`,
              description: null,
            })),
          }),
        ],
        etag: null,
        hostAliases: {},
        nextCursor: null,
      }));
      await renderDock();
      await waitFor(() => expect(tree?.paths).toContain('Global/shared (codex)/SKILL.md'));
      expect(tree?.initialSelectedPaths ?? []).toEqual(
        marked.map((row) => `Global/shared (${row})/SKILL.md`),
      );

      opened.length = 0;
      act(() => tree?.onSelectionChange([`Global/shared (${other})/SKILL.md`]));
      expect(opened).toEqual([expect.objectContaining({ kind: 'skill-preview', subtitle: other })]);
    },
  );

  test('a detected skill opens for editing on the folder host that serves this machine', async () => {
    await renderDock();
    await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
    opened.length = 0;
    act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
    await waitFor(() =>
      expect(opened.at(-1)).toMatchObject({ kind: 'doc', target: '__extskill__/handy' }),
    );
    expect(localRequests).toContain('skills/open-external');
    expect(opened.some((target) => target.kind === 'skill-preview')).toBe(false);
  });

  test("a detected skill inside the brain opens the brain's own documents", async () => {
    editableDoc = 'tools/handy/SKILL.md';
    await renderDock();
    await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
    opened.length = 0;

    act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
    await waitFor(() =>
      expect(opened.at(-1)).toMatchObject({ kind: 'doc', target: 'tools/handy/SKILL.md' }),
    );
    await waitFor(() => expect(tree?.paths).toContain('Global/handy/references/notes.md'));
    act(() => tree?.onSelectionChange(['Global/handy/references/notes.md']));
    await waitFor(() =>
      expect(opened.at(-1)).toMatchObject({
        kind: 'doc',
        target: 'tools/handy/references/notes.md',
      }),
    );
  });

  test('a detected skill whose SKILL.md is the brain root opens root-level sub-files', async () => {
    editableDoc = 'SKILL.md';
    await renderDock();
    await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
    opened.length = 0;

    act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
    await waitFor(() => expect(opened.at(-1)).toMatchObject({ kind: 'doc', target: 'SKILL.md' }));
    await waitFor(() => expect(tree?.paths).toContain('Global/handy/references/notes.md'));
    act(() => tree?.onSelectionChange(['Global/handy/references/notes.md']));
    await waitFor(() =>
      expect(opened.at(-1)).toMatchObject({ kind: 'doc', target: 'references/notes.md' }),
    );
  });

  test('a detected skill the brain excludes opens as a preview and says why', async () => {
    editRefusal =
      "This skill is inside the brain, but the brain's ignore rules leave its SKILL.md out.";
    const notices = vi.spyOn(toast, 'show');
    onTestFinished(() => {
      notices.mockRestore();
      toast.clearAll();
    });
    await renderDock();
    await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
    opened.length = 0;

    act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
    await waitFor(() =>
      expect(opened.at(-1)).toMatchObject({ kind: 'skill-preview', flavor: 'detected' }),
    );
    expect(opened.some((target) => target.kind === 'doc')).toBe(false);
    expect(notices).toHaveBeenCalledWith(
      expect.objectContaining({ tone: 'info', title: editRefusal }),
    );
  });
  test('a detected skill opens as a preview where the server moves no skills', async () => {
    setServerSkillMoves(false);
    await renderDock();
    await waitFor(() => expect(tree?.paths).toContain('Global/handy/SKILL.md'));
    opened.length = 0;
    act(() => tree?.onSelectionChange(['Global/handy/SKILL.md']));
    expect(opened.at(-1)).toMatchObject({ kind: 'skill-preview', flavor: 'detected' });
    expect(localRequests).not.toContain('skills/open-external');
  });

  test('the Global row menu offers an upload', async () => {
    await renderDock();
    expect(screen.queryByRole('menuitem', { name: 'Upload skill' })).not.toBeNull();
  });
});
