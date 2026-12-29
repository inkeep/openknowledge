import { DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { whenSkillsListContains } from '@/hooks/use-skills';
import { enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { setServerSkillMoves } from '@/lib/server-skill-moves';
import { toast } from '@/lib/toast';
import {
  brainApiQuery,
  brainApiRoute,
  localApiRoute,
} from '@/test-utils/brain-api-fetch.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { pressPointerOn } from '../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const editor = vi.hoisted(() => ({ openPath: null as string | null, closed: [] as string[] }));

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    openTarget: () => {},
    activateTab: () => {},
    getCommittedWorkspace: createEmptyEditorWorkspace,
    remapTabIds: () => {},
    closeTabs: (tabs: string[]) => editor.closed.push(...tabs),
    openTabs: editor.openPath === null ? [] : [editor.openPath],
    activePath: editor.openPath,
    activeTarget:
      editor.openPath === null
        ? null
        : { kind: 'doc', target: editor.openPath, documentPath: editor.openPath },
  }),
}));

const { SkillsSidebarDock } = await import('./SkillsSidebarDock');

type BrainSkill = PublicApiOutputs['brains']['skills']['list']['items'][number];

function brainSkill(name: string, fields: Partial<BrainSkill> = {}): BrainSkill {
  return {
    name,
    path: `.agents/skills/${name}/SKILL.md`,
    hosts: ['agents'],
    description: null,
    symlinkedHosts: [],
    forks: [],
    filePaths: [],
    size: null,
    unservableReason: null,
    managed: false,
    origin: null,
    modified: false,
    revertable: false,
    plugin: null,
    ...fields,
  };
}

const pluginSkill = (name: string) => ({
  name,
  description: null,
  path: `/plugins/kit/skills/${name}`,
  hosts: ['claude'],
  filePaths: ['SKILL.md'],
  plugin: { name: 'kit', marketplace: 'market', provider: 'claude', url: null },
  outsideBrain: true,
});

const server = {
  brain: [] as BrainSkill[],
  global: [] as string[],
  moves: [] as unknown[],
  deletes: [] as string[],
  refusesMoves: false,
};

function moveRefusal(name: string): Response {
  return Response.json(
    {
      code: 'DOCUMENT_ALREADY_EXISTS',
      message: `A global skill named "${name}" already exists.`,
      data: {
        droppedLocations: [],
        moveState: 'nothing_written',
        retentionLedger: 'occupant_unverifiable',
      },
    },
    { status: 409 },
  );
}

async function answerMove(request: Request): Promise<Response> {
  const move = (await request.json()) as { name: string };
  server.moves.push(move);
  if (server.refusesMoves) return moveRefusal(move.name);
  server.brain = server.brain.filter(({ name }) => name !== move.name);
  server.global.push(move.name);
  return Response.json({ path: null, droppedLocations: [], warnings: [] });
}

function answerDelete(name: string): Response {
  server.deletes.push(name);
  server.brain = server.brain.filter((skill) => skill.name !== name);
  return Response.json({ existed: true, skill: null });
}

function showBrain(id: string) {
  enterBrain({
    brain: { host: 'device', brainId: DeviceBrainIdSchema.parse(id) },
    server: location.origin,
  });
  setBrainRuntime(true);
  setServerSkillMoves(true);
}

beforeEach(() => {
  Object.assign(server, { brain: [], global: [], moves: [], deletes: [], refusesMoves: false });
  Object.assign(editor, { openPath: null, closed: [] });
  const previous = getBrainScope();
  onTestFinished(() => switchBrainScope(previous));
  showBrain('5c2e8a41-7d3b-4f6a-9e1c-2b8d4f6a0c3e');
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.list', () => ({
    items: server.global.map((name) => deviceSkill(name)),
    nextCursor: null,
    etag: null,
    hostAliases: {},
  }));
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const route = brainApiRoute(input);
    if (route === 'skills' && request.method === 'GET')
      return Response.json({ items: server.brain, nextCursor: null, etag: null, hostAliases: {} });
    if (route === 'folders/lookup')
      return Response.json({
        id: generateResourceId('folder'),
        path: brainApiQuery(input).get('path'),
      });
    const named = /^skills\/([^/]+)$/.exec(route ?? '')?.[1];
    if (named !== undefined)
      return request.method === 'DELETE'
        ? answerDelete(named)
        : Response.json(server.brain.find(({ name }) => name === named));
    if (localApiRoute(input) === 'skills/move-scope') return answerMove(request);
    if (localApiRoute(input) === 'detected-skills')
      return Response.json({
        items: [pluginSkill('plug-one'), pluginSkill('plug-two')],
        nextCursor: null,
      });
    return beneath(input, init);
  });
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.unstubAllGlobals();
  setServerSkillMoves(false);
  setBrainRuntime(false);
  localStorage.removeItem('ok-skills-dock-expanded-v1');
});

