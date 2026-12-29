import { EditorView } from '@codemirror/view';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { readSkillList } from '@/lib/data/skill-lists';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { emitSkillsChanged } from '@/lib/documents-events';
import { __resetBrainRuntimeForTests, setBrainRuntime } from '@/lib/runtime-profile';
import { loadSkillFileText } from '@/lib/skills-api';
import { toast } from '@/lib/toast';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { advanceTime, useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillFileViewer } from './SkillFileViewer';
import { loadCodeHighlight } from './text-viewer-languages';

const SKILL_MD = '---\nname: pdf\ndescription: Fill PDFs.\n---\n# PDF\n';
const NO_BRAIN_SKILLS = {
  items: [],
  nextCursor: null,
  etag: null,
  hostAliases: {},
} satisfies PublicApiOutputs['brains']['skills']['list'];
const NOT_SAVED = 'Not saved. Your edits stay here until you click Save.';
const CHANGED_SINCE_OPENED =
  'This file changed since you opened it, so your edits were not saved. Copy them, then reload the latest version.';
const ANOTHER_COPY =
  'Another copy of this skill is in use now, so your edits were not saved. Copy them, then choose Resolve in the menu of the read-only copy to pick one.';
const STOPPED =
  'Changes made outside OpenKnowledge no longer show here. Reopen the file to try again.';

const save = page.getByRole('button', { name: 'Save' });
const notSaved = page.getByText(NOT_SAVED);
const stopped = page.getByText(STOPPED);

beforeEach(() => {
  setBrainRuntime(true);
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    brainApiRoute(input) === 'skills' && new Request(input, init).method === 'GET'
      ? Promise.resolve(Response.json(NO_BRAIN_SKILLS))
      : beneath(input, init),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  toast.clearAll();
  __resetBrainRuntimeForTests();
});

type Answer = Response | undefined | Promise<Response | undefined>;

function refuse(code: 'NOT_FOUND' | 'INTERNAL_SERVER_ERROR', message: string): Response {
  const { body, status, headers } = publicApiErrorEnvelope(code, message);
  return new Response(body, { status, headers });
}

function serveSkill(path: string, text: string) {
  let stored: string | null = text;
  let version = 0;
  let reads = 0;
  const saves: string[] = [];
  let answerRead: (read: number) => Answer = () => undefined;
  let answerSave: () => Answer = () => undefined;
  const endpoint = serveDeviceSkills();
  const file = (shown: string) => ({ path, text: shown, etag: `"sha256-${version}"` });
  endpoint.answerLocal('device.skills.files.get', async () => {
    reads += 1;
    return (
      (await answerRead(reads)) ??
      (stored === null ? refuse('NOT_FOUND', 'No such file.') : file(stored))
    );
  });
  endpoint.answerLocal('device.skills.files.replace', async (request) => {
    if (new URL(request.url).searchParams.get('path') !== path)
      return refuse('NOT_FOUND', 'No such file.');
    const { text: sent }: { text: string } = await request.json();
    const refusal = await answerSave();
    if (refusal !== undefined) return refusal;
    version += 1;
    stored = sent;
    saves.push(sent);
    return file(sent);
  });
  return {
    endpoint,
    saves,
    reads: () => reads,
    changeOutside: (next: string | null) => {
      version += 1;
      stored = next;
    },
    answerReads: (answer: typeof answerRead) => {
      answerRead = answer;
    },
    answerSaves: (answer: typeof answerSave) => {
      answerSave = answer;
    },
    async read() {
      const file = { scope: 'global', name: 'pdf', host: undefined, path } as const;
      expect(await loadSkillFileText(file)).toMatchObject({ ok: true });
    },
  };
}

function open(path: string, host?: string) {
  return renderWithI18n(
    <>
      <SkillFileViewer scope="global" name="pdf" path={path} host={host} />
      <BaseToaster />
    </>,
  );
}

function editorText(): string | undefined {
  const editor = document.querySelector<HTMLElement>('.cm-editor');
  return editor === null ? undefined : EditorView.findFromDOM(editor)?.state.doc.toString();
}

async function typeAtEnd(keys: string): Promise<void> {
  await page.getByRole('textbox').click();
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}');
  await userEvent.keyboard(keys);
}

