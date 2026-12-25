import { markdown } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import type { Editor } from '@tiptap/core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { skillListState } from '@/lib/data/skill-lists';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import {
  brainSkill,
  refuse,
  serveBrain,
  settleRequests,
} from '@/test-utils/brain-stand-in.test-helper';
import { mountLightEditor } from '../editor-rig.test-helper.ts';
import { createSkillPathLinksSourceExtension } from '../skill-path-links-source';
import { SkillPathLinks } from './skill-path-links.ts';

const SKILL_DOC = '.claude/skills/foo/SKILL.md';
const triage = brainSkill('triage', { path: '.claude/skills/triage/SKILL.md', hosts: ['claude'] });
let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

function open(content = '<p>Hand off to /triage when stuck</p>') {
  editor = mountLightEditor({
    content,
    extensions: [SkillPathLinks.configure({ documentPath: SKILL_DOC })],
  });
  return editor;
}
const link = () => document.querySelector<HTMLElement>('.ProseMirror [data-skill-ref="triage"]');

test('global list fails: the brain skill in an open skill page is linked', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serveBrain([triage]);
  serveDeviceSkills().answerLocal('device.skills.list', () =>
    refuse('INTERNAL_SERVER_ERROR', 'Unreadable.'),
  );
  const mounted = open();
  await expect.poll(() => link()?.className).toBe('ok-skill-ref');
  mounted.commands.insertContentAt(1, 'x');
  await settleRequests();
  expect(link()?.className).toBe('ok-skill-ref');
});

test('global list fails: source mode links the brain skill', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serveBrain([triage]);
  serveDeviceSkills().answerLocal('device.skills.list', () =>
    refuse('INTERNAL_SERVER_ERROR', 'Unreadable.'),
  );
  const parent = document.createElement('div');
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: 'Hand off to /triage when stuck',
      extensions: [markdown({ extensions: GFM }), createSkillPathLinksSourceExtension(SKILL_DOC)],
    }),
  });
  onTestFinished(() => {
    view.destroy();
    parent.remove();
  });
  const marked = () => parent.querySelector('[data-skill-ref]')?.className;
  await expect.poll(marked).toBe('cm-skill-ref');
  view.dispatch({ changes: { from: 0, insert: 'x' } });
  await settleRequests();
  expect(marked()).toBe('cm-skill-ref');
});

test('typing in a skill page does not ask again for a list that failed', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const brain = serveBrain();
  brain.answer('brains.skills.list', () => refuse('INTERNAL_SERVER_ERROR', 'Broken.'));
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.list', () => refuse('INTERNAL_SERVER_ERROR', 'Broken.'));
  const mounted = open();
  const asked = () => ({
    brain: brain.sent('brains.skills.list').length,
    device: endpoint.requests.filter(({ url }) => url.pathname.endsWith('/device/skills')).length,
  });
  await expect
    .poll(() => [skillListState('project')?.status, skillListState('global')?.status])
    .toEqual(['error', 'error']);
  const before = asked();
  for (let key = 0; key < 5; key += 1) {
    mounted.commands.insertContentAt(1, 'x');
    await settleRequests();
  }
  expect(asked()).toEqual(before);
});
