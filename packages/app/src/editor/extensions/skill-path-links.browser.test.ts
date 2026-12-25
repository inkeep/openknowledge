import type { Editor } from '@tiptap/core';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { hashFromSkillFile } from '@/lib/doc-hash';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { getSkillNameSnapshot } from '@/lib/skill-name-set';
import { publishStudioPaths } from '@/lib/studio-doc-views';
import { brainSkill, serveBrain, settleRequests } from '@/test-utils/brain-stand-in.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { mountLightEditor } from '../editor-rig.test-helper.ts';
import { __resetPageListCacheForTests } from '../page-list-cache';
import { getSkillReferenceItems } from '../slash-command/skill-reference-items';
import { SkillPathLinks } from './skill-path-links.ts';

const SKILL_DOC = '.claude/skills/foo/SKILL.md';

let editor: Editor | null = null;
let startHref = '';

beforeEach(() => {
  startHref = window.location.href;
});

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
  window.history.replaceState(null, '', startHref);
});

function codeSpan(text: string): HTMLElement {
  const span = [...document.querySelectorAll<HTMLElement>('.ProseMirror code')].find(
    (el) => el.textContent === text,
  );
  if (span === undefined) throw new Error(`no code span ${text}`);
  return span;
}

function linkedPaths(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.ProseMirror .ok-skill-path-link')].map(
    (el) => el.dataset.skillPath ?? '',
  );
}

const linkedSkill = (name: string) =>
  brainSkill(name, { path: `.claude/skills/${name}/SKILL.md`, hosts: ['claude'] });

const skillLink = (name: string) =>
  vi.waitFor(() => {
    const link = document.querySelector<HTMLElement>(`.ProseMirror [data-skill-ref="${name}"]`);
    assert(link, 'the skill name is linked');
    return link;
  });

describe('SkillPathLinks on the Cloud web app', () => {
  test('a script path opens the skill file viewer and an editable reference opens its doc', async () => {
    const marker = markPageAsCloudWeb();
    onTestFinished(() => marker.remove());
    serveBrain();
    const mounted = mountLightEditor({
      content: '<p><code>scripts/run.sh</code> then <code>references/guide.md</code></p>',
      extensions: [SkillPathLinks.configure({ documentPath: SKILL_DOC })],
    });
    editor = mounted;

    expect(linkedPaths()).toEqual(['scripts/run.sh', 'references/guide.md']);

    await userEvent.click(codeSpan('scripts/run.sh'));
    expect(window.location.hash).toBe(
      hashFromSkillFile({ scope: 'project', name: 'foo', path: 'scripts/run.sh' }),
    );

    await userEvent.click(codeSpan('references/guide.md'));
    expect(window.location.hash).toBe('#/.claude/skills/foo/references/guide.md');
    await vi.waitFor(() => expect(getSkillNameSnapshot()).not.toBeNull());
  });
});

describe('A skill name link in a skill document', () => {
  test.each([
    {
      view: 'Studio',
      studio: true,
      name: 'triage',
      hash: '#/__skills__/.claude/skills/triage/SKILL.md',
    },
    { view: 'plain', studio: false, name: 'review', hash: '#/.claude/skills/review/SKILL.md' },
  ])(
    'followed from the $view view opens the named skill in the same view',
    async ({ studio, name, hash }) => {
      serveBrain([linkedSkill(name)]);
      publishListedDocuments([`.claude/skills/${name}/SKILL.md`]);
      onTestFinished(() => __resetPageListCacheForTests());
      publishStudioPaths(new Set(studio ? [SKILL_DOC] : []));
      onTestFinished(() => publishStudioPaths(new Set()));
      editor = mountLightEditor({
        content: `<p>Hand off to /${name} when stuck</p>`,
        extensions: [SkillPathLinks.configure({ documentPath: SKILL_DOC })],
      });

      await userEvent.click(await skillLink(name));

      expect(window.location.hash).toBe(hash);
    },
  );

  test.each([
    {
      from: 'a Global skill',
      documentPath: '__skill__/global/foo',
      global: ['triage'],
      opens: 'the Global one when the brain has it too',
      hash: '#/__skill__/global/triage',
    },
    {
      from: "a brain's skill",
      documentPath: SKILL_DOC,
      global: ['triage'],
      opens: "the brain's when Global has it too",
      hash: '#/.claude/skills/triage/SKILL.md',
    },
    {
      from: 'a Global skill',
      documentPath: '__skill__/global/foo',
      global: ['foo'],
      opens: 'one that only the brain has in Skills Studio',
      hash: '#/__skills__/.claude/skills/triage/SKILL.md',
    },
  ])('in $from opens $opens', async ({ documentPath, global, hash }) => {
    serveDeviceSkills(global.map((name) => deviceSkill(name)));
    serveBrain([linkedSkill('triage')]);
    publishListedDocuments(['.claude/skills/triage/SKILL.md']);
    onTestFinished(() => __resetPageListCacheForTests());
    editor = mountLightEditor({
      content: '<p>Hand off to /triage when stuck</p>',
      extensions: [SkillPathLinks.configure({ documentPath })],
    });

    await userEvent.click(await skillLink('triage'));

    expect(window.location.hash).toBe(hash);
  });

  test('a skill an agent adds reaches the links and the slash menu of an open page with one read per list', async () => {
    const endpoint = serveDeviceSkills();
    const brain = serveBrain();
    const reads = () => [
      brain.sent('brains.skills.list').length,
      endpoint.requests.filter(({ url }) => url.pathname.endsWith('/device/skills')).length,
    ];
    const mounted = mountLightEditor({
      content: '<p>Hand off to /triage when stuck</p>',
      extensions: [SkillPathLinks.configure({ documentPath: SKILL_DOC })],
    });
    editor = mounted;
    const offered = () => getSkillReferenceItems({ editor: mounted }).map(({ label }) => label);
    await vi.waitFor(async () =>
      expect(await skillLink('triage')).toHaveClass('ok-skill-ref-missing'),
    );
    expect(offered()).toEqual([]);
    expect(reads()).toEqual([1, 1]);

    brain.answerSkills([linkedSkill('triage')]);
    emitDocumentsChanged(['files']);

    await vi.waitFor(async () =>
      expect(await skillLink('triage')).not.toHaveClass('ok-skill-ref-missing'),
    );
    expect(offered()).toEqual(['triage']);
    await settleRequests();
    expect(reads()).toEqual([2, 2]);
  });
});