async function edit(shown: string): Promise<void> {
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect.poll(editorText).toBe(shown);
}

async function showsHeading(name: string): Promise<void> {
  await expect.element(page.getByRole('heading', { name, exact: true })).toBeInTheDocument();
}

function returnToWindow(): void {
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });
}

test('an edited global skill file saves what the editor shows, with a Makefile recipe line kept on a tab', async () => {
  await loadCodeHighlight('Makefile', '', null);
  const makefile = 'SRC = a \\\n    b \\\n    c\nall:\n\techo first';
  const skill = serveSkill('scripts/Makefile', makefile);
  open('scripts/Makefile');
  await expect.poll(editorText).toBe(makefile);
  await expect.element(save).toBeDisabled();

  await typeAtEnd('{Enter}echo second');
  const edited = `${makefile}\n\techo second`;
  expect(editorText()).toBe(edited);
  expect(skill.saves).toEqual([]);
  await save.click();

  await expect.poll(() => skill.saves).toEqual([edited]);
  await expect.element(save).toBeDisabled();
  await expect.poll(editorText).toBe(edited);
  expect(notSaved.query()).toBeNull();

  await typeAtEnd(' again');
  await save.click();

  await expect.poll(() => skill.saves, { timeout: 5_000 }).toEqual([edited, `${edited} again`]);
});

