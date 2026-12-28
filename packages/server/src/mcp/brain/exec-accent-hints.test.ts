import { expect, test } from 'vitest';
import { refusingExecCommit } from '../../bash/commit-staged.test-helper.ts';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

function suggestedPaths(stderr: unknown): string[] {
  return Array.from(String(stderr).matchAll(/ so try ([ -~]+)\n/g), ([, path]) => path);
}

test('exec suggests a copyable path when a folder stores accents separately', async () => {
  const path = 'plans/Cafe\u0301 & [tea]/notes.md';
  const exec = registeredExec(memoryStore({ [path]: 'menu\n' }, [], { links: { menu: path } }));
  const miss = await exec.handler({ command: "cat 'plans/Café & [tea]/notes.md'" });
  const stderr = String(miss.structuredContent?.stderr);
  expect(miss.structuredContent).toMatchObject({ stdout: '', exitCode: 1 });
  expect(stderr).toContain('No such file or directory\n');
  expect(stderr).toContain(path);
  const suggested = suggestedPaths(stderr);
  expect(suggested).toHaveLength(1);
  const read = await exec.handler({ command: `cat ${suggested[0]}` });
  expect(read.structuredContent).toMatchObject({ stdout: 'menu\n', stderr: '', exitCode: 0 });
});

test.each([
  ['Café notes.md', 'Cafe\u0301 notes.md', 'Cafe notes.md'],
  ['Cafe\u0301, l\'été "x" $HOME `a`.md', 'Café, l\'été "x" $HOME `a`.md', 'Café.md'],
  ['Plans (old)/Café.md', 'Plans (old)/Cafe\u0301.md', 'other.md'],
  ['team/.é/notes.md', 'team/.e\u0301/notes.md', 'team/.x/notes.md'],
  ['カ\u3099イド 🍵.md', 'ガイド 🍵.md', 'カイド 🍵.md'],
  ['Café.md', 'Cafe\u0301.md', 'CafX.md'],
  ["x'y); rm -r plans; # Cafe\u0301.md", "x'y); rm -r plans; # Café.md", 'plans/tea.md'],
])(
  'the suggested path reaches %j in every place the shell takes a path',
  async (stored, typed, other) => {
    const exec = registeredExec(memoryStore({ [stored]: 'wanted\n', [other]: 'unrelated\n' }));
    const quoted = `'${typed.replaceAll("'", "'\\''")}'`;
    const miss = await exec.handler({ command: `cat ${quoted}` });
    const [path] = suggestedPaths(miss.structuredContent?.stderr);
    const reached = await exec.handler({
      command: `printf '%s\\n' ${path}; cat < ${path}; echo "$(cat ${path})" \`cat ${path}\`; [[ -f ${path} ]] && echo more >> ${path}`,
    });
    expect(reached.structuredContent).toMatchObject({
      stdout: `/brain/${stored}\nwanted\nwanted wanted\n`,
      stderr: '',
      exitCode: 0,
      wrote: [{ path: `/brain/${stored}`, op: 'update' }],
    });
  },
);

test('the suggested path delivers a picture like its plain name', async () => {
  const picture = "Cafe\u0301 l'été 🍵.png";
  const assets = { [picture]: { byteLength: 4, contentType: 'image/png' } };
  const exec = registeredExec(memoryStore({}, [], { assets }));
  const miss = await exec.handler({ command: `cat "Café l'été 🍵.png"` });
  const [path] = suggestedPaths(miss.structuredContent?.stderr);
  const suggested = await exec.handler({ command: `cat ${path}` });
  expect(suggested.structuredContent?.filesRead).toMatchObject([{ path: `/brain/${picture}` }]);
  const plain = await exec.handler({ command: `cat "/brain/${picture}"` });
  expect(suggested.content).toEqual(plain.content);
});

