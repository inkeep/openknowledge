import { describe, expect, test } from 'vitest';
import { registeredExec } from '../mcp/brain/exec-tool.test-helper.ts';
import { runBrainCommand } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';

const readable = '---\ntitle: Guide\ndescription: plain words\n---\n\nBody.\n';
const unreadable = '---\ntitle: Guide\ndescription: plain: words\n---\n\nBody.\n';

type Store = ReturnType<typeof memoryStore>;

const checked = (store: Store, command: string) =>
  runBrainCommand({ store, command, refuseUnreadableFrontmatter: true });

async function savedText(store: Store, path: string, command: string) {
  const result = await checked(store, command);
  expect(result.refusal).toBeUndefined();
  const document = result.changes?.documents.find((staged) => staged.path === path);
  return store.applyToHead(path, await store.stagedUpdateOf(document));
}

describe('exec writes that leave a page’s frontmatter unreadable', () => {
  test.each([
    [
      'sed -i adds an unquoted colon',
      "sed -i 's/^description: plain words/description: plain: words/' guide.md",
    ],
    [
      'a whole-page rewrite',
      "cat > guide.md <<'EOF'\n---\ntitle: Guide\ndescription: plain: words\n---\n\nBody.\nEOF",
    ],
    ['a new page', "printf -- '---\\ntitle: New\\ndescription: a b: c\\n---\\n' > fresh.md"],
    [
      'a new page reaching the frontmatter through appends',
      "printf -- '---\\n' > fresh.md && printf 'title: a: b\\n---\\n' >> fresh.md",
    ],
    [
      'a copy edited afterwards',
      "cp guide.md copy.md && sed -i 's/plain words/plain: words/' copy.md",
    ],
    ['an .mdx page', "printf -- '---\\ntitle: a: b\\n---\\n' > page.mdx"],
    [
      'an unreadable block rewritten into a different unreadable block',
      "sed -i 's/^title: Guide/title: Guide: two/' broken.md",
    ],
    ['a text file’s unreadable block copied into a page', 'cat notes.txt > page.md'],
    ['a text file renamed into a page', 'mv notes.txt notes.md'],
  ])('%s is refused and nothing is saved', async (_name, command) => {
    const store = memoryStore({
      'guide.md': readable,
      'broken.md': unreadable,
      'notes.txt': unreadable,
    });

    const result = await checked(store, command);

    expect(result.refusal?.code).toBe('invalid-frontmatter');
    expect(result.refusal?.detail).toContain('Nested mappings are not allowed in compact mappings');
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test('renaming a text file pins the version it checked when the mirror is behind', async () => {
    const store = memoryStore({ 'notes.txt': 'Body.\n' });
    store.editAfterMirror('notes.txt', (text) => text.insert(0, unreadable));

    const result = await checked(store, 'mv notes.txt notes.md');

    expect(result.refusal).toBeUndefined();
    expect(result.changes?.catalog.renamedDocs).toEqual([
      expect.objectContaining({ expectedVersion: expect.objectContaining({ seq: 1 }) }),
    ]);
  });

  test('editing a renamed text file keeps text the mirror has not seen', async () => {
    const store = memoryStore({ 'notes.txt': `${readable}Draft\n` });
    store.editAfterMirror('notes.txt', (text) => text.insert(text.length, 'Appended\n'));

    const result = await checked(
      store,
      "mv notes.txt notes.md && sed -i 's/Draft/Ready/' notes.md",
    );

    expect(result.refusal).toBeUndefined();
    const [rename] = result.changes?.catalog.renamedDocs ?? [];
    const [document] = result.changes?.documents ?? [];
    expect(rename?.expectedVersion).toEqual(document?.baseVersion);
    expect(store.applyToHead('notes.txt', await store.stagedUpdateOf(document))).toBe(
      `${readable}Ready\nAppended\n`,
    );
  });

  test('a renamed text file repaired later in the command is saved', async () => {
    const store = memoryStore({ 'notes.txt': unreadable });

    const result = await checked(
      store,
      "mv notes.txt notes.md && sed -i 's/plain: words/plain words/' notes.md",
    );

    expect(result.refusal).toBeUndefined();
    const [document] = result.changes?.documents ?? [];
    expect(store.applyToHead('notes.txt', await store.stagedUpdateOf(document))).toBe(readable);
  });

  test('a text file repaired, renamed and restored is refused', async () => {
    const store = memoryStore({ 'notes.txt': unreadable });

    const result = await checked(
      store,
      "sed -i 's/plain: words/plain words/' notes.txt && mv notes.txt notes.md && sed -i 's/plain words/plain: words/' notes.md",
    );

    expect(result.refusal).toMatchObject({ code: 'invalid-frontmatter', path: 'notes.md' });
    expect(result.changes).toBeUndefined();
  });

  test('the refusal names the page whose frontmatter broke', async () => {
    const store = memoryStore({ 'guide.md': readable, 'other.md': '# Other\n' });

    const result = await checked(
      store,
      "echo more >> other.md && sed -i 's/plain words/plain: words/' guide.md",
    );

    expect(result.refusal).toMatchObject({ code: 'invalid-frontmatter', path: 'guide.md' });
    expect(result.changes).toBeUndefined();
  });

  test.each([
    [
      'a quoted colon',
      `sed -i 's/^description: plain words/description: "plain: words"/' guide.md`,
      '---\ntitle: Guide\ndescription: "plain: words"\n---\n\nBody.\n',
    ],
    [
      'a colon with no space after it',
      "sed -i 's/plain words/plain:words at 10:30/' guide.md",
      '---\ntitle: Guide\ndescription: plain:words at 10:30\n---\n\nBody.\n',
    ],
    [
      'a body edit',
      "sed -i 's/Body/Text/' guide.md",
      '---\ntitle: Guide\ndescription: plain words\n---\n\nText.\n',
    ],
    [
      'frontmatter broken and repaired within one command',
      `sed -i 's/plain words/plain: words/' guide.md && sed -i 's/^description: plain: words/description: "plain: words"/' guide.md`,
      '---\ntitle: Guide\ndescription: "plain: words"\n---\n\nBody.\n',
    ],
  ])('%s is saved', async (_name, command, expected) => {
    const store = memoryStore({ 'guide.md': readable });

    expect(await savedText(store, 'guide.md', command)).toBe(expected);
  });

  test.each([
    ['an edit', "sed -i 's/Body/Text/' guide.md", unreadable.replace('Body', 'Text')],
    ['an append', "printf 'More.\\n' >> guide.md", `${unreadable}More.\n`],
  ])(
    'a page whose frontmatter was already unreadable still takes %s',
    async (_name, command, expected) => {
      const store = memoryStore({ 'guide.md': unreadable });

      expect(await savedText(store, 'guide.md', command)).toBe(expected);
    },
  );

  test('a body appended under an unreadable block that ends the page is saved', async () => {
    const bare = '---\ntitle: Guide\ndescription: plain: words\n---';
    const store = memoryStore({ 'guide.md': bare });

    expect(await savedText(store, 'guide.md', "printf '\\n\\nBody.\\n' >> guide.md")).toBe(
      `${bare}\n\nBody.\n`,
    );
  });

  test.each([
    ['copying it', 'cp guide.md copy.md'],
    ['copying it after an append', 'echo More >> guide.md && cp guide.md copy.md'],
    ['copying its folder', 'cp -r docs archive'],
    ['moving it over another page', 'mv docs/guide.md other.md'],
  ])(
    'a page whose frontmatter was already unreadable can be carried by %s',
    async (_name, command) => {
      const store = memoryStore({
        'guide.md': unreadable,
        'docs/guide.md': unreadable,
        'docs/fine.md': readable,
        'other.md': readable,
      });

      const result = await checked(store, command);

      expect(result.refusal).toBeUndefined();
      expect(result.changes?.documents.length).toBeGreaterThan(0);
    },
  );

  test.each([
    [
      'a YAML syntax error is told to quote the value',
      "sed -i 's/plain words/plain: words/' guide.md",
      'Quote a value that contains',
    ],
    [
      'a page opening with a horizontal rule is told to start differently',
      "printf -- '---\\nJust prose here.\\n---\\n\\nBody.\\n' > rule.md",
      'start it with a blank line or use `***`',
    ],
  ])('%s', async (_name, command, advice) => {
    const store = memoryStore({ 'guide.md': readable });

    const result = await checked(store, command);

    expect(result.refusal?.code).toBe('invalid-frontmatter');
    expect(result.refusal?.detail).toContain(advice);
  });

  test('a moved asset whose new name breaks a wiki link in a page’s frontmatter is refused', async () => {
    const store = memoryStore({ 'trip.md': '---\ngallery: [[img/logo.png]]\n---\n# Trip\n' }, [], {
      assets: { 'img/logo.png': { byteLength: 10, contentType: 'image/png' } },
    });

    const result = await checked(store, 'mv img/logo.png img/team{logo}.png');

    expect(result.refusal).toMatchObject({ code: 'invalid-frontmatter', path: 'trip.md' });
    expect(result.changes).toBeUndefined();
  });

  test('scanning a page for asset links cannot excuse the same broken block on another page', async () => {
    const store = memoryStore({ 'other.md': `${unreadable}img/logo.png` }, [], {
      assets: { 'img/logo.png': { byteLength: 10, contentType: 'image/png' } },
    });

    const result = await checked(
      store,
      `mv img/logo.png img/new.png && cat > new.md <<'EOF'\n${unreadable}EOF`,
    );

    expect(result.refusal).toMatchObject({ code: 'invalid-frontmatter', path: 'new.md' });
    expect(result.changes).toBeUndefined();
  });

  test('a link rewrite can leave the same unreadable block on its own page', async () => {
    const store = memoryStore({ 'trip.md': `${unreadable}[[img/logo.png]]` }, [], {
      assets: { 'img/logo.png': { byteLength: 10, contentType: 'image/png' } },
    });

    expect(await savedText(store, 'trip.md', 'mv img/logo.png img/new.png')).toBe(
      `${unreadable}[[img/new.png]]`,
    );
  });

  test('a file that is not a page is not checked', async () => {
    const store = memoryStore({});

    const result = await checked(store, "printf -- '---\\ntitle: a: b\\n---\\n' > notes.txt");

    expect(result.refusal).toBeUndefined();
  });

  test('a command run without the check, as Studio skill writes are, keeps the bytes it was given', async () => {
    const store = memoryStore({ 'guide.md': readable });

    const result = await runBrainCommand({
      store,
      command: "sed -i 's/plain words/plain: words/' guide.md",
    });

    expect(result.refusal).toBeUndefined();
    const [document] = result.changes?.documents ?? [];
    expect(store.applyToHead('guide.md', await store.stagedUpdateOf(document))).toBe(
      readable.replace('plain words', 'plain: words'),
    );
  });

  test('the agent exec tool refuses it and tells the agent how to repair it', async () => {
    const store = memoryStore({ 'guide.md': readable });

    const result = await registeredExec(store).handler({
      command: "cat guide.md > /dev/null && sed -i 's/plain words/plain: words/' guide.md",
    });

    expect(result.structuredContent).toMatchObject({
      exitCode: 1,
      error: {
        code: 'invalid-frontmatter',
        retryable: false,
        message: expect.stringContaining('Quote a value that contains'),
      },
    });
  });
});