test('a save this computer refuses keeps the edit, says why, and can be sent again', async () => {
  const skill = serveSkill('SKILL.md', SKILL_MD);
  open('SKILL.md');
  await edit(SKILL_MD);
  await typeAtEnd('Kept.');
  skill.answerSaves(() => refuse('INTERNAL_SERVER_ERROR', 'The disk is full.'));
  await expect.element(save).toBeEnabled();
  save.element().focus();
  await userEvent.keyboard('{Enter}');

  await expect
    .element(page.getByText(/Couldn't save/))
    .toHaveTextContent("Couldn't save SKILL.md: The disk is full.");
  expect(notSaved.element().closest('[role="status"]')).not.toBeNull();
  expect(editorText()).toBe(`${SKILL_MD}Kept.`);
  expect(skill.saves).toEqual([]);
  await expect.element(save).toHaveFocus();

  skill.answerSaves(() => undefined);
  await userEvent.keyboard('{Enter}');

  await expect.poll(() => skill.saves).toEqual([`${SKILL_MD}Kept.`]);
  await expect.element(notSaved).not.toBeInTheDocument();
  await expect.element(save).toHaveAttribute('aria-disabled', 'true');
  await expect.element(save).toHaveFocus();
});

test('text typed while a save is on its way stays, and the next save sends it', async () => {
  const skill = serveSkill('SKILL.md', SKILL_MD);
  open('SKILL.md');
  await edit(SKILL_MD);
  const saving = Promise.withResolvers<undefined>();
  skill.answerSaves(() => saving.promise);
  await typeAtEnd('First.');
  await save.click();
  await typeAtEnd(' Second.');
  await act(async () => saving.resolve(undefined));

  await expect.poll(() => skill.saves).toEqual([`${SKILL_MD}First.`]);
  await expect.element(save).toBeEnabled();
  expect(editorText()).toBe(`${SKILL_MD}First. Second.`);
  await save.click();

  await expect.poll(() => skill.saves).toEqual([`${SKILL_MD}First.`, `${SKILL_MD}First. Second.`]);
});

test('saving over a change made outside in the same place is refused, and both versions stay', async () => {
  const skill = serveSkill('SKILL.md', SKILL_MD);
  open('SKILL.md');
  await edit(SKILL_MD);
  await typeAtEnd('Typed here.');
  skill.changeOutside(`${SKILL_MD}Changed outside.`);
  await save.click();

  await expect.element(page.getByRole('alert')).toHaveTextContent(CHANGED_SINCE_OPENED);
  await expect.element(save).toHaveAccessibleDescription(CHANGED_SINCE_OPENED);
  expect(skill.saves).toEqual([]);
  expect(editorText()).toBe(`${SKILL_MD}Typed here.`);

  await page.getByRole('button', { name: 'Discard edits and reload' }).click();
  await expect.poll(editorText).toBe(`${SKILL_MD}Changed outside.`);
});

type Copies = ReturnType<typeof deviceSkill>;

const CLAUDE_LISTED = deviceSkill('pdf', {
  path: '.claude/skills/pdf/SKILL.md',
  hosts: ['claude'],
  forks: [{ host: 'codex', path: '.codex/skills/pdf/SKILL.md', description: null }],
});
const AGENTS_LISTED = deviceSkill('pdf', {
  forks: ['claude', 'codex'].map((host) => ({
    host,
    path: `.${host}/skills/pdf/SKILL.md`,
    description: null,
  })),
});

function serveCopies(first: Copies) {
  const skill = serveSkill('SKILL.md', SKILL_MD);
  let copies = first;
  let claude = '# Claude\n';
  skill.endpoint.answerLocal('device.skills.list', () => ({
    items: [copies],
    nextCursor: null,
    etag: null,
    hostAliases: {},
  }));
  skill.endpoint.answerLocal('device.skills.get', () => copies);
  skill.endpoint.answerLocal('device.detectedSkills.files.get', (request) =>
    new URL(request.url).searchParams.get('skillPath') === '.claude/skills/pdf/SKILL.md'
      ? { path: 'SKILL.md', text: claude, etag: `"sha256-${claude}"` }
      : refuse('NOT_FOUND', 'Skill file not found.'),
  );
  return {
    ...skill,
    listNow: (next: Copies) => {
      copies = next;
    },
    changeClaude: (next: string) => {
      claude = next;
    },
  };
}

test('a save from a tab that names the listed copy goes through beside a differing copy', async () => {
  const skill = serveCopies(CLAUDE_LISTED);
  open('SKILL.md', 'claude');
  await edit(SKILL_MD);
  await typeAtEnd('Meant for Claude.');
  await save.click();

  await expect.poll(() => skill.saves).toEqual([`${SKILL_MD}Meant for Claude.`]);
  await expect.element(save).toBeDisabled();
});

test('a skill made a moment ago waits for the list to show it instead of opening read-only', async () => {
  const skill = serveSkill('SKILL.md', SKILL_MD);
  await readSkillList('global');
  const listed = Promise.withResolvers<void>();
  onTestFinished(() => listed.resolve());
  skill.endpoint.answerLocal('device.skills.get', () => CLAUDE_LISTED);
  skill.endpoint.answerLocal('device.skills.list', async () => {
    await listed.promise;
    return { items: [CLAUDE_LISTED], nextCursor: null, etag: null, hostAliases: {} };
  });
  emitSkillsChanged();
  open('SKILL.md', 'claude');

  await expect.element(page.getByText(/^Loading/)).toBeVisible();
  expect(page.getByText(/^Read-only file/).query()).toBeNull();
  listed.resolve();
  await edit(SKILL_MD);
});

test('an unedited tab whose copy stops being the listed one shows its own text, read-only, and follows it', async () => {
  const skill = serveCopies(CLAUDE_LISTED);
  open('SKILL.md', 'claude');
  await showsHeading('PDF');

  skill.listNow(AGENTS_LISTED);
  skill.changeOutside('# Agents\n');
  returnToWindow();
  await showsHeading('Claude');
  expect(save.query()).toBeNull();

  skill.changeClaude('# Claude, outside\n');
  returnToWindow();
  await showsHeading('Claude, outside');
  expect(save.query()).toBeNull();
});

test('unsaved text of a tab whose own copy was removed is not saved into the copy that is left', async () => {
  const skill = serveCopies(CLAUDE_LISTED);
  open('SKILL.md', 'claude');
  await edit(SKILL_MD);
  await typeAtEnd('Meant for Claude.');

  skill.listNow(deviceSkill('pdf'));
  await save.click();

  await expect.element(page.getByRole('alert')).toHaveTextContent(CHANGED_SINCE_OPENED);
  expect(skill.saves).toEqual([]);
  expect(editorText()).toBe(`${SKILL_MD}Meant for Claude.`);
});

test.each(['before', 'after'])(
  'an edit begun before another copy took over is never saved into it, %s the list says so, and stays until discarded',
  async (listed) => {
    const skill = serveCopies(CLAUDE_LISTED);
    open('SKILL.md', 'claude');
    await edit(SKILL_MD);
    await typeAtEnd('Meant for Claude.');

    skill.listNow(AGENTS_LISTED);
    if (listed === 'after') act(() => emitSkillsChanged());
    else await save.click();

    await expect.element(page.getByRole('alert')).toHaveTextContent(ANOTHER_COPY);
    await expect.element(save).toBeDisabled();
    expect(skill.saves).toEqual([]);
    expect(editorText()).toBe(`${SKILL_MD}Meant for Claude.`);

    await page.getByRole('button', { name: 'Discard edits and reload' }).click();
    await showsHeading('Claude');
    expect(save.query()).toBeNull();
  },
);

test('an edit refused for another copy can be saved once Resolve has kept its own', async () => {
  const skill = serveCopies(CLAUDE_LISTED);
  open('SKILL.md', 'claude');
  await edit(SKILL_MD);
  await typeAtEnd('Meant for Claude.');
  skill.listNow(AGENTS_LISTED);
  await save.click();
  await expect.element(page.getByRole('alert')).toHaveTextContent(ANOTHER_COPY);

  skill.listNow(deviceSkill('pdf', { hosts: ['agents', 'claude'], symlinkedHosts: ['claude'] }));
  act(() => emitSkillsChanged());
  await expect.element(save).toBeEnabled();
  expect(page.getByRole('alert').query()).toBeNull();
  await save.click();
  await expect.poll(() => skill.saves).toEqual([`${SKILL_MD}Meant for Claude.`]);
});

test('a change made outside shows in an unedited file, in Preview and in Edit, and never replaces unsaved text', async () => {
  const skill = serveSkill('SKILL.md', SKILL_MD);
  open('SKILL.md');
  await showsHeading('PDF');

  skill.changeOutside('# Changed in Preview\n');
  returnToWindow();
  await showsHeading('Changed in Preview');

  await edit('# Changed in Preview\n');
  skill.changeOutside('# Changed in Edit\n');
  returnToWindow();
  await expect.poll(editorText).toBe('# Changed in Edit\n');
  await expect.element(save).toBeDisabled();

  await typeAtEnd('Unsaved.');
  skill.changeOutside('# Changed again\n');
  const reads = skill.reads();
  returnToWindow();
  await act(() => skill.read());
  expect(skill.reads()).toBe(reads + 1);
  expect(editorText()).toBe('# Changed in Edit\nUnsaved.');
});

test('a file that can no longer be read says so in a status region that was already there, and reopening it follows it again', async () => {
  const skill = serveSkill('references/guide.md', '# Guide\n');
  const { unmount } = open('references/guide.md');
  await showsHeading('Guide');
  const regions = page.getByRole('status').elements();
  skill.changeOutside(null);
  returnToWindow();
  await expect.element(stopped).toBeInTheDocument();
  expect(regions).toContain(stopped.element().closest('[role="status"]'));

  unmount();
  skill.changeOutside('# Guide again\n');
  open('references/guide.md');
  await showsHeading('Guide again');
  skill.changeOutside('# Guide, outside\n');
  returnToWindow();
  await showsHeading('Guide, outside');
  expect(stopped.query()).toBeNull();
});

test('a refresh that gets no answer is given up, and one that fails is tried again later each time until one works', async () => {
  const skill = serveSkill('SKILL.md', SKILL_MD);
  skill.answerReads((read) => {
    if (read === 2) return new Promise<undefined>(() => {});
    return read === 3 ? refuse('INTERNAL_SERVER_ERROR', 'Injected failure.') : undefined;
  });
  useControlledTime();
  open('SKILL.md');
  while (page.getByRole('heading', { name: 'PDF' }).query() === null) await advanceTime(0);
  const readsAfter = async (ms: number) => {
    await advanceTime(ms);
    return skill.reads();
  };

  expect(await readsAfter(1_999)).toBe(1);
  expect(await readsAfter(1)).toBe(2);
  expect(await readsAfter(10_000)).toBe(2);
  expect(await readsAfter(3_999)).toBe(2);
  expect(await readsAfter(1)).toBe(3);
  expect(await readsAfter(7_999)).toBe(3);
  skill.changeOutside('# Back\n');
  expect(await readsAfter(1)).toBe(4);
  while (page.getByRole('heading', { name: 'Back' }).query() === null) await advanceTime(0);
  expect(stopped.query()).toBeNull();
});
