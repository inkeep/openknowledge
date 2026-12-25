import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { plainText, xmlTextContaining } from '../../../server/src/fragment-text.test-helper.ts';
import {
  attrsWithChangedProp,
  getElementJsxAttrs,
} from '../../src/editor/extensions/JsxComponentView';
import { SourceDirtyObserver } from '../../src/editor/extensions/source-dirty-observer';
import { headlessEditor } from '../../src/editor/headless-editor.test-helper';
import {
  agentWriteMd,
  awaitConvergedServerText,
  createDocument,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  schema,
  serializeFragment,
  type TestClient,
  type TestServer,
  unloadDocument,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const CALLOUT = '<Callout\n  title="small" />';

function pageWithLinks(link: string): string {
  return [link, '', `Before ${CALLOUT} Ready.`, '', 'Plain paragraph.', '', link, ''].join('\r\n');
}

async function publishPage(source: string): Promise<string> {
  const documentPath = `test-${crypto.randomUUID()}.md`;
  await createDocument(server, documentPath);
  await agentWriteMd(server, source, { documentPath, position: 'replace' });
  return documentPath;
}

async function publishClosedPage(source: string): Promise<string> {
  const documentPath = await publishPage(source);
  await server.sessionManager.closeAll(documentPath);
  await unloadDocument(server, documentPath, { whenLoaded: true });
  return documentPath;
}

async function visitPage(
  documentPath: string,
  visit: (editor: TestClient, peer: TestClient) => Promise<void>,
): Promise<void> {
  const clients: TestClient[] = [];
  try {
    const editor = await createTestClient(server.port, documentPath, { resetOnCleanup: false });
    clients.push(editor);
    const peer = await createTestClient(server.port, documentPath, { resetOnCleanup: false });
    clients.push(peer);
    await visit(editor, peer);
  } finally {
    await Promise.all(clients.map((client) => client.cleanup()));
  }
}

function typeAfter(editor: TestClient, prose: string, input: string): void {
  const text = xmlTextContaining(editor.fragment, prose);
  text.insert(plainText(text).indexOf(prose) + prose.length, input);
}

function endOfText(document: PmNode, text: string): number {
  const ends: number[] = [];
  document.descendants((node, position) => {
    if (node.isText && node.text === text) ends.push(position + node.nodeSize);
  });
  const [end] = ends;
  if (end === undefined || ends.length > 1) {
    throw new Error(`expected one text reading "${text}", found ${ends.length}`);
  }
  return end;
}

function editInEditor(client: TestClient, edit: (editor: Editor) => void): void {
  const editor = headlessEditor({
    content: yXmlFragmentToProseMirrorRootNode(client.fragment, schema).toJSON(),
    extensions: [...coreExtensions, SourceDirtyObserver],
  });
  edit(editor);
  client.doc.transact(() => {
    updateYFragment(client.doc, client.fragment, editor.state.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  });
}

function typeInEditorAfter(client: TestClient, text: string, input: string): void {
  editInEditor(client, ({ view, state }) =>
    view.dispatch(state.tr.insertText(input, endOfText(state.doc, text))),
  );
}

function changeCalloutType(client: TestClient, type: string): void {
  editInEditor(client, ({ view, state }) =>
    state.doc.descendants((node, position) => {
      const attrs = node.type.name === 'jsxComponent' ? getElementJsxAttrs(node.attrs) : null;
      if (attrs) {
        view.dispatch(
          state.tr.setNodeMarkup(
            position,
            null,
            attrsWithChangedProp(attrs, { props: [] }, 'type', type),
          ),
        );
      }
      return attrs === null;
    }),
  );
}

function parseErrors(client: TestClient): string[] {
  const reasons: string[] = [];
  yXmlFragmentToProseMirrorRootNode(client.fragment, schema).descendants((node) => {
    const reason = String(node.attrs.reason ?? '');
    if (node.type.name === 'rawMdxFallback' && !reason.startsWith('Unregistered component:')) {
      reasons.push(reason);
    }
  });
  return reasons;
}

async function readSource(editor: TestClient, peer: TestClient) {
  await awaitConvergedServerText(server, editor);
  const live = await awaitConvergedServerText(server, peer);
  await server.settleLocalFiles();
  return {
    live,
    saved: await server.readStoredHead(storedDocumentPath(editor.documentPath)),
    editingPeer: editor.ytext.toString(),
    readingPeer: peer.ytext.toString(),
  };
}

async function expectSource(editor: TestClient, peer: TestClient, expected: string): Promise<void> {
  expect(await readSource(editor, peer)).toEqual({
    live: expected,
    saved: expected,
    editingPeer: expected,
    readingPeer: expected,
  });
}

describe('Visual edits on mixed-ending pages', () => {
  test.each([
    ['inside', '[*Guide*](guide.md)'],
    ['outside', '*[Guide](guide.md)*'],
  ])(
    'typing beside a Callout preserves its LF with emphasis %s the links',
    async (_where, link) => {
      const source = pageWithLinks(link);
      const documentPath = await publishClosedPage(source);

      await visitPage(documentPath, async (editor, peer) => {
        await expectSource(editor, peer, source);
        const document = yXmlFragmentToProseMirrorRootNode(editor.fragment, schema);
        const inlineSources: unknown[] = [];
        document.descendants((node) => {
          if (node.type.name === 'jsxInline') inlineSources.push(node.attrs.sourceRaw);
        });
        expect(inlineSources).toEqual([CALLOUT]);
        typeAfter(editor, 'Ready.', 'x');
        await expectSource(editor, peer, source.replace('Ready.', 'Ready.x'));
      });
    },
  );

  test.each([
    [
      'after it with emphasis earlier in its paragraph',
      `Before *bold* ${CALLOUT} Ready.`,
      1,
      'Ready.',
    ],
    ['between emphasis and it', `Before *bold* and ${CALLOUT} Ready.`, 1, ' and'],
    ['after it with two blank lines above its paragraph', `Before ${CALLOUT} Ready.`, 2, 'Ready.'],
    [
      'after it with inline math beside it',
      `Before ${CALLOUT} Ready. <InlineMath formula="x^2" id="eq-1" />`,
      1,
      'Ready.',
    ],
    ['after it with an escaped character before it', `\\!${CALLOUT} Ready.`, 1, 'Ready.'],
    ['after it with an entity before it', `&amp;${CALLOUT} Ready.`, 1, 'Ready.'],
    ['after it with a picture before it', `See ![[pic.png]] and ${CALLOUT} Ready.`, 1, 'Ready.'],
    ['between it and a picture', `See ${CALLOUT} Ready. ![[pic.png]]`, 1, 'Ready.'],
  ])('typing %s preserves the Callout LF', async (_layout, paragraph, blankLines, prose) => {
    const above = Array.from({ length: blankLines }, () => '');
    const source = ['Intro.', ...above, paragraph, '', 'Plain paragraph.', ''].join('\r\n');
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      typeAfter(editor, prose, 'x');
      await expectSource(editor, peer, source.replace(prose, `${prose}x`));
    });
  });

  test.each([
    { edit: 'deleting', replacement: '', expected: 'Read.' },
    { edit: 'replacing', replacement: 'er', expected: 'Reader.' },
  ])(
    '$edit a letter beside a Callout preserves the surrounding source',
    async ({ replacement, expected }) => {
      const source = pageWithLinks('[*Guide*](guide.md)');
      const documentPath = await publishClosedPage(source);

      await visitPage(documentPath, async (editor, peer) => {
        await expectSource(editor, peer, source);
        const text = xmlTextContaining(editor.fragment, 'Ready.');
        const offset = plainText(text).indexOf('y.');
        editor.doc.transact(() => {
          text.delete(offset, 1);
          text.insert(offset, replacement);
        });
        await expectSource(editor, peer, source.replace('Ready.', expected));
      });
    },
  );

  test('deleting the last letter behind a Callout preserves the surrounding source when a space is left', async () => {
    const source = pageWithLinks('[*Guide*](guide.md)').replace('Ready.', 'x');
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      const text = xmlTextContaining(editor.fragment, ' x');
      text.delete(plainText(text).indexOf('x'), 1);
      await expectSource(editor, peer, source.replace(`${CALLOUT} x`, `${CALLOUT} `));
    });
  });

  test('typing beside a Callout saves on a page with a malformed tag and an over-indented list', async () => {
    const source = [
      `Before ${CALLOUT} Ready.`,
      '',
      '- item',
      '      over-indented cont',
      '',
      'Odd </Bar> tag.',
      '',
      'Plain paragraph.',
      '',
    ].join('\r\n');
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      typeAfter(editor, 'Plain paragraph.', 'x');
      const saved = expect.stringMatching(
        /^(?=[\s\S]*\r\n- item\r\n {6}over-indented cont\r\n)(?=[\s\S]*\r\nOdd <\/Bar> tag\.\r\n)[\s\S]*\r\nPlain paragraph\.x\r\n$/,
      );
      expect(await readSource(editor, peer)).toEqual({
        live: saved,
        saved,
        editingPeer: saved,
        readingPeer: saved,
      });
    });
  });

  test('typing before a Callout moves the intact tag and preserves the authored links', async () => {
    const source = pageWithLinks('[*Guide*](guide.md)');
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      typeAfter(editor, 'Before', 'x');
      await expectSource(editor, peer, source.replace('Before ', 'Beforex '));
    });
  });

  test.each([
    [
      'an inline Callout beside it',
      pageWithLinks('[*Guide*](guide.md)').replace(
        'Ready.',
        'and <Callout title="other" /> Ready.',
      ),
    ],
    [
      'a block Callout below it',
      pageWithLinks('[*Guide*](guide.md)').replace(
        'Plain paragraph.',
        'Plain paragraph.\r\n\r\n<Callout title="other" />',
      ),
    ],
  ])(
    'typing before a Callout preserves its LF with %s left untouched',
    async (_sibling, source) => {
      const documentPath = await publishClosedPage(source);

      await visitPage(documentPath, async (editor, peer) => {
        await expectSource(editor, peer, source);
        typeAfter(editor, 'Before', 'x');
        await expectSource(editor, peer, source.replace('Before ', 'Beforex '));
      });
    },
  );

  test.each([
    ['inside', '[*Guide*](guide.md)'],
    ['outside', '*[Guide](guide.md)*'],
  ])(
    'typing twice before a Callout preserves the tag with emphasis %s the links',
    async (_where, link) => {
      const source = pageWithLinks(link);
      const documentPath = await publishClosedPage(source);

      await visitPage(documentPath, async (editor, peer) => {
        await expectSource(editor, peer, source);
        typeAfter(editor, 'Before', 'x');
        await expectSource(editor, peer, source.replace('Before', 'Beforex'));
        typeAfter(editor, 'Beforex', 'z');
        await expectSource(editor, peer, source.replace('Before', 'Beforexz'));
      });
    },
  );

  test('typing in the next paragraph preserves the Callout and authored links', async () => {
    const initial = 'Plain paragraph.\r\n';
    const documentPath = await publishClosedPage(initial);
    const original = pageWithLinks('[*Guide*](guide.md)');
    const latest = original.replace('small', 'tiny');

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, initial);
      await agentWriteMd(server, original, { documentPath, position: 'replace' });
      await expectSource(editor, peer, original);
      await agentWriteMd(server, latest, { documentPath, position: 'replace' });
      await expectSource(editor, peer, latest);
      typeAfter(editor, 'Plain paragraph.', 'x');
      await expectSource(editor, peer, latest.replace('Plain paragraph.', 'Plain paragraph.x'));
    });
  });

  test('typing after reopening uses the dominant ending for a blank separator', async () => {
    const source = 'One\r\n\r\nTwo\n\n[*Guide*](guide.md)\n\nReady.x\n';
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, (editor, peer) => expectSource(editor, peer, source));
    await unloadDocument(server, documentPath, { whenLoaded: true });
    expect(server.hocuspocus.documents.has(documentPath)).toBe(false);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      typeAfter(editor, 'Ready.x', 'y');
      await expectSource(editor, peer, 'One\n\nTwo\n\n[*Guide*](guide.md)\n\nReady.xy\n');
    });
  });

  test('retargeting a link beside a Callout saves the new destination', async () => {
    const source = pageWithLinks('*[Guide](guide.md)*').replace(
      'Ready.',
      'Ready. [Details](old.md)',
    );
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      const document = yXmlFragmentToProseMirrorRootNode(editor.fragment, schema);
      const edit = new Transform(document);
      document.descendants((node, position) => {
        const link = node.marks.find(
          (mark) => mark.type.name === 'link' && mark.attrs.href === 'old.md',
        );
        if (node.isText && link) {
          edit.addMark(
            position,
            position + node.nodeSize,
            link.type.create({ ...link.attrs, href: 'new.md' }),
          );
        }
      });
      expect(edit.docChanged).toBe(true);
      editor.doc.transact(() => {
        updateYFragment(editor.doc, editor.fragment, edit.doc, {
          mapping: new Map(),
          isOMark: new Map(),
        });
      });

      const newLink = '[Details](new.md)';
      const containsNewLink = expect.stringContaining(newLink);
      expect(await readSource(editor, peer)).toEqual({
        live: containsNewLink,
        saved: containsNewLink,
        editingPeer: containsNewLink,
        readingPeer: containsNewLink,
      });
      expect(serializeFragment(peer.fragment)).toContain(newLink);
    });
  });
});

