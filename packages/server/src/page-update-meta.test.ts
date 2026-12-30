import { updateYFragment } from '@tiptap/y-tiptap';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { mdManager, schema } from './md-manager.ts';
import { pageUpdateMeta } from './page-update-meta.ts';

const FIRST_SERVER_ID = 1;
const LAST_SERVER_ID = 2 ** 33;

function rebuild(server: Y.Doc, markdown: string): void {
  updateYFragment(
    server,
    server.getXmlFragment('default'),
    schema.nodeFromJSON(mdManager.parseWithFallback(markdown)),
    pageUpdateMeta(),
  );
}

function lineOf(document: Y.Doc): Y.XmlText {
  const paragraph = document.getXmlFragment('default').get(0);
  const text = paragraph instanceof Y.XmlElement && paragraph.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('The page has no line.');
  return text;
}

const serverIds = [FIRST_SERVER_ID, LAST_SERVER_ID];

test.each(
  serverIds.flatMap((serverId) => [
    { serverId, old: 'shipped', next: 'is on call' },
    { serverId, old: 'ab', next: 'xyz' },
    { serverId, old: '😀😀', next: '👍' },
  ]),
)(
  'words typed at once in front of $old and behind it stay whole on their side of $next (server ID $serverId)',
  ({ serverId, old, next }) => {
    const server = new Y.Doc();
    server.clientID = serverId;
    rebuild(server, `started ${old} now\n`);
    const person = new Y.Doc();
    person.clientID = 1000;
    Y.applyUpdate(person, Y.encodeStateAsUpdate(server));
    const known = Y.encodeStateVector(person);

    const line = lineOf(person);
    line.insert('started '.length + old.length, ' today');
    for (const [at, letter] of [...'already '].entries())
      line.insert('started '.length + at, letter);
    rebuild(server, `started ${next} now\n`);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(person, known));
    Y.applyUpdate(person, Y.encodeStateAsUpdate(server));

    expect(lineOf(server).toString()).toBe(`started already ${next} today now`);
    expect(lineOf(person).toString()).toBe(`started already ${next} today now`);
  },
);

test.each([
  ['cat', 'cats'],
  ['cat', 'car'],
  ['cat', 'chat'],
])(
  'changing %s to %s keeps the letters that both share, so a letter somebody deletes at once stays deleted',
  (old, next) => {
    const server = new Y.Doc();
    rebuild(server, `The ${old} sat\n`);
    const person = new Y.Doc();
    Y.applyUpdate(person, Y.encodeStateAsUpdate(server));
    const known = Y.encodeStateVector(person);

    lineOf(person).delete('The c'.length, 1);
    rebuild(server, `The ${next} sat\n`);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(person, known));

    expect(lineOf(server).toString()).toBe(`The ${next.replace('a', '')} sat`);
  },
);
