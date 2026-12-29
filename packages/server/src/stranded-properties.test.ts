import {
  applyFastDiff,
  bindFrontmatterDoc,
  type FrontmatterBinding,
} from '@inkeep/openknowledge-core/bridge';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { createBridgeRaceRig } from './bridge-race-rig.test-helper.ts';
import { applyCommittedPublication } from './committed-publication.ts';
import { returnStrandedProperties, strandsLetters } from './stranded-properties.ts';

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());

const BOM = '\uFEFF';
const TEXT = '\n# Plan\n\nFirst words.\n';
const PAGE = `---\nstatus: draft\nowner: Ada\nteam: north\n---\n${TEXT}`;
const SORTS_FIRST = 1;
const SORTS_LAST = 0xffffffff;

type Panel = (panel: FrontmatterBinding) => { readonly ok: boolean };

function openPage(source: string) {
  const rig = createBridgeRaceRig();
  onTestFinished(() => rig.cleanup());
  rig.seedSource(source);
  return {
    rig,
    source: () => rig.ytext.toString(),
    join(clientID?: number) {
      const doc = new Y.Doc();
      if (clientID !== undefined) doc.clientID = clientID;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(rig.doc));
      return doc;
    },
    receive(doc: Y.Doc) {
      Y.applyUpdate(rig.doc, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(rig.doc)));
    },
  };
}

function inPanel(doc: Y.Doc, ...changes: Panel[]) {
  const panel = bindFrontmatterDoc({ document: doc, on() {}, off() {} });
  for (const change of changes) expect(change(panel)).toMatchObject({ ok: true });
  panel.dispose();
}

function editText(doc: Y.Doc, from: string, to: string) {
  const text = doc.getText('source');
  expect(text.toString()).toContain(from);
  doc.transact(() => applyFastDiff(text, text.toString(), text.toString().replace(from, to)));
}

function publish(page: ReturnType<typeof openPage>, writer: Y.Doc) {
  const update = Y.encodeStateAsUpdate(writer, Y.encodeStateVector(page.rig.doc));
  return applyCommittedPublication(page.rig.doc, 'plan.md', update, undefined);
}

function writeOnServer(page: ReturnType<typeof openPage>, from: string, to: string) {
  const writer = page.join();
  editText(writer, from, to);
  publish(page, writer);
}