describe('Typing beside a component nested in a container', () => {
  test.each([
    {
      nested: 'a Callout inside a list item',
      block: '- item\n\n  <Callout type="info">\n    body line\n  </Callout>\n\n- next',
      text: 'item',
    },
    {
      nested: 'a Callout inside a blockquote',
      block: '> quote\n>\n> <Callout type="info">\n> body line\n> </Callout>',
      text: 'quote',
    },
    {
      nested: 'an unknown component inside a list item',
      block: '- item\n\n  <Unknown a="1">\n    body line\n  </Unknown>\n\n- next',
      text: 'item',
    },
    {
      nested: 'an unknown component inside a Callout',
      block:
        '<Callout type="info">\n  para\n\n  <Unknown a="1">\n    body line\n  </Unknown>\n</Callout>',
      text: 'para',
    },
    {
      nested: 'a Callout inside a Callout',
      block:
        '<Callout type="info">\n  para\n\n  <Callout type="warning">\n    body line\n  </Callout>\n</Callout>',
      text: 'para',
    },
    {
      nested: 'a Callout inside an ordered list item',
      block: '10) item\n\n    <Callout type="info">\n      body line\n    </Callout>\n\n11) next',
      text: 'item',
    },
    {
      nested: 'a Callout inside a blockquote inside a list item',
      block: '- item\n\n  > <Callout type="info">\n  > body line\n  > </Callout>\n\n- next',
      text: 'item',
    },
    {
      nested: 'a Callout inside a list item inside a blockquote',
      block: '> - item\n>\n>   <Callout type="info">\n>     body line\n>   </Callout>',
      text: 'item',
    },
    {
      nested: 'a Callout on the first line of a list item',
      block: '- <Callout type="info">\n    body line\n  </Callout>\n- item',
      text: 'item',
    },
    {
      nested: 'a multi-line expression inside a list item',
      block: "- item\n\n  {\n    'body line'\n  }\n\n- next",
      text: 'item',
    },
  ])('keeps the bytes of $nested', async ({ block, text }) => {
    const source = `# Nested\n\n${block}\n\nAfter.\n`;
    const documentPath = await publishPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      expect(parseErrors(editor)).toEqual([]);
      typeInEditorAfter(editor, text, 'Z');
      await expectSource(editor, peer, source.replace(text, `${text}Z`));
    });
  });
});