const rows = () =>
  document.querySelector('file-tree-container')?.shadowRoot ??
  expect.unreachable('the skills tree did not mount');

const row = (path: string) => rows().querySelector<HTMLElement>(`[data-item-path="${path}"]`);

const selected = () =>
  [...rows().querySelectorAll('[data-item-type="folder"][data-item-selected="true"]')].map((each) =>
    each.getAttribute('data-item-path'),
  );

async function shown(path: string): Promise<HTMLElement> {
  await expect.poll(() => row(path)).not.toBeNull();
  return row(path) ?? expect.unreachable(`no row for ${path}`);
}

async function openSkillsOf(names: readonly string[], lastRow: string): Promise<void> {
  server.brain.push(...names.map((name) => brainSkill(name)));
  server.brain.sort((a, b) => (a.name < b.name ? -1 : 1));
  renderWithI18n(
    <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': true }}>
      <BaseToaster />
      <SkillsSidebarDock filesOpen={false} />
    </PersonalSettingsTestProvider>,
  );
  await page.getByRole('button', { name: 'Skills Studio' }).click();
  await shown(lastRow);
}

const notices = page.getByRole('region', { name: 'Notifications', exact: true });

test('a selection grown with Shift through read-only plugin skills moves to Global by drag, without the skills that cannot move', async () => {
  server.brain.push(
    brainSkill('openknowledge', { managed: true, path: '.claude/skills/openknowledge/SKILL.md' }),
  );
  await openSkillsOf(['alpha', 'beta', 'gamma'], 'Brain/kit/');
  await userEvent.click(await shown('Brain/kit/'));
  await shown('Brain/kit/plug-two/');

  await userEvent.click(await shown('Brain/alpha/'));
  await userEvent.click(await shown('Brain/gamma/'), { modifiers: ['Shift'] });
  await expect.poll(selected).toEqual(['Brain/alpha/', 'Brain/beta/', 'Brain/gamma/']);

  const typed = ['Brain/alpha/', 'Brain/beta/', 'Brain/gamma/'];
  for (const [key, readOnly] of [
    ['ArrowDown', ['Brain/openknowledge/']],
    ['ArrowDown', ['Brain/openknowledge/', 'Brain/kit/plug-one/']],
    ['ArrowDown', ['Brain/openknowledge/', 'Brain/kit/plug-one/', 'Brain/kit/plug-two/']],
    ['ArrowUp', ['Brain/openknowledge/', 'Brain/kit/plug-one/']],
  ] as const) {
    await userEvent.keyboard(`{Shift>}{${key}}{/Shift}`);
    await expect.poll(selected).toEqual([...typed, ...readOnly]);
  }

  await userEvent.click(await shown('Brain/beta/'), { modifiers: ['ControlOrMeta'] });
  await expect
    .poll(selected)
    .toEqual(['Brain/alpha/', 'Brain/gamma/', 'Brain/openknowledge/', 'Brain/kit/plug-one/']);

  await userEvent.dragAndDrop(await shown('Brain/alpha/'), await shown('Global/'));

  await shown('Global/alpha/');
  await shown('Global/gamma/');
  expect(server.moves).toEqual([
    { name: 'alpha', fromScope: 'brain', toScope: 'global' },
    { name: 'gamma', fromScope: 'brain', toScope: 'global' },
  ]);
  await expect.poll(() => row('Brain/alpha/')).toBeNull();
  expect(row('Brain/beta/')).not.toBeNull();
  expect(row('Brain/gamma/')).toBeNull();
  await expect.poll(selected).toEqual([]);
});

