import { expect, onTestFinished, test } from 'vitest';
import { attachToastHost, type NoticeTone, toast } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { announceSkillImport } from './skill-import-toast';

async function openTray() {
  toast.clearAll();
  const shown: [NoticeTone | undefined, string][] = [];
  const detach = attachToastHost({
    add: ({ id = '', data }) => {
      shown.push([data?.tone, renderedMessageText(data?.title)]);
      return id;
    },
    close: () => {},
  });
  onTestFinished(() => {
    toast.clearAll();
    detach();
  });
  await Promise.resolve();
  return shown;
}

test('an upload shows its name and each warning as notices of their own', async () => {
  const shown = await openTray();

  announceSkillImport('upload', {
    name: 'release-notes',
    warnings: ['Some frontmatter keys were omitted.', 'The upstream copy is unchanged.'],
  });

  expect(shown).toEqual([
    ['success', 'Uploaded release-notes.'],
    ['warning', 'Some frontmatter keys were omitted.'],
    ['warning', 'The upstream copy is unchanged.'],
  ]);
});

test.each([
  ['a repeated upload', 'upload', true, '<br/> “draft” was already added (identical content).'],
  ['a repeated import', 'import', true, '<br/> “draft” was already imported (identical content).'],
  ['a first import', 'import', false, 'Imported <br/> “draft”.'],
] as const)(
  '%s says what happened to the skill, by its literal name',
  async (_name, kind, alreadyImported, title) => {
    const shown = await openTray();

    announceSkillImport(kind, { name: '<br/> “draft”', alreadyImported });

    expect(shown).toEqual([['success', title]]);
  },
);