test.each([
  ['a page', 'echo new > The\u0301.md', 'The\u0301.md', 'Thé.md'],
  ['a folder above the page', 'mv a.md Cafe\u0301/a.md', 'Cafe\u0301/a.md', 'Café'],
  [
    'the last of many names',
    'for name in Un\u0303o De\u0301ux Tre\u0301s The\u0301; do echo new > $name.md; done',
    'The\u0301.md',
    'Thé.md',
  ],
])(
  'a write refused at its commit for %s suggests the existing entry without returning discarded output',
  async (_, command, refused, existing) => {
    const saved = { 'Uño.md': '1', 'Déux.md': '2', 'Trés.md': '3', 'Thé.md': '4', 'a.md': '5' };
    const exec = registeredExec(
      memoryStore(saved, ['Café']),
      refusingExecCommit('case-clash', refused, existing),
    );
    const result = await exec.handler({
      command: `echo hidden >&2; mkdir -p Cafe\u0301; ${command}`,
    });
    const { error, wrote, stderr } = result.structuredContent ?? {};
    expect(error).toMatchObject({ code: 'case-clash' });
    expect(wrote).toEqual([]);
    expect(stderr).toMatch(new RegExp(`^${existing} uses .+\n$`));
    const [path] = suggestedPaths(stderr);
    const listed = await registeredExec(memoryStore(saved, ['Café'])).handler({
      command: `ls -d ${path}`,
    });
    expect(listed.structuredContent?.stdout).toBe(`/brain/${existing}\n`);
  },
);

test.each([
  ['mkdir -p Cafe\u0301/child', 'Café'],
  ['echo new > Cafe\u0301', 'Café'],
])('%j refused by the shell suggests the existing link', async (command, existing) => {
  const store = memoryStore({ 'menu/tea.md': 'tea\n' }, ['menu'], {
    links: { [existing]: 'menu' },
  });
  const exec = registeredExec(store);
  const result = await exec.handler({ command: `echo hidden >&2; ${command}` });
  const { error, stderr } = result.structuredContent ?? {};
  expect(error).toMatchObject({ code: 'case-clash' });
  expect(stderr).toMatch(new RegExp(`^${existing} uses .+\n$`));
  const read = await exec.handler({ command: `cat ${suggestedPaths(stderr)[0]}/tea.md` });
  expect(read.structuredContent).toMatchObject({ stdout: 'tea\n', exitCode: 0 });
});

test('a refused write gets no suggestion for a name that only this command created', async () => {
  const exec = registeredExec(
    memoryStore({ 'a.md': 'saved' }),
    refusingExecCommit('case-clash', 'The\u0301.md', 'Thé.md'),
  );
  const result = await exec.handler({ command: 'echo a > Thé.md; echo b > The\u0301.md' });
  expect(result.structuredContent).toMatchObject({ error: { code: 'case-clash' } });
  expect(result.structuredContent?.stderr).toBeUndefined();
});

test('a missing child does not hide the suggestion for its folder', async () => {
  const exec = registeredExec(memoryStore({ 'Café/menu.md': 'tea\n' }, ['Café']));
  const check = await exec.handler({
    command: 'test -d Cafe\u0301; test -e Cafe\u0301/absent.md',
  });
  expect(suggestedPaths(check.structuredContent?.stderr)).toHaveLength(1);
  const both = await exec.handler({ command: 'test -d Cafe\u0301; cat Cafe\u0301/menu.md' });
  const paths = suggestedPaths(both.structuredContent?.stderr);
  expect(paths).toHaveLength(1);
  const read = await exec.handler({ command: `cat ${paths[0]}` });
  expect(read.structuredContent?.stdout).toBe('tea\n');
});

test('silent misses suggest at most three unambiguous paths and keep their exit codes', async () => {
  const exec = registeredExec(
    memoryStore({
      'Été.md': 'three',
      'E\u0301te\u0301.md': 'four',
      'Thé.md': 'five',
      'Prêt.md': 'six',
      'Goût.md': 'seven',
      'Maïs.md': 'eight',
    }),
  );
  const remove = await exec.handler({ command: 'rm -f Éte\u0301.md The\u0301.md' });
  expect(remove.structuredContent).toMatchObject({
    exitCode: 0,
    wrote: [],
    stderr: expect.stringMatching(/^Thé\.md .+\n$/),
  });
  const check = await exec.handler({
    command:
      'test -e The\u0301.md; [ -f Pre\u0302t.md ]; test -e Gou\u0302t.md; [ -f Mai\u0308s.md ]',
  });
  expect(check.structuredContent).toMatchObject({
    exitCode: 1,
    stderr: expect.stringMatching(/^(?:.+ so try .+\n){3}$/),
  });
});