describe('a property changed on the server while an app writes the whole block anew', () => {
  test.each([
    { page: 'a page', source: PAGE },
    { page: 'a page with Windows line ends', source: PAGE.replaceAll('\n', '\r\n') },
    { page: 'a page with a byte order mark', source: BOM + PAGE },
  ])('$page keeps both changes in its properties', ({ source }) => {
    const page = openPage(source);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    writeOnServer(page, 'Ada', 'Bob');

    page.receive(app);

    const [text] = source.replace(BOM, '').split('---').slice(-1);
    expect(page.source()).toBe(
      `${source.startsWith(BOM) ? BOM : ''}---\nstatus: done\nowner: Bob\nteam: north\n---${text.replace(/^\r/, '')}`,
    );
    expect(page.rig.serializeFragment()).toBe('# Plan\n\nFirst words.\n');
  });

  test.each([
    { what: 'a link', from: 'see: "[[Trail.pdf]]"', to: 'see: "[[Forest.pdf]]"' },
    { what: 'a number as written', from: 'version: 1.9 # keep', to: 'version: 1.10 # keep' },
    {
      what: 'a nested value',
      from: 'contact:\n  name: Ada\n  phones:\n    - 1\n    - 2',
      to: 'contact:\n  name: Bob\n  phones:\n    - 1\n    - 2',
    },
    { what: 'folded text', from: 'note: >-\n  one\n  two', to: 'note: >-\n  one\n  three' },
    { what: 'emoji and Hebrew', from: 'מצב: 🙂 שלום Ada', to: 'מצב: 🙂 שלום Bob' },
    { what: 'a list entry', from: 'see:\n  - Trail\n  - Map', to: 'see:\n  - Forest\n  - Map' },
  ])('$what comes along whole', ({ from, to }) => {
    const page = openPage(PAGE.replace('owner: Ada', from));
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    writeOnServer(page, from, to);

    page.receive(app);

    expect(page.source()).toBe(
      PAGE.replace('owner: Ada', to).replace('status: draft', 'status: done'),
    );
  });

  test('a new property with its comment comes along', () => {
    const page = openPage(PAGE);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    writeOnServer(page, 'team:', '# Until May\ncity: Rome # maybe\nteam:');

    page.receive(app);

    expect(page.source()).toBe(
      `---\nstatus: done\nowner: Ada\nteam: north\n# Until May\ncity: Rome # maybe\n---\n${TEXT}`,
    );
  });

  test('a new first property comes along without the comment that stood above it', () => {
    const page = openPage(PAGE.replace('status', '# Trip\nstatus'));
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ team: 'south', owner: 'Eve' }));
    writeOnServer(page, 'status', 'city: Rome\nstatus');

    page.receive(app);

    expect(page.source()).toBe(
      `---\n# Trip\nstatus: draft\nowner: Eve\nteam: south\ncity: Rome\n---\n${TEXT}`,
    );
  });

  test('a property that was given another name here is there under that name', () => {
    const page = openPage(PAGE);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    writeOnServer(page, 'owner', 'owners');

    page.receive(app);

    expect(page.source()).toBe(
      `---\nstatus: done\nowner: Ada\nteam: north\nowners: Ada\n---\n${TEXT}`,
    );
  });

  test('text pasted across the end of the properties goes back below them', () => {
    const page = openPage(PAGE);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    writeOnServer(page, 'north\n', 'north\ncity: Rome\n---\nImportant words.\n');

    page.receive(app);

    expect(page.source()).toBe(
      `---\nstatus: done\nowner: Ada\nteam: north\ncity: Rome\n---\nImportant words.\n${TEXT}`,
    );
  });

  test.each<{ why: string; lines: string; change: Panel; left: string }>([
    {
      why: 'two properties have its name',
      lines: 'owner: Ada\nowner: Eve\n',
      change: (panel) => panel.patch({ status: 'done' }),
      left: 'status: done\nowner: Ada\nowner: Eve\n',
    },
    {
      why: 'the app took out the first of two with its name',
      lines: 'owner: Ada\nowner: Eve\n',
      change: (panel) => panel.patch({ owner: null }),
      left: 'status: draft\nowner: Eve\n',
    },
    {
      why: 'the name of a property is an alias',
      lines: 'owner: Ada\nteam: &t north\n? *t\n: 1\n',
      change: (panel) => panel.patch({ status: 'done' }),
      left: 'status: done\nowner: Ada\nteam: &t north\n? *t\n: 1\n',
    },
    {
      why: 'the block was larger than one may be',
      lines: `owner: Ada\nnote: ${'x'.repeat(70_000)}\n`,
      change: (panel) => panel.patch({ note: null }),
      left: 'status: draft\nowner: Ada\n',
    },
  ])('a value here goes below as text when $why', ({ lines, change, left }) => {
    const page = openPage(`---\nstatus: draft\n${lines}---\n${TEXT}`);
    const app = page.join();
    inPanel(app, change);
    writeOnServer(page, 'Ada', 'Bob');

    page.receive(app);

    expect(page.source()).toBe(`---\n${left}---\nBob\n${TEXT}`);
  });

  test('a value here goes below as text when the app writes a block larger than one may be', () => {
    const page = openPage(PAGE);
    const app = page.join();
    const [before, after] = [PAGE, PAGE.replace('Ada', `Eve\nnote: ${'x'.repeat(70_000)}`)].map(
      (source) => source.slice(0, -TEXT.length),
    );
    app.transact(() => {
      app.getText('source').delete(0, before.length);
      app.getText('source').insert(0, after);
    });
    writeOnServer(page, 'owner: Ada\n', 'owner: Bob\nteam: south\n');

    page.receive(app);

    expect(page.source()).toBe(`${after}Bob\nteam: south\n${TEXT}`);
  });

  test('several changes made offline all count, also a removed and a moved property', () => {
    const page = openPage(PAGE);
    const app = page.join();
    inPanel(
      app,
      (panel) => panel.patch({ status: 'sent' }),
      (panel) => panel.patch({ status: null }),
      (panel) => panel.reorder(['team', 'owner']),
    );
    writeOnServer(page, 'draft', 'ready');
    writeOnServer(page, 'Ada', 'Bob');

    page.receive(app);

    expect(page.source()).toBe(`---\nteam: north\nowner: Bob\n---\n${TEXT}`);
  });

  test('the next changes of both sides still work', () => {
    const page = openPage(PAGE);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    writeOnServer(page, 'Ada', 'Bob');
    page.receive(app);
    inPanel(app, (panel) => panel.patch({ status: 'sent' }));

    page.receive(app);
    writeOnServer(page, 'north', 'south');

    expect(page.source()).toBe(`---\nstatus: sent\nowner: Bob\nteam: south\n---\n${TEXT}`);
  });
});

