import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { linkTargetsKey } from '../../../server/src/bash/exec-report.ts';
import { createSkillCatalog } from '../../../server/src/skills-served/catalog.ts';
import { createDocumentCorpusReadService } from '../../../server/src/storage/document-corpus-read-service.ts';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import { openSealFixture } from '../doclog/seal.test-helper.ts';
import { createSqlitePersistence } from '../persistence/persistence.ts';

const attribution = { actor: 'person-a', session: 'session-a', summary: undefined };

async function brainWithSkill() {
  const { db, registry, close } = await openSealFixture();
  onTestFinished(() => close());
  const persistence = createSqlitePersistence({
    db,
    registry,
    archive: NULL_ARCHIVE,
    archivedReads: new ArchivedReadGate(),
  });
  const skills = createSkillCatalog({
    registry,
    ledger: {
      readStoredHead: persistence.readStoredHead,
      recentlyWrittenDocs: async () => [],
      readStoredTextAt: async () => ({ ok: false, reason: 'not-found' }),
    },
    corpus: createDocumentCorpusReadService({ collaborationPersistence: persistence }),
  });
  const addSkill = async (name: string) => {
    const page = new Y.Doc();
    page.getText('source').insert(0, `---\nname: ${name}\ndescription: Use for ${name}.\n---\n`);
    const path = storedDocumentPath(`.claude/skills/${name}/SKILL.md`);
    return registry.createSeeded(path, attribution, Y.encodeStateAsUpdate(page));
  };
  expect(await addSkill('pdf')).toMatchObject({ ok: true });
  return {
    registry,
    addSkill,
    listed: async () => (await skills.listServedSkills()).map(({ path }) => path).sort(),
    linkKey: () => linkTargetsKey(registry),
    linkKeyReadAnew: () =>
      linkTargetsKey({
        folderGraph: () => [...registry.folderGraph()],
        catalogSnapshot: () => [...registry.catalogSnapshot()],
      }),
  };
}

type Brain = Awaited<ReturnType<typeof brainWithSkill>>;

test.each<[string, (brain: Brain) => Promise<unknown>, readonly string[]]>([
  ['made', ({ addSkill }) => addSkill('csv'), ['.claude/skills/csv', '.claude/skills/pdf']],
  [
    'renamed',
    ({ registry }) =>
      registry.rename({
        scope: 'subtree',
        from: '.claude/skills/pdf',
        to: '.claude/skills/print',
        attribution,
      }),
    ['.claude/skills/print'],
  ],
])(
  'a skill just %s is listed, and links are checked against it, at once',
  async (_, change, expected) => {
    const brain = await brainWithSkill();
    const keyBefore = brain.linkKey();
    expect(await brain.listed()).toEqual(['.claude/skills/pdf']);

    expect(await change(brain)).toMatchObject({ ok: true });

    expect(await brain.listed()).toEqual(expected);
    expect(brain.linkKey()).not.toBe(keyBefore);
    expect(brain.linkKey()).toBe(brain.linkKeyReadAnew());
  },
);