test.each([
  {
    where: 'at the top level',
    source: '# Notes\n\n<Callout type="note">\nFirst line.\n\nSecond line.\n</Callout>\n\nAfter.\n',
  },
  {
    where: 'in a list item',
    source: '- Item\n\n  <Callout type="note">\n  First line.\n  </Callout>\n\nAfter.\n',
  },
])(
  'A property changed on a Callout $where rewrites only its opening tag, and changing it back restores the page',
  async ({ source }) => {
    await visitPage(await publishPage(source), async (editor, peer) => {
      await expectSource(editor, peer, source);
      changeCalloutType(editor, 'warning');
      await expectSource(editor, peer, source.replace('type="note"', 'type="warning"'));
      changeCalloutType(editor, 'note');
      await expectSource(editor, peer, source);
    });
  },
);

describe('a line typed at the end of a page', () => {
  const FIRST_LINE = 'Start here:';
  const pageWith = (line: string) => `${FIRST_LINE}\n\n${line}\n`;

  function typeOnNewLine(client: TestClient) {
    const visual = headlessEditor({
      content: yXmlFragmentToProseMirrorRootNode(client.fragment, schema).toJSON(),
      extensions: coreExtensions,
    });
    const share = () =>
      client.doc.transact(() => {
        updateYFragment(client.doc, client.fragment, visual.state.doc, {
          mapping: new Map(),
          isOMark: new Map(),
        });
      });
    visual.commands.setTextSelection(FIRST_LINE.length + 1);
    visual.commands.splitBlock();
    return {
      line: () => visual.state.doc.child(1),
      type(text: string) {
        visual.commands.insertContent({ type: 'text', text }, { applyInputRules: true });
        share();
      },
      share,
      visual,
    };
  }

  test.each([
    { marker: '*', literal: '\\*', block: 'list', stored: '* ' },
    { marker: '-', literal: '\\-', block: 'list', stored: '- ' },
    { marker: '+', literal: '\\+', block: 'list', stored: '+ ' },
    { marker: '1.', literal: '1\\.', block: 'list', stored: '1. ' },
    { marker: '#', literal: '\\#', block: 'heading', stored: '#' },
    { marker: '>', literal: '\\>', block: 'blockquote', stored: '>' },
  ])(
    '"$marker" is stored as text, and with a space after it as an empty $block',
    async ({ marker, literal, block, stored }) => {
      const documentPath = await publishClosedPage(`${FIRST_LINE}\n`);
      await visitPage(documentPath, async (editor, peer) => {
        await expectSource(editor, peer, `${FIRST_LINE}\n`);
        const typist = typeOnNewLine(editor);
        typist.type(marker);
        await expectSource(editor, peer, pageWith(literal));

        typist.type(' ');
        await expect.poll(() => typist.line().type.name).toBe(block);
        typist.share();
        await expectSource(editor, peer, pageWith(stored));
      });
    },
  );

  test('a word that becomes a tag is stored as one', async () => {
    const documentPath = await publishClosedPage(`${FIRST_LINE}\n`);
    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, `${FIRST_LINE}\n`);
      const typist = typeOnNewLine(editor);
      typist.type('#this');
      await expectSource(editor, peer, pageWith('\\#this'));

      const { selection } = typist.visual.state;
      typist.visual.commands.insertContentAt(
        { from: selection.from - '#this'.length, to: selection.from },
        [
          { type: 'tag', attrs: { value: 'this' } },
          { type: 'text', text: ' ' },
        ],
      );
      typist.share();
      await expectSource(editor, peer, pageWith('#this'));
    });
  });
});