describe('text put at the very top of the page while an app writes the block anew', () => {
  test.each([SORTS_FIRST, SORTS_LAST])(
    'stays below the properties, whoever arrives first (the app sorts as %i)',
    (clientID) => {
      for (const appFirst of [true, false]) {
        const page = openPage(PAGE.replace(`\n${TEXT}`, TEXT));
        const app = page.join(clientID);
        const writer = page.join(1000);
        inPanel(app, (panel) => panel.patch({ status: 'done' }));
        editText(writer, '# Plan', 'Hi Sam.\n\n# Plan');
        editText(writer, 'Hi Sam.', 'Date: May 4\nHi Sam.');

        if (appFirst) page.receive(app);
        publish(page, writer);
        if (!appFirst) page.receive(app);

        const text = `Date: May 4\nHi Sam.\n\n${TEXT.trimStart()}`;
        expect(page.source()).toBe(`---\nstatus: done\nowner: Ada\nteam: north\n---\n${text}`);
        expect(page.rig.serializeFragment()).toBe(text);
      }
    },
  );
});

describe('the same property changed by both sides', () => {
  const LISTS = PAGE.replace('team: north', 'tags:\n  - trip\n  - old');

  test('a list has what either side added, once, and lacks what the app took out', () => {
    const page = openPage(LISTS);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ tags: ['trip', 'train', 'sea'] }));
    writeOnServer(page, '  - old\n', '  - old\n  - sea\n  - review\n');

    page.receive(app);

    expect(page.source()).toBe(LISTS.replace('  - old\n', '  - train\n  - sea\n  - review\n'));
  });

  test('a list that the app left alone stays as it is here, also when every entry changed', () => {
    const page = openPage(LISTS);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    writeOnServer(page, '  - trip\n  - old\n', '  - journey\n  - new\n');

    page.receive(app);

    expect(page.source()).toBe(
      LISTS.replace('draft', 'done').replace('trip', 'journey').replace('old', 'new'),
    );
  });

  test('an entry that both added stands there once, whatever the order of its fields', () => {
    const page = openPage(PAGE.replace('team: north', 'crew:\n  - name: Ada'));
    const app = page.join();
    inPanel(app, (panel) =>
      panel.patch({ crew: [{ name: 'Ada' }, { name: 'Bo', role: 'lead' }, { name: 'Cy' }] }),
    );
    writeOnServer(page, 'Ada\n---', 'Ada\n  - role: lead\n    name: Bo\n  - name: Di\n---');

    page.receive(app);

    const crew = '  - name: Ada\n  - name: Bo\n    role: lead\n  - name: Cy\n  - name: Di';
    expect(page.source()).toBe(PAGE.replace('team: north', `crew:\n${crew}`));
  });

  test('a single value stays as the app has it, and another one changed on the server comes along', () => {
    const page = openPage(PAGE);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ owner: 'Eve' }));
    writeOnServer(page, 'Ada', 'Ada Bob');
    writeOnServer(page, 'north', 'southeast');

    page.receive(app);

    expect(page.source()).toBe(
      PAGE.replace('owner: Ada', 'owner: Eve').replace('team: north', 'team: southeast'),
    );
  });

  test.each<{
    result: string;
    writes: [from: string, to: string][];
    change: Panel;
    block: string;
    below: string;
  }>([
    {
      result: 'lines from here go below as text when nothing tells which one the app changed',
      writes: [
        ['Ada', 'Bob'],
        ['north', 'south'],
      ],
      change: (panel) => panel.patch({ owner: 'Eve' }),
      block: 'status: draft\nowner: Eve\nteam: north\n',
      below: 'owner: Bob\nteam: south\n',
    },
    {
      result: 'another value from here comes along when both set the same one',
      writes: [
        ['Ada', 'Bob'],
        ['north', 'south'],
      ],
      change: (panel) => panel.patch({ owner: 'Bob' }),
      block: 'status: draft\nowner: Bob\nteam: south\n',
      below: '',
    },
    {
      result: 'words added here stay in a value that the app left alone',
      writes: [
        ['draft', 'ready'],
        ['Ada', 'Ada Lovelace'],
      ],
      change: (panel) => panel.patch({ status: 'done' }),
      block: 'status: done\nowner: Ada Lovelace\nteam: north\n',
      below: '',
    },
  ])('$result', ({ writes, change, block, below }) => {
    const page = openPage(PAGE);
    const app = page.join();
    inPanel(app, change);
    for (const [from, to] of writes) writeOnServer(page, from, to);

    page.receive(app);

    expect(page.source()).toBe(`---\n${block}---\n${below}${TEXT}`);
  });
});

