// @vitest-environment node

import { setImmediate } from 'node:timers/promises';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { hashFromSkillPreview } from '@/lib/doc-hash';
import { brainSkill, refuse, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { retryReadsAtOnce } from './data/retry-reads-at-once.test-helper';
import { readSkillList } from './data/skill-lists';
import { serveDeviceSkills } from './device-skills.test-helper';
import {
  getSkillNameSnapshot,
  getSkillNamesForScope,
  skillRefNavHashForHit,
  subscribeSkillNames,
} from './skill-name-set';

const managedHit = {
  scope: 'global' as const,
  path: 'SKILL.md',
  managed: true,
  absolutePath: '/opt/skills/release-notes/SKILL.md',
};
const brainHit = { scope: 'project' as const, path: '.claude/skills/triage/SKILL.md' };
const globalHit = { scope: 'global' as const, path: 'SKILL.md' };

describe('skillRefNavHashForHit', () => {
  test('a managed skill opens its preview from either view', () => {
    const preview = hashFromSkillPreview({
      flavor: 'builtin',
      source: '/opt/skills/release-notes',
      name: 'release-notes',
      subtitle: '',
      level: 'global',
    });
    expect(skillRefNavHashForHit('release-notes', managedHit, 'studio')).toBe(preview);
    expect(skillRefNavHashForHit('release-notes', managedHit, 'plain')).toBe(preview);
  });

  test('a brain skill opens at the address of the view the link was followed from', () => {
    publishListedDocuments(['.claude/skills/triage/SKILL.md']);
    onTestFinished(() => __resetPageListCacheForTests());
    expect(skillRefNavHashForHit('triage', brainHit, 'studio')).toBe(
      '#/__skills__/.claude/skills/triage/SKILL.md',
    );
    expect(skillRefNavHashForHit('triage', brainHit, 'plain')).toBe(
      '#/.claude/skills/triage/SKILL.md',
    );
  });

  test('a brain skill the listing does not name yet opens at its own plain-view address', () => {
    expect(skillRefNavHashForHit('triage', brainHit, 'plain')).toBe(
      '#/.claude/skills/triage/SKILL.md',
    );
  });

  test('a Global skill keeps its one address from the Studio view', () => {
    expect(skillRefNavHashForHit('triage', globalHit, 'studio')).toBe(
      skillRefNavHashForHit('triage', globalHit, 'plain'),
    );
    expect(skillRefNavHashForHit('triage', globalHit, 'studio')).not.toContain('__skills__');
  });
});

function skillPage(name: string) {
  return { ...NO_GLOBAL_SKILLS, items: [brainSkill(name)] };
}

const NO_GLOBAL_SKILLS = { items: [], nextCursor: null, etag: null, hostAliases: {} };

async function settle() {
  for (let turn = 0; turn < 20; turn += 1) await setImmediate();
}

test('a late skill read leaves the current brain loading until its own response arrives', async () => {
  const initialScope = getBrainScope();
  const previousBrain = { brainPath: '/projects/previous-brain' };
  const previousGlobalReadStarted = Promise.withResolvers<void>();
  const previousGlobalRead = Promise.withResolvers<typeof NO_GLOBAL_SKILLS>();
  const currentBrainReadStarted = Promise.withResolvers<void>();
  const currentBrainRead = Promise.withResolvers<ReturnType<typeof skillPage>>();
  const readCurrentBrain = vi
    .fn(async () => skillPage('current-brain-skill'))
    .mockImplementationOnce(() => {
      currentBrainReadStarted.resolve();
      return currentBrainRead.promise;
    });

  serveBrain().answer('brains.skills.list', async () =>
    getBrainScope().brainPath === previousBrain.brainPath
      ? skillPage('previous-brain-skill')
      : readCurrentBrain(),
  );
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.list', async () => {
    if (getBrainScope().brainPath !== previousBrain.brainPath) return NO_GLOBAL_SKILLS;
    previousGlobalReadStarted.resolve();
    return previousGlobalRead.promise;
  });
  onTestFinished(async () => {
    previousGlobalRead.resolve(NO_GLOBAL_SKILLS);
    currentBrainRead.resolve(skillPage('current-brain-skill'));
    await settle();
    switchBrainScope(initialScope);
  });

  switchBrainScope(previousBrain);
  getSkillNamesForScope('project');
  await previousGlobalReadStarted.promise;

  switchBrainScope({ brainPath: '/projects/current-brain' });
  getSkillNamesForScope('project');
  await currentBrainReadStarted.promise;

  previousGlobalRead.resolve(NO_GLOBAL_SKILLS);
  await settle();
  expect(getSkillNameSnapshot(), 'the previous brain published a snapshot').toBeNull();

  await settle();
  expect(getSkillNameSnapshot(), 'a second reader bypassed the pending response').toBeNull();

  currentBrainRead.resolve(skillPage('current-brain-skill'));
  await settle();
  expect(Array.from(getSkillNameSnapshot()?.keys() ?? [])).toEqual(['current-brain-skill']);
});

test('a first skills read that fails is tried again the next time the names are asked for', async () => {
  const brain = serveBrain();
  serveDeviceSkills();
  brain.answer('brains.skills.list', () => refuse('INTERNAL_SERVER_ERROR', 'Still starting.'));
  expect(getSkillNamesForScope('project')).toBeNull();
  await settle();

  brain.answerSkills([brainSkill('triage')]);
  expect(getSkillNamesForScope('project')).toBeNull();
  await settle();

  expect([...(getSkillNamesForScope('project')?.keys() ?? [])]).toEqual(['triage']);
  expect(brain.sent('brains.skills.list')).toHaveLength(2);
});

test('a Global list that fails after the brain list arrived makes the names known, and reading it again keeps them', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serveBrain([brainSkill('triage')]);
  const endpoint = serveDeviceSkills();
  const unreadable = Promise.withResolvers<Response>();
  endpoint.answerLocal('device.skills.list', () => unreadable.promise);
  const heard = vi.fn();
  onTestFinished(subscribeSkillNames(heard));
  getSkillNamesForScope('project');
  await settle();
  expect(getSkillNameSnapshot()).toBeNull();
  heard.mockClear();

  unreadable.resolve(refuse('INTERNAL_SERVER_ERROR', 'Unreadable.'));
  await vi.waitFor(() => expect(heard).toHaveBeenCalled());
  expect([...(getSkillNameSnapshot()?.keys() ?? [])]).toEqual(['triage']);

  const readAgain = Promise.withResolvers<void>();
  endpoint.answerLocal('device.skills.list', () => {
    readAgain.resolve();
    return new Promise<never>(() => {});
  });
  getSkillNamesForScope('global');
  await readAgain.promise;
  expect([...(getSkillNameSnapshot()?.keys() ?? [])]).toEqual(['triage']);
});

test('a skills list that timed out is not asked for a second time by itself', async () => {
  const brain = serveBrain();
  serveDeviceSkills();
  brain.answer('brains.skills.list', () => {
    throw new DOMException('The operation timed out.', 'TimeoutError');
  });
  retryReadsAtOnce();

  await expect(readSkillList('project')).rejects.toThrow();

  expect(brain.sent('brains.skills.list')).toHaveLength(1);
});
