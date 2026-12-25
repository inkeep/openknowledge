import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { hashFromSkillFile } from '@/lib/doc-hash';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { publishStudioPaths } from '@/lib/studio-doc-views';
import { brainSkill, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { __resetPageListCacheForTests } from './page-list-cache';
import { createSkillPathLinksSourceExtension } from './skill-path-links-source';

const SKILL_DOC = '.claude/skills/foo/SKILL.md';

let view: EditorView | null = null;
let startHref = '';

beforeEach(() => {
  startHref = window.location.href;
});

afterEach(() => {
  view?.destroy();
  view = null;
  document.body.replaceChildren();
  window.history.replaceState(null, '', startHref);
});

function mountSource(doc: string, documentPath = SKILL_DOC): EditorView {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage, extensions: [GFM] }),
        createSkillPathLinksSourceExtension(documentPath),
      ],
    }),
  });
  return view;
}

const triage = brainSkill('triage', {
  path: '.claude/skills/triage/SKILL.md',
  hosts: ['claude'],
});

describe('A skill name link in a skill document in source mode', () => {
  test.each([
    { view: 'Studio', studio: true, hash: '#/__skills__/.claude/skills/triage/SKILL.md' },
    { view: 'plain', studio: false, hash: '#/.claude/skills/triage/SKILL.md' },
  ])(
    'to a skill added while the page is open is followed from the $view view into the same view',
    async ({ studio, hash }) => {
      const brain = serveBrain();
      publishListedDocuments(['.claude/skills/triage/SKILL.md']);
      onTestFinished(() => __resetPageListCacheForTests());
      publishStudioPaths(new Set(studio ? [SKILL_DOC] : []));
      onTestFinished(() => publishStudioPaths(new Set()));
      const mounted = mountSource('Hand off to /triage when stuck');

      const link = (known: string) =>
        vi.waitFor(() => {
          const ref = mounted.contentDOM.querySelector<HTMLElement>('[data-skill-ref="triage"]');
          assert(ref?.className === known, `the link reads ${ref?.className}`);
          return ref;
        });
      await link('cm-skill-ref cm-skill-ref-missing');

      brain.answerSkills([triage]);
      emitDocumentsChanged(['files']);
      await userEvent.click(await link('cm-skill-ref'));

      expect(window.location.hash).toBe(hash);
    },
  );

  test.each([
    {
      from: 'a Global skill',
      documentPath: '__skill__/global/foo',
      opens: 'the Global one',
      hash: '#/__skill__/global/triage',
    },
    {
      from: "a brain's skill",
      documentPath: SKILL_DOC,
      opens: "the brain's",
      hash: '#/.claude/skills/triage/SKILL.md',
    },
  ])('in $from opens $opens when both have the name', async ({ documentPath, hash }) => {
    serveDeviceSkills([deviceSkill('triage')]);
    serveBrain([triage]);
    publishListedDocuments(['.claude/skills/triage/SKILL.md']);
    onTestFinished(() => __resetPageListCacheForTests());
    const mounted = mountSource('Hand off to /triage when stuck', documentPath);

    await userEvent.click(
      await vi.waitFor(() => {
        const ref = mounted.contentDOM.querySelector<HTMLElement>('.cm-skill-ref');
        assert(ref?.className === 'cm-skill-ref', `the link reads ${ref?.className}`);
        return ref;
      }),
    );

    expect(window.location.hash).toBe(hash);
  });

  test('a script path opens the skill file viewer', async () => {
    serveBrain();
    const mounted = mountSource('Run `scripts/run.sh` first');

    const span = mounted.contentDOM.querySelector<HTMLElement>(
      '.cm-skill-path-link[data-skill-path="scripts/run.sh"]',
    );
    if (span === null) throw new Error('the script path is not linked');
    await userEvent.click(span);

    expect(window.location.hash).toBe(
      hashFromSkillFile({ scope: 'project', name: 'foo', path: 'scripts/run.sh' }),
    );
  });
});