describe('a write of the server that comes to the page after an app has written the block anew', () => {
  test('a write that was saved before it came to the open page is put right there and in the store', () => {
    const page = openPage(PAGE);
    const app = page.join();
    const writer = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    writeOnServer(page, 'Ada', 'Bob');
    editText(writer, 'team:', 'city: Rome\nteam:');
    page.receive(app);
    const store = page.join();
    Y.applyUpdate(store, Y.encodeStateAsUpdate(writer));

    const rest = publish(page, writer);

    const whole = `---\nstatus: done\nowner: Bob\nteam: north\ncity: Rome\n---\n${TEXT}`;
    expect(page.source()).toBe(whole);
    expect(page.rig.serializeFragment()).toBe('# Plan\n\nFirst words.\n');
    if (rest) Y.applyUpdate(store, rest);
    expect(store.getText('source').toString()).toBe(whole);
  });

  test.each([
    { how: 'a line above another', from: 'team:', to: 'city: Rome\nteam:' },
    { how: 'a line below the last', from: 'north', to: 'north\ncity: Rome' },
  ])('$how becomes a property', ({ from, to }) => {
    const page = openPage(PAGE);
    const app = page.join();
    const writer = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    editText(writer, from, to);
    page.receive(app);

    publish(page, writer);

    expect(page.source()).toBe(
      `---\nstatus: done\nowner: Ada\nteam: north\ncity: Rome\n---\n${TEXT}`,
    );
  });

  test.each([
    { part: 'the end of a value', to: 'Ada Lovelace', text: TEXT, below: ` Lovelace\n${TEXT}` },
    { part: 'the start of one', to: 'Dr: Ada', text: 'Hi.\n', below: 'Dr:\n\nHi.\n' },
    { part: 'a dash in front', to: 'Ada---review', text: TEXT, below: `---review\n${TEXT}` },
    {
      part: 'a pair of indented lines',
      to: 'Ada\n  by: Sam\n  at: 5',
      text: TEXT,
      below: `  by: Sam\n  at: 5\n${TEXT}`,
    },
  ])('$part goes below the properties as text', ({ to, text, below }) => {
    const page = openPage(PAGE.replace(TEXT, text));
    const app = page.join();
    const writer = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    editText(writer, 'Ada', to);
    page.receive(app);

    publish(page, writer);

    expect(page.source()).toBe(`---\nstatus: done\nowner: Ada\nteam: north\n---\n${below}`);
  });

  test('a line with a name that the block already has goes there too', () => {
    const page = openPage(PAGE);
    const app = page.join();
    const writer = page.join();
    inPanel(app, (panel) => panel.patch({ city: 'Paris' }));
    editText(writer, 'team:', 'city: Rome\nteam:');
    page.receive(app);

    publish(page, writer);

    expect(page.source()).toBe(
      `---\nstatus: draft\nowner: Ada\nteam: north\ncity: Paris\n---\ncity: Rome\n${TEXT}`,
    );
  });

  test.each([
    { value: 'refers to itself', line: 'a: &a [*a]\n' },
    { value: 'is larger than a block may be', line: `a: ${'x'.repeat(70_000)}\n` },
  ])('a property whose value $value goes there too, whoever arrives first', ({ line }) => {
    for (const appFirst of [true, false]) {
      const page = openPage(PAGE.replace(TEXT, 'First words.\n'));
      const app = page.join(SORTS_LAST);
      const writer = page.join(1000);
      inPanel(app, (panel) => panel.patch({ status: 'done' }));
      editText(writer, 'team:', `${line}team:`);
      editText(writer, 'First', 'Hello.\n\nFirst');

      if (appFirst) page.receive(app);
      publish(page, writer);
      if (!appFirst) page.receive(app);

      expect(page.source()).toBe(
        `---\nstatus: done\nowner: Ada\nteam: north\n---\n${line}\nHello.\n\nFirst words.\n`,
      );
    }
  });

  test('a line that a block in braces has no room for goes below it as text', () => {
    const page = openPage(`---\n{status: draft, owner: Ada}\n---\n${TEXT}`);
    const app = page.join();
    const writer = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    editText(writer, 'Ada}\n', 'Ada}\ncity: Rome\n');
    page.receive(app);

    publish(page, writer);

    expect(page.source()).toBe(`---\n{status: done, owner: Ada}\n---\ncity: Rome\n${TEXT}`);
  });

  test('a value that came in while the server could not print the page is not lost', () => {
    const page = openPage(PAGE);
    const app = page.join();
    const typist = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    editText(typist, 'Ada', 'Bob');
    page.rig.whileSerializerFails('a line typed on the page', () => {
      const line = new Y.XmlElement('paragraph');
      line.insert(0, [new Y.XmlText('More.')]);
      page.rig.xmlFragment.push([line]);
    });
    page.receive(typist);

    page.receive(app);

    expect(page.source()).toMatch(/^---\nstatus: done\nowner: Ada\nteam: north\n---\n.*Bob/s);
  });
});

