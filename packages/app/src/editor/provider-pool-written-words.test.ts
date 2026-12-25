import { expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  leave,
  openSavedPage,
  openTab,
  recoveredCopies,
  saveOnServer,
  type,
} from './provider-pool-tab.test-helper';

type Step = 'saved text' | 'typed words' | 'close' | 'open' | 'reload';

test.each<[string, 'yes' | 'no', Step[]]>([
  ['taken but not reported written', 'yes', ['saved text']],
  ['reported written', 'no', ['saved text', 'typed words']],
  ['reported written, then by an older report that came late', 'no', ['typed words', 'saved text']],
  ['reported written once the page was closed', 'no', ['saved text', 'close', 'typed words']],
  [
    'reported written before the page was opened again and the window reloaded',
    'no',
    ['saved text', 'close', 'typed words', 'open', 'reload'],
  ],
])(
  "a deleted page whose words this computer's server had %s offers them back: %s",
  async (_, offers, steps) => {
    let tab = openTab();
    const page = await openSavedPage(tab);
    const { documentPath, provider } = page;
    const saved = Y.encodeStateVector(provider.document);
    type(page, 'Typed. ');
    saveOnServer(tab, page);
    const typed = Y.encodeStateVector(provider.document);
    const server = new Y.Doc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(provider.document));

    for (const step of steps)
      if (step === 'close') tab.pool.close(documentPath);
      else if (step === 'open') await openSavedPage(tab, { documentPath, server });
      else if (step === 'reload') {
        await leave(tab);
        tab = openTab({ brain: tab.brain });
      } else
        tab.pool.observeDiskAckBatch({
          'another.md': saved,
          [documentPath]: step === 'typed words' ? typed : saved,
        });
    await tab.pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

    expect((await recoveredCopies(tab, page)).map(({ markdown }) => markdown)).toEqual(
      offers === 'yes' ? ['Typed. Saved text.'] : [],
    );
  },
);
