import { describe, expect, test } from 'vitest';
import type { EditorId } from '../constants/editors.ts';
import { groupSkillsByIdentity, type SkillOccurrence } from './dedup.ts';

function occ(
  name: string,
  editor: EditorId,
  contentHash: string,
  scope: SkillOccurrence['scope'] = 'project',
): SkillOccurrence {
  return { name, scope, editor, contentHash };
}

describe('groupSkillsByIdentity', () => {
  test('same name + same hash across editors collapses to one canonical + copies', () => {
    const groups = groupSkillsByIdentity([
      occ('foo', 'codex', 'h1'),
      occ('foo', 'claude', 'h1'),
      occ('foo', 'cursor', 'h1'),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.canonical.editor).toBe('claude');
    expect(groups[0]?.copies.map((c) => c.editor).sort()).toEqual(['codex', 'cursor']);
    expect(groups[0]?.isFork).toBe(false);
  });

  test('same name + DIFFERENT hash is a FORK — two groups, never merged (S1 guard)', () => {
    const groups = groupSkillsByIdentity([occ('foo', 'claude', 'h1'), occ('foo', 'codex', 'h2')]);
    expect(groups).toHaveLength(2);
    expect(groups.every((g) => g.isFork)).toBe(true);
    const byHash = new Map(groups.map((g) => [g.contentHash, g]));
    expect(byHash.get('h1')?.canonical.editor).toBe('claude');
    expect(byHash.get('h1')?.copies).toHaveLength(0);
    expect(byHash.get('h2')?.canonical.editor).toBe('codex');
    expect(byHash.get('h2')?.copies).toHaveLength(0);
  });

  test('mixed: a deduped skill and an unrelated fork-pair coexist', () => {
    const groups = groupSkillsByIdentity([
      occ('shared', 'claude', 'a'),
      occ('shared', 'codex', 'a'),
      occ('forked', 'claude', 'x'),
      occ('forked', 'cursor', 'y'),
    ]);
    const shared = groups.find((g) => g.name === 'shared');
    expect(shared?.isFork).toBe(false);
    expect(shared?.copies).toHaveLength(1);
    expect(
      groups
        .filter((g) => g.name === 'forked')
        .sort((a, b) => (a.contentHash < b.contentHash ? -1 : 1))
        .map((g) => [g.contentHash, g.isFork]),
    ).toEqual([
      ['x', true],
      ['y', true],
    ]);
  });

  test.each<EditorId>(['cursor', 'codex', 'opencode', 'pi', 'copilot'])(
    'claude is canonical even when the identical %s copy is listed first',
    (editor) => {
      const copy = occ('foo', editor, 'h');
      const canonical = occ('foo', 'claude', 'h');
      expect(groupSkillsByIdentity([copy, canonical])).toMatchObject([
        { canonical, copies: [copy] },
      ]);
    },
  );

  test('a project skill and a global skill with the same name never merge or fork', () => {
    const groups = groupSkillsByIdentity([
      occ('foo', 'claude', 'h', 'project'),
      occ('foo', 'claude', 'h', 'global'),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.every((g) => !g.isFork)).toBe(true);
    expect(groups.map((g) => g.scope).sort()).toEqual(['global', 'project']);
  });

  test('an independent folder with the same hash is a fork of its own, and differing hashes never merge', () => {
    const shared = occ('foo', 'codex', 'h1');
    const independent = ['claude', 'cursor'].map((editor) => ({
      ...occ('foo', editor as EditorId, 'h1'),
      identityDiscriminator: editor,
    }));
    const edited = { ...occ('foo', 'pi', 'h2'), identityDiscriminator: 'claude' };
    const inputs = [shared, ...independent, edited];
    for (const input of [inputs, inputs.toReversed()])
      expect(groupSkillsByIdentity(input)).toMatchObject(
        inputs.map((canonical) => ({ canonical, copies: [], isFork: true })),
      );
  });

  test('empty input yields no groups', () => {
    expect(groupSkillsByIdentity([])).toEqual([]);
  });
});
