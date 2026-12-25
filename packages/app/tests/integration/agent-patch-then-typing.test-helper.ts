import { expect } from 'vitest';
import * as Y from 'yjs';
import {
  agentPatch,
  agentWriteMd,
  assertBridgeInvariant,
  type BrainApiBase,
  createTestClients,
  pollUntil,
  serializeFragment,
  type TestClient,
  type TestServer,
} from './test-harness';

const STEP_TIMEOUT_MS = 15_000;

export const PATCH_THEN_TYPING_LINES = [
  'M0-echo hotel echo',
  'M1-foxtrot delta',
  'M2-alpha delta',
  'M3-golf hotel',
] as const;

function typeParagraph(client: TestClient, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const content = new Y.XmlText();
  content.applyDelta([{ insert: text }]);
  paragraph.insert(0, [content]);
  client.fragment.push([paragraph]);
}

function paragraphOf(page: Y.Doc, index: number): Y.XmlText {
  const block = page.getXmlFragment('default').get(index);
  const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error(`The page has no paragraph ${index}`);
  return text;
}

const typeAtTheEndOf = (index: number) => (page: Y.Doc) => {
  const paragraph = paragraphOf(page, index);
  paragraph.insert(paragraph.length, ' Then rest.');
};

const BREAKFAST = 'Eat a BANANA with breakfast.\n\nWalk to work.\n';

export const EDITS_BESIDE_A_PATCH = [
  {
    edit: 'words typed at the end of the patched paragraph',
    before: BREAKFAST,
    make: typeAtTheEndOf(0),
    merged: 'Eat a CHERRY with breakfast. Then rest.\n\nWalk to work.\n',
  },
  {
    edit: 'words typed at the end of the next paragraph',
    before: BREAKFAST,
    make: typeAtTheEndOf(1),
    merged: 'Eat a CHERRY with breakfast.\n\nWalk to work. Then rest.\n',
  },
  {
    edit: 'words typed at the end of the patched paragraph, which is bold,',
    before: `**${BREAKFAST.replace('.', '.**')}`,
    make: typeAtTheEndOf(0),
    merged: '**Eat a CHERRY with breakfast. Then rest.**\n\nWalk to work.\n',
  },
  {
    edit: 'bold put over the patched paragraph',
    before: BREAKFAST,
    make: (page: Y.Doc) => {
      const paragraph = paragraphOf(page, 0);
      paragraph.format(0, paragraph.length, { strong: {} });
    },
    merged: '**Eat a CHERRY with breakfast.**\n\nWalk to work.\n',
  },
  {
    edit: 'words typed in Markdown at the end of the patched line',
    before: BREAKFAST,
    make: (page: Y.Doc) => {
      const markdown = page.getText('source');
      markdown.insert(markdown.toString().indexOf('\n'), ' Then rest.');
    },
    merged: 'Eat a CHERRY with breakfast. Then rest.\n\nWalk to work.\n',
  },
] as const;

function madeBeforeHearingOfThePatch(
  client: TestClient,
  { make }: (typeof EDITS_BESIDE_A_PATCH)[number],
): Uint8Array {
  const page = new Y.Doc();
  Y.applyUpdate(page, Y.encodeStateAsUpdate(client.doc));
  const before = Y.encodeStateVector(page);
  make(page);
  const edit = Y.encodeStateAsUpdate(page, before);
  page.destroy();
  return edit;
}

export async function editAPageWhileAnAgentPatchesIt(
  base: BrainApiBase | TestServer,
  port: number,
  documentPath: string,
  row: (typeof EDITS_BESIDE_A_PATCH)[number],
): Promise<void> {
  const clients = await createTestClients(port, {
    count: 2,
    documentPath,
    perClientOptions: { skipInvariantWatcher: true, resetOnCleanup: false },
  });
  const everyClientHolds = (markdown: string) =>
    expect
      .poll(
        () =>
          clients.map((client) => ({
            source: client.ytext.toString(),
            page: serializeFragment(client.fragment),
          })),
        { timeout: STEP_TIMEOUT_MS },
      )
      .toEqual(clients.map(() => ({ source: markdown, page: markdown })));
  try {
    const [typist] = clients;
    await agentWriteMd(base, row.before, { documentPath, position: 'replace' });
    await everyClientHolds(row.before);
    const edit = madeBeforeHearingOfThePatch(typist, row);

    expect(await agentPatch(base, 'BANANA', 'CHERRY', documentPath)).toEqual({ ok: true });
    await everyClientHolds(row.before.replace('BANANA', 'CHERRY'));

    Y.applyUpdate(typist.doc, edit);
    await everyClientHolds(row.merged);

    expect(await agentPatch(base, 'CHERRY', 'PEAR', documentPath)).toEqual({ ok: true });
    await everyClientHolds(row.merged.replace('CHERRY', 'PEAR'));
  } finally {
    await Promise.all(clients.map((client) => client.cleanup()));
  }
}

function markerLines(markdown: string): string[] {
  return markdown.split('\n').filter((line) => line.startsWith('M'));
}

async function untilEveryClientSees(clients: TestClient[], line: string): Promise<void> {
  await pollUntil(
    () =>
      clients.every(
        (client) =>
          markerLines(client.ytext.toString()).includes(line) &&
          markerLines(serializeFragment(client.fragment)).includes(line),
      ),
    STEP_TIMEOUT_MS,
    50,
    `every client to hold the line ${JSON.stringify(line)}`,
  );
}

export async function typeAfterAnAgentPatchShortensAnEarlierLine(
  base: BrainApiBase | TestServer,
  port: number,
  documentPath: string,
): Promise<void> {
  const clients = await createTestClients(port, {
    count: 2,
    documentPath,
    perClientOptions: { skipInvariantWatcher: true, resetOnCleanup: false },
  });
  try {
    const [typist] = clients;
    await agentWriteMd(base, 'M0-echo hotel alpha\n', { documentPath, position: 'append' });
    await untilEveryClientSees(clients, 'M0-echo hotel alpha');
    typeParagraph(typist, 'M1-foxtrot delta');
    await untilEveryClientSees(clients, 'M1-foxtrot delta');
    typeParagraph(typist, 'M2-alpha delta');
    await untilEveryClientSees(clients, 'M2-alpha delta');

    expect(await agentPatch(base, 'alpha', 'echo', documentPath, { occurrence: 1 })).toEqual({
      ok: true,
    });
    await untilEveryClientSees(clients, 'M0-echo hotel echo');

    typeParagraph(typist, 'M3-golf hotel');
    await pollUntil(
      () =>
        clients.every(
          (client) =>
            client.ytext.toString().includes('M3-golf hotel') &&
            serializeFragment(client.fragment).includes('M3-golf hotel'),
        ) && clients.every((client) => client.ytext.toString() === clients[0].ytext.toString()),
      STEP_TIMEOUT_MS,
      50,
      'every client to receive the paragraph typed after the patch',
    );

    for (const client of clients) {
      expect(markerLines(client.ytext.toString())).toEqual([...PATCH_THEN_TYPING_LINES]);
      expect(markerLines(serializeFragment(client.fragment))).toEqual([...PATCH_THEN_TYPING_LINES]);
      assertBridgeInvariant(client.ytext, client.fragment);
    }
  } finally {
    await Promise.all(clients.map((client) => client.cleanup()));
  }
}