test('a move that fails for every selected skill says so once, naming each, and a retry that works takes that away', async () => {
  await openSkillsOf(['alpha', 'beta'], 'Brain/beta/');
  const dragBoth = async () => {
    await userEvent.click(await shown('Brain/alpha/'), { modifiers: ['ControlOrMeta'] });
    await userEvent.click(await shown('Brain/beta/'), { modifiers: ['ControlOrMeta'] });
    await expect.poll(selected).toEqual(['Brain/alpha/', 'Brain/beta/']);
    await userEvent.dragAndDrop(await shown('Brain/alpha/'), await shown('Global/'));
  };
  const summary = notices.getByRole('dialog', { name: 'Moved 0 of 2 skills to Global' });

  server.refusesMoves = true;
  await dragBoth();

  await expect.element(summary).toHaveAccessibleDescription(/alpha, beta/);
  await expect.element(summary).toHaveAccessibleDescription(/compare|don't delete/i);
  expect(notices.getByText(/^Moved 2/).query()).toBeNull();
  await shown('Brain/alpha/');
  await shown('Brain/beta/');
  expect(server.moves).toHaveLength(2);

  server.refusesMoves = false;
  await dragBoth();

  await expect
    .element(notices.getByRole('dialog', { name: 'Moved 2 skills to Global' }))
    .toBeVisible();
  await expect.element(summary).not.toBeInTheDocument();
});

test('the Delete key removes every selected skill after asking, the open one too', async () => {
  editor.openPath = '.agents/skills/alpha/SKILL.md';
  await openSkillsOf(['alpha', 'beta', 'gamma', 'kept'], 'Brain/kept/');
  for (const name of ['alpha', 'beta', 'gamma'])
    await userEvent.click(await shown(`Brain/${name}/`), { modifiers: ['ControlOrMeta'] });
  await expect.poll(selected).toEqual(['Brain/alpha/', 'Brain/beta/', 'Brain/gamma/']);

  await userEvent.keyboard('{Delete}');
  const dialog = page.getByRole('alertdialog', { name: 'Delete 3 skills' });
  await expect.element(dialog).toMatchTextContent(/alpha, beta, gamma/);
  expect(server.deletes).toEqual([]);
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();

  for (const name of ['alpha', 'beta', 'gamma'])
    await expect.poll(() => row(`Brain/${name}/`)).toBeNull();
  expect(row('Brain/kept/')).not.toBeNull();
  expect(server.deletes).toEqual(['alpha', 'beta', 'gamma']);
  expect(server.brain.map(({ name }) => name)).toEqual(['kept']);
  expect(editor.closed).toEqual(['.agents/skills/alpha/SKILL.md']);
});

async function switchSkillsBrain() {
  switchBrainScope({ brainPath: null });
  showBrain('0195ca00-0000-7000-8000-000000000010');
  localStorage.removeItem('ok-skills-dock-expanded-v1');
  await whenSkillsListContains('project', 'gamma');
  await openSkillsOf([], 'Brain/gamma/');
}

test('a press in one brain cannot open the matching skill when another brain mounts', async () => {
  await openSkillsOf(['alpha', 'gamma'], 'Brain/gamma/');
  const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now());
  onTestFinished(() => clock.mockRestore());
  const release = await pressPointerOn(await shown('Brain/alpha/'));
  cleanup();
  await release();
  const before = location.hash;
  onTestFinished(() => history.replaceState(null, '', before || location.pathname));
  history.replaceState(null, '', '#/notes.md');
  await switchSkillsBrain();
  expect(location.hash).toBe('#/notes.md');
  await userEvent.click(await shown('Brain/alpha/'));
  await expect.poll(() => location.hash).toContain('alpha');
});

test('Shift and an arrow in another brain cannot extend an earlier selection', async () => {
  await openSkillsOf(['alpha', 'beta', 'delta', 'gamma'], 'Brain/gamma/');
  await userEvent.click(await shown('Brain/alpha/'), { modifiers: ['ControlOrMeta'] });
  await userEvent.click(await shown('Brain/beta/'), { modifiers: ['Shift'] });
  await expect.poll(selected).toEqual(['Brain/alpha/', 'Brain/beta/']);
  cleanup();
  await switchSkillsBrain();
  (await shown('Brain/gamma/')).focus();
  await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
  expect(selected().filter((path) => path !== 'Brain/gamma/')).toEqual([]);
});