test('a page full of unclosed dashes is searched for the block only once', () => {
  const doc = new Y.Doc();
  const text = doc.getText('source');
  const block = '---\nstatus: draft\n---\n';
  text.insert(0, `${block}Words.`);
  const step: Y.Transaction[] = [];
  doc.on('afterTransaction', (transaction) => void step.push(transaction));
  doc.transact(() => {
    text.delete(0, block.length);
    for (let i = 0; i < 100_000; i++) text.insert(0, '---\nx');
  });

  expect(returnStrandedProperties(doc, `${block}Words.`, step, 'arrival')).toBe(false);
});

describe('an edit prepared on an older version', () => {
  type Edit = [from: string, to: string];
  const prepared = (page: ReturnType<typeof openPage>, ...edits: Edit[]) => {
    const writer = page.join();
    const known = Y.encodeStateVector(writer);
    for (const [from, to] of edits) editText(writer, from, to);
    return Y.encodeStateAsUpdate(writer, known);
  };

  test.each<{ where: string; edits: Edit[]; strands: boolean }>([
    { where: 'in the properties', edits: [['Ada', 'Ada Lovelace']], strands: true },
    { where: 'at the very top of the text', edits: [['\n# Plan', 'Hi.\n\n# Plan']], strands: true },
    {
      where: 'further down',
      edits: [
        ['First', 'Very first'],
        ['Very', 'Very, very'],
      ],
      strands: false,
    },
  ])('$where is told apart when the properties were written anew since', ({ edits, strands }) => {
    for (const mark of ['', BOM]) {
      const page = openPage(mark + PAGE);
      const update = prepared(page, ...edits);
      const app = page.join();
      expect(strandsLetters(page.rig.doc, update)).toBe(false);

      inPanel(app, (panel) => panel.patch({ status: 'done' }));
      page.receive(app);

      expect(strandsLetters(page.rig.doc, update)).toBe(strands);
      expect(page.source()).toBe(mark + PAGE.replace('draft', 'done'));
    }
  });

  test('may put a line above properties that had been written anew before', () => {
    const page = openPage(PAGE);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    page.receive(app);

    const update = prepared(page, ['---\nstatus', 'My plan\n---\nstatus']);

    expect(strandsLetters(page.rig.doc, update)).toBe(false);
  });

  test('goes on as before on a page without properties', () => {
    const page = openPage('First words.\n\nMore words.\n');
    const update = prepared(page, ['First words', 'First few words']);
    const writer = page.join();
    editText(writer, 'First words.', 'Hello.');
    page.receive(writer);

    expect(strandsLetters(page.rig.doc, update)).toBe(false);
  });
});

describe('pages on which nothing has to be put back', () => {
  test('a line that somebody puts above the properties stays there', () => {
    const page = openPage(PAGE);
    const app = page.join();
    const writer = page.join();
    writer.getText('source').insert(0, 'owner: Bob\n');
    inPanel(app, (panel) => panel.patch({ status: 'done' }));

    page.receive(app);
    page.receive(writer);

    expect(page.source()).toBe(`owner: Bob\n${PAGE.replace('draft', 'done')}`);
  });

  test('a line put above them after an app has written them anew stays there', () => {
    const page = openPage(PAGE);
    const app = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    page.receive(app);
    const writer = page.join();
    writer.getText('source').insert(0, 'owner: Bob\n');

    page.receive(writer);

    expect(page.source()).toBe(`owner: Bob\n${PAGE.replace('draft', 'done')}`);
  });

  test('properties that somebody moves below a line of their own stay there', () => {
    const page = openPage(PAGE);
    const writer = page.join();
    const text = writer.getText('source');
    const block = PAGE.replace(TEXT, '');
    text.delete(0, block.length);
    text.insert(0, 'My plan\n');
    editText(writer, 'First', 'Very first');
    text.insert('My plan\n'.length, block);

    page.receive(writer);

    expect(page.source()).toBe(`My plan\n${PAGE.replace('First', 'Very first')}`);
  });

  test('text between rules stays text when somebody deletes a line of it and the properties', () => {
    const text = 'Note: call Sam\n---\nplace: Rome\n---\n';
    const page = openPage(PAGE.replace(TEXT, text.replace('Sam\n', 'Sam\nLater.\n')));
    const writer = page.join();
    editText(writer, 'Later.\n', '');
    editText(writer, PAGE.replace(TEXT, ''), '');

    page.receive(writer);

    expect(page.source()).toBe(text);
  });

  test('letters typed into a value beside a change on the server stay where they are', () => {
    const page = openPage(PAGE);
    const typist = page.join();
    writeOnServer(page, 'Ada', 'Bob');
    editText(typist, 'draft', 'finished');

    page.receive(typist);

    expect(page.source()).toBe(PAGE.replace('Ada', 'Bob').replace('draft', 'finished'));
  });

  test('words that somebody goes on typing into the old block are left as they are typed', () => {
    const page = openPage(PAGE);
    const app = page.join();
    const typist = page.join();
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    page.receive(app);
    const text = typist.getText('source');
    const at = PAGE.indexOf('Ada');

    for (const [i, key] of [...'Dr. '].entries()) {
      text.insert(at + i, key);
      page.receive(typist);
    }

    expect(page.source()).toBe(`Dr. ${PAGE.replace('draft', 'done')}`);
  });

  test('a page that already stood without its properties when it was opened stays as it is', () => {
    const left = new Y.Doc();
    left.getText('source').insert(0, PAGE);
    const app = new Y.Doc();
    Y.applyUpdate(app, Y.encodeStateAsUpdate(left));
    editText(left, 'Ada', 'Bob');
    inPanel(app, (panel) => panel.patch({ status: 'done' }));
    Y.applyUpdate(left, Y.encodeStateAsUpdate(app));
    const stood = left.getText('source').toString();
    expect(stood).toMatch(/^Bob---\nstatus: done\n/);
    const page = openPage('');
    page.receive(left);
    const writer = page.join();
    writer.getText('source').insert(stood.length, 'More.\n');

    page.receive(writer);

    expect(page.source()).toBe(`${stood}More.\n`);
  });
});
