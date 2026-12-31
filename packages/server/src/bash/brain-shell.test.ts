import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { assetClassOfBytes } from '@inkeep/openknowledge-core/asset-type';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getCommandNames, getNetworkCommandNames, InMemoryFs } from 'just-bash/browser';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  BRAIN_COMMANDS,
  createBrainBash,
  EXEC_DEADLINE_MS,
  RefusingBaseFileSystem,
  runBrainCommand,
} from './brain-shell.ts';
import { ConnectionViews } from './connection-views.ts';
import {
  CONTAINMENT_ESCAPES as ESCAPES,
  CONTAINMENT_FIXTURE as FIXTURE,
} from './containment-corpus.test-helper.ts';
import { memoryStore, storedFilesOf } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';
import { execSettled, RefusalLog } from './refusals.ts';
import { SearchClock } from './search-clock.ts';

const refusedPath = (row: (typeof ESCAPES)[number]) =>
  row.refused instanceof RegExp ? expect.stringMatching(row.refused) : (row.refused ?? row.target);

describe('reader-only sizing', () => {
  test.each(['head -n 1', 'tail -n 1', 'grep -F one', 'grep -E o.e'])(
    '%s reads a cold document once while ordinary stat remains exact',
    async (command) => {
      const store = memoryStore({ 'fresh.md': { content: 'one\ntwo\n', mirrored: false } });
      const project = new CrdtFileSystem(store);
      const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
      const result = await execSettled(bash, `${command} fresh.md`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(command.startsWith('tail') ? 'two\n' : 'one\n');
      expect(store.counts.headReads).toBe(1);
      expect(project.readLog()).toEqual([
        { path: 'fresh.md', documentPath: 'fresh.md', version: { epoch: 'e1', seq: 1 } },
      ]);
      expect((await execSettled(bash, 'stat -c %s fresh.md')).stdout).toBe('8\n');
    },
  );
});

describe('search pattern size', () => {
  const LIMIT = 16_384;
  const run = (pattern: string, command: string) =>
    runBrainCommand({
      store: memoryStore({ 'a.md': 'start\nend\n', 'pattern.txt': pattern }),
      command,
    });

  test.each([
    ['grep -f pattern.txt a.md', 'bash'],
    ['grep "$(cat pattern.txt)" a.md', 'bash'],
    ['rg -f pattern.txt a.md', 'bash'],
    ['sed -i "s/$(cat pattern.txt)/x/" a.md', 'sed'],
    ['awk -v p="$(cat pattern.txt)" \'$0 ~ p\' a.md', 'awk'],
  ])('%s is refused as exec-budget-exceeded past the limit', async (command, prefix) => {
    const result = await run('q'.repeat(LIMIT + 1), command);
    expect(result.refusal).toMatchObject({
      code: 'exec-budget-exceeded',
      detail:
        '16,384 UTF-16 code units in one regular expression or combined pattern list, before and after translation',
    });
    expect(result.stderr).toBe(
      `${prefix}: regular expression pattern length limit exceeded (${LIMIT})\n`,
    );
    expect(result.stdout).toBe('');
    expect(result.changes).toBeUndefined();
  });

  test.each([
    ['grep', 'grep "$(cat pattern.txt)" a.md; echo after'],
    ['sed', 'sed -i "s/$(cat pattern.txt)/x/" a.md; echo after'],
  ])('a write before a %s refusal is not applied', async (_, refused) => {
    const result = await run('q'.repeat(LIMIT + 1), `echo staged >> a.md; ${refused}`);
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  test('a pattern at the limit still searches', async () => {
    const result = await run(
      `start|${'q'.repeat(LIMIT - 'start|'.length)}`,
      'grep -cE -f pattern.txt a.md',
    );
    expect(result.refusal).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('1\n');
    expect(result.exitCode).toBe(0);
  });
});

describe('shell commands behave as bash does', () => {
  test.each([
    [`cd old; rm -rf ''`, 0, ''],
    [`cd old; name=; rm -rf "$name" missing.md`, 0, ''],
    [`cd old; rm -r ''`, 0, "rm: cannot remove '': No such file or directory\n"],
  ])('%s deletes nothing', async (command, exitCode, stderr) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'old/a.md': 'a', 'old/s/b.md': 'b' }),
      command,
    });
    expect(result).toMatchObject({ exitCode, stdout: '', stderr });
    expect(result.changes?.wrote).toEqual([]);
  });

  test('rm -rf with an empty name beside a page deletes that page', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'old/a.md': 'a', 'old/b.md': 'b' }),
      command: `cd old; rm -rf '' b.md`,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(result.changes?.wrote).toEqual([{ path: 'old/b.md', op: 'delete' }]);
  });

  const notes = { 'notes/a.md': 'a', 'notes/my plans/c.md': 'c', 'notes/old/b.md': 'b' };

  test.each([
    [`find notes -type f ! -path 'notes/old/*' -delete`, ['notes/a.md', 'notes/my plans/c.md']],
    [`find notes -type f ! -path 'notes/my\\ plans/*' -delete`, ['notes/a.md', 'notes/old/b.md']],
    [`find notes -ipath 'NOTES/old/*' -delete`, ['notes/old/b.md']],
    [
      `find notes -path notes/old -prune -o -type f -exec rm {} +`,
      ['notes/a.md', 'notes/my plans/c.md'],
    ],
  ])('%s deletes only what it names', async (command, deleted) => {
    const result = await runBrainCommand({ store: memoryStore(notes), command });
    expect(result.exitCode).toBe(0);
    expect(result.changes?.wrote).toEqual(deleted.map((path) => ({ path, op: 'delete' })));
  });

  test.each([
    [`find notes -path 'notes/old/*'`, 'notes/old/b.md\n'],
    [`find notes -name 'my\\ plans'`, 'notes/my plans\n'],
    [`grep -rl --include='c\\.md' c notes`, 'notes/my plans/c.md\n'],
  ])('%s lists what it names', async (command, stdout) => {
    const result = await runBrainCommand({ store: memoryStore(notes), command });
    expect(result).toMatchObject({ exitCode: 0, stdout, stderr: '' });
  });

  test('sort -z puts items in order', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `printf 'b\\0é c\\0a' | sort -z | tr '\\0' ,`,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'a,b,é c,', stderr: '' });
  });

  const found = {
    'notes/Café Menü.md': 'new',
    "notes/Don't Panic.md": 'old',
    'notes/s/Q1 Plan.md': 'old é',
    'notes/s/b.md': 'new',
  };
  const old = ["notes/Don't Panic.md", 'notes/s/Q1 Plan.md'];
  const others = ['notes/Café Menü.md', 'notes/s/b.md'];

  test.each([
    [`-exec grep -q old {} \\; -delete`, old],
    [`! -exec grep -q old {} \\; -delete`, others],
    [`-exec grep -q old {} \\; -exec rm {} \\;`, old],
    [`-exec grep -q old {} \\; -o -name '*.md' -exec rm {} \\;`, others],
    [`-exec grep -q old {} \\; -exec grep -q é {} \\; -delete`, ['notes/s/Q1 Plan.md']],
    [`-exec missing-command {} \\; -delete`, []],
    [`! -exec missing-command {} \\; -delete`, []],
    [`! -exec grep --missing-option old {} \\; -delete`, []],
    [`! -exec grep -qA x old {} \\; -delete`, []],
    [`! -exec grep -qf missing.txt {} \\; -delete`, []],
    [`! -exec grep -qf {}.words {} \\; -delete`, []],
    [`! -exec grep -q old {} -m \\; -delete`, []],
    [`! -exec grep -q old {}/unreadable.md \\; -delete`, []],
    [`! -exec rg -qf missing.txt {} \\; -delete`, []],
    [`! -exec rg -q -t missing-type old {} \\; -delete`, []],
    [`! -exec sed -n '/old/q1' {} \\; -delete`, []],
    [`! -exec test -f {}.bak \\; -delete`, [...old, ...others]],
  ])("find notes -name '*.md' %s deletes only the pages it selects", async (actions, deleted) => {
    const result = await runBrainCommand({
      store: memoryStore(found),
      command: `find notes -name '*.md' ${actions}`,
    });
    expect(result.changes?.wrote).toHaveLength(deleted.length);
    expect(result.changes?.wrote).toEqual(
      expect.arrayContaining(deleted.map((path) => ({ path, op: 'delete' }))),
    );
  });

  test.each([
    [`-name archive -prune -o -name '*.md' -delete`, ['a.md', 'notes/b.md'], 0, ''],
    [`-name '*.md' -delete -o -name archive -prune`, ['a.md', 'notes/b.md'], 0, ''],
    [
      `-path ./archive -prune -o -name '*.md' -delete`,
      ['a.md', 'notes/b.md', 'notes/archive/e.md'],
      0,
      '',
    ],
    [`-mindepth 1 -type d -prune -o -name '*.md' -delete`, ['a.md'], 0, ''],
    [`-name archive -prune -o -name '*.md' ! -exec grep -q b {} \\; -delete`, ['a.md'], 1, ''],
    [
      `-type d -exec test -e {}/keep.md \\; -prune -o -name '*.md' -exec rm {} \\;`,
      ['a.md', 'notes/b.md', 'notes/archive/e.md'],
      1,
      '',
    ],
    [
      `-type d -exec test -e {}/keep.md \\; -prune -o -name '*.md' -delete`,
      ['a.md', 'notes/b.md', 'notes/archive/e.md'],
      1,
      '',
    ],
    [
      `-name archive -exec missing-command {} \\; -prune -o -name '*.md' -delete`,
      ['a.md', 'notes/b.md'],
      127,
      'bash: missing-command: command not found\n'.repeat(2),
    ],
    [`-name archive -prune -o -name -depth -o -name '*.md' -delete`, ['a.md', 'notes/b.md'], 0, ''],
    [
      `-path './notes*' -name archive -prune -o -path './notes*' -delete`,
      ['notes/b.md'],
      1,
      "find: cannot delete './notes': ENOTEMPTY: directory not empty, rm '/notes'\n",
    ],
  ])(
    'find . %s deletes nothing in the folder it skips',
    async (expression, deleted, exitCode, stderr) => {
      const result = await runBrainCommand({
        store: memoryStore({
          'a.md': 'a',
          'archive/keep.md': 'c',
          'archive/s/d.md': 'd',
          'notes/archive/e.md': 'e',
          'notes/b.md': 'b',
        }),
        command: `find . ${expression}`,
      });
      expect(result).toMatchObject({ exitCode, stdout: '', stderr });
      expect(result.changes?.wrote).toHaveLength(deleted.length);
      expect(result.changes?.wrote).toEqual(
        expect.arrayContaining(deleted.map((path) => ({ path, op: 'delete' }))),
      );
    },
  );

  test('find -exec runs the command of a folder once beside -delete', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'log.md': 'start\n', 'notes/a.md': 'a', 'notes/keep/k.md': 'k' }),
      command: `find notes -type d -exec sh -c 'echo "$1" >> log.md; test -e "$1/k.md"' _ {} \\; -prune -o -name '*.md' -delete; cat log.md`,
    });
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: 'start\nnotes\nnotes/keep\n',
      stderr: '',
    });
    expect(result.changes?.wrote).toHaveLength(2);
    expect(result.changes?.wrote).toEqual(
      expect.arrayContaining([
        { path: 'notes/a.md', op: 'delete' },
        expect.objectContaining({ path: 'log.md' }),
      ]),
    );
  });

  test.each(['grep -q', 'rg -q'])(
    'find ! -exec %s reads the page whose name holds a pattern sign',
    async (search) => {
      const result = await runBrainCommand({
        store: memoryStore({
          'notes/Plan [draft].md': 'keep',
          'notes/Q[1].md': 'new',
          'notes/Q1.md': 'keep',
          'notes/what?.md': 'keep',
          'notes/whats.md': 'new',
        }),
        command: `find notes -name '*.md' ! -exec ${search} keep {} \\; -delete`,
      });
      expect(result.changes?.wrote).toHaveLength(2);
      expect(result.changes?.wrote).toEqual(
        expect.arrayContaining([
          { path: 'notes/Q[1].md', op: 'delete' },
          { path: 'notes/whats.md', op: 'delete' },
        ]),
      );
    },
  );

  test('find -exec grep -q {} \\; -print lists only the pages that hold the text', async () => {
    const result = await runBrainCommand({
      store: memoryStore(found),
      command: `find notes -name '*.md' -exec grep -q old {} \\; -print`,
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stdout: "notes/Don't Panic.md\nnotes/s/Q1 Plan.md\n",
      stderr: '',
    });
  });

  test.each([
    ['cat é.md missing.md 2>/dev/null', 'grün 日本\n', 1],
    ['cat é.md missing.md 2>/dev/null | cat', 'grün 日本\n', 0],
    ['x=$(cat é.md missing.md 2>/dev/null); echo "$x"', 'grün 日本\n', 0],
    ['cat é.md ö.md 2>&1', 'grün 日本\ncat: ö.md: No such file or directory\n', 1],
    ['cat é.md ö.md > o.md 2>&1; cat o.md', 'grün 日本\ncat: ö.md: No such file or directory\n', 0],
  ])('%s keeps what it found', async (command, stdout, exitCode) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'é.md': 'grün 日本\n' }),
      command,
    });
    expect(result).toMatchObject({ exitCode, stdout, stderr: '' });
  });

  test.each([
    `grep -rlZ old notes | xargs -0 rm`,
    `grep -rl --null old notes | sort -z | xargs -0 rm`,
    `find notes -name '*.md' -print0 | sort -z | while IFS= read -r -d '' f; do grep -q old "$f" && rm "$f"; done`,
  ])('%s reaches each page whose text holds "old"', async (command) => {
    const result = await runBrainCommand({ store: memoryStore(found), command });
    expect(result.stderr).toBe('');
    expect(result.changes?.wrote).toEqual(old.map((path) => ({ path, op: 'delete' })));
  });

  test.each([
    `find old -name '*.md' | xargs -I {} rm -f "{}"`,
    `find old -name '*.md' | xargs -I{} rm -f {}`,
    `find old -name '*.md' -print0 | xargs -0I{} rm -f {}`,
  ])('%s deletes only the page found', async (command) => {
    const result = await runBrainCommand({
      store: memoryStore({ "old/Team  O'Brien's Plan $$.md": 'draft', 'Plan.md': 'current' }),
      command,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(result.changes?.wrote).toEqual([
      { path: "old/Team  O'Brien's Plan $$.md", op: 'delete' },
    ]);
  });

  test.each([
    ['xargs -I {} echo {}', '  a "b" \\n\r\n\nc', 'a "b" \\n\nc\n', 0],
    ["xargs -I @ echo 'x@y@'", 'US$$ $&\n', 'xUS$$ $&yUS$$ $&\n', 0],
    ['xargs -n1 -P4 echo', 'a b\n', 'a\nb\n', 0],
    ["xargs -d'\\n' -n1 echo", 'a b\nc\n', 'a b\nc\n', 0],
    ['xargs echo', "it's  $$\n", "it's $$\n", 0],
    ['xargs echo ran', '', '', 0],
    ['xargs -d ab echo', 'cabd\n', 'c d\n', 0],
    ["xargs -n 1 sh -c 'echo $0; exit $0'", '3 0\n', '3\n0\n', 3],
  ])('%s on %j', async (command, stdin, stdout, exitCode) => {
    expect(await runBrainCommand({ store: memoryStore({}), command, stdin })).toMatchObject({
      stdout,
      exitCode,
    });
  });

  test.each([
    `find old -name 'C*' | while read -r f; do rm -f "$f"; done`,
    `find old -name 'C*' -print0 | while IFS= read -r -d '' f; do rm -f "$f"; done`,
    `mapfile -t pages < <(find old -name 'C*'); rm -f "\${pages[@]}"`,
    `find old -name 'C*' -exec sh -c 'for p; do rm -f "$p"; done' _ {} +`,
    `find old -name 'C*' -exec sh -c 'rm -f "{}"' \\;`,
    `find old -name 'C*' | tr '\\n' '\\0' | xargs -0 rm -f`,
    `find old -name 'C*' | tr '\\012' '\\000' | xargs -0 rm -f`,
  ])('%s deletes only the page found', async (command) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'old/Café  日本 🎉.md': 'draft', 日本: 'keep', '🎉.md': 'keep' }),
      command,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(result.changes?.wrote).toEqual([{ path: 'old/Café  日本 🎉.md', op: 'delete' }]);
  });

  test('for p; do rm -rf "$p" does not take an empty argument for the current folder', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'old/a.md': 'a', 'old/b.md': 'b' }),
      command: `cd old; sh -c 'for p; do rm -rf "$p"; done' _ '' a.md`,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(result.changes?.wrote).toEqual([{ path: 'old/a.md', op: 'delete' }]);
  });

  test('find -exec mv {} {}.bak renames each page', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a b.md': 'one\n', 'US$$ $&.md': 'two\n' }),
      command: `find . -name '*.md' -exec mv {} {}.bak \\; ; cat 'a b.md.bak' 'US$$ $&.md.bak'`,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'one\ntwo\n', stderr: '' });
  });

  test.each([
    `read -r hit < /dev/null`,
    `read -r hit < <(grep -h absent *.md)`,
    `mapfile -t hit < <(grep -h absent *.md)`,
  ])('%s takes no page name from the loop around it', async (command) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': '', 'b.md': '', 'c.md': '' }),
      command: `printf '%s\\n' *.md | while read -r f; do ${command}; echo "$f[$hit]"; done`,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'a.md[]\nb.md[]\nc.md[]\n' });
  });

  test.each([
    [`tr ' /' '-_'`, 'Q1 Plan/é', 'Q1-Plan_é'],
    [`tr ' _' '--'`, 'Q1 Plan_é', 'Q1-Plan-é'],
    [`read a b; printf '[%s]' "$a" "$b" "\${#a}"`, 'é\\ü  x y \n', '[éü][x y][2]'],
    [`IFS=: read -ra w; printf '[%s]' "\${w[@]}"`, 'é::日 本\n', '[é][][日 本]'],
    [`read -rn2 a; read -rN1 b; printf '[%s]' "$a" "$b"`, '日🎉é', '[日🎉][é]'],
    [`while read -r a; do last=$a; done; printf '[%s]' "$a" "$last"`, 'é\nü', '[ü][é]'],
    [`read -r a; printf '[%s]' "$a"`, '', '[]'],
    [`printf 'é \\xff\\n' | { read -r a; [ "$a" = 'é ÿ' ] && echo kept; }`, '', 'kept\n'],
    [`read -ru3 a 3<<< 'Ã©'; printf '%s' "\${#a}"`, '', '2'],
    [`echo 'Ã©' > n.md; read -r a <> n.md; printf '%s' "\${#a}"`, '', '2'],
    [`f() { read -r a; }; f 3<<< 'Ã©' <&3; printf '%s' "\${#a}"`, '', '2'],
    [
      `f() { read -r a; }; while read -r x; do f <<< é; printf '%s' "$x\${#a}"; done 3<<< 'é' <&3`,
      '',
      'é1',
    ],
    [`mapfile -t -d é:: a; printf '[%s]' "\${a[@]}"`, 'a:bé::cé::', '[a:b][c]'],
    [
      `set -- 'a  b' '' '*' é; for p; do printf '[%s]' "$p"; done; echo "$p"`,
      '',
      '[a  b][*][é]é\n',
    ],
    [
      `f() { for p do printf '[%s]' "$p"; done; }; f 1 2 3 4 5 6 7 8 9 'ten 10'`,
      '',
      '[1][2][3][4][5][6][7][8][9][ten 10]',
    ],
    [`set --; for p; do echo ran; done`, '', ''],
    [`tr '\\0-\\037' _`, 'é\tü\n', 'é_ü_'],
    [`tr -d '\\015'`, 'é\r\n', 'é\n'],
    [`tr -s '\\012' ' '`, 'é\n\nü', 'é ü'],
    [`tr -cs a-zé '\\n'`, 'café, thé', 'café\nthé'],
    [`tr -d '\\200-\\377'`, 'café 日', 'caf '],
    [`tr -d é '\\200'`, 'èé', 'è'],
    [`tr é e '\\200'`, 'é', 'e'],
  ])('%s on %j keeps characters whole', async (command, stdin, stdout) => {
    expect(await runBrainCommand({ store: memoryStore({}), command, stdin })).toMatchObject({
      stdout,
      stderr: '',
      exitCode: 0,
    });
  });

  test('ls prints names without asking for the size or date of any page, and still does when they show', async () => {
    const files = { 'a.md': 'a\n', 'sub/b.md': 'bb\n', 'sub/deep/c.md': 'c\n' };
    const store = memoryStore(files, ['sub', 'sub/deep']);
    const listed = await runBrainCommand({
      store,
      command:
        'ls; ls -a sub; ls -1Fh .; ls -R sub; ls -d sub; ls *.md; ls -r -- sub; ls missing; ls sub/b.md',
    });
    expect(listed.stdout).toBe(
      [
        'a.md\nsub',
        '.\n..\nb.md\ndeep',
        'a.md\nsub/',
        'sub:\nb.md\ndeep\n\nsub/deep:\nc.md',
        'sub',
        'a.md',
        'deep\nb.md',
        'sub/b.md\n',
      ].join('\n'),
    );
    expect(listed.stderr).toBe('ls: missing: No such file or directory\n');
    expect(store.calls.statStoredHeads).toBe(0);

    for (const dated of [
      'ls -l sub',
      'ls -lh sub',
      'ls -lt sub',
      'ls -S sub',
      'ls -t sub',
      'ls -ld sub',
    ]) {
      const store = memoryStore(files, ['sub', 'sub/deep']);
      const printed = await runBrainCommand({ store, command: dated });
      expect([dated, store.calls.statStoredHeads > 0]).toEqual([dated, true]);
      expect(printed.exitCode).toBe(0);
    }
  });

  test('cd, tests for a kind and redirects ask for no size or date', async () => {
    const files = { 'a.md': 'a\n', 'sub/b.md': 'bb\n', 'sub/deep/c.md': 'c\n' };
    const store = memoryStore(files, ['sub', 'sub/deep']);
    const result = await runBrainCommand({
      store,
      command:
        'pushd sub/deep > /dev/null && popd > /dev/null && cd sub && ls && [ -d deep ] && [[ -f b.md && ! -d b.md ]] && echo new > /brain/new.md && echo more >> /brain/a.md && test -r b.md && pwd',
    });
    expect(result).toMatchObject({ stdout: 'b.md\ndeep\n/brain/sub\n', stderr: '', exitCode: 0 });
    expect(result.changes?.documents.map(({ path }) => path)).toEqual(['a.md', 'new.md']);
    expect(store.calls.statStoredHeads).toBe(0);

    await runBrainCommand({ store, command: '[ -s a.md ]' });
    expect(store.calls.statStoredHeads).toBeGreaterThan(0);
  });

  test.each([
    ['until the command learns of it', '[ -f gone.md ] && echo there', 'there\n'],
    ['no more once it did', 'stat a.md > /dev/null; [ -f gone.md ] || echo gone', 'gone\n'],
    ['without a size', '[ -s gone.md ] || echo empty', 'empty\n'],
  ])('a page deleted since the command started is a file %s', async (_when, command, stdout) => {
    const store = memoryStore({ 'a.md': 'a\n', 'gone.md': 'gone\n' });
    const catalogSnapshot = () => {
      const listed = store.registry.catalogSnapshot();
      store.remove('gone.md');
      return listed;
    };
    const result = await runBrainCommand({
      store: { ...store, registry: { ...store.registry, catalogSnapshot } },
      command,
    });
    expect(result).toMatchObject({ stdout, stderr: '' });
  });

  test.each([
    ['a glob in a folder it entered', 'cd big && grep -l word *.md', [300]],
    ['a glob of a path', 'grep -l word big/*.md', [300]],
    ['one page of a folder it never listed', 'grep -l word big/p0.md', [128]],
  ])('a search over %s asks for sizes and dates in one question', async (_, command, questions) => {
    const pages = Object.fromEntries(
      Array.from({ length: 300 }, (_, index) => [`big/p${index}.md`, 'word\n']),
    );
    const store = memoryStore(pages, ['big']);
    const asked: number[] = [];
    const statStoredHeads: typeof store.corpus.statStoredHeads = (names, ids) => {
      asked.push(names.length);
      return store.corpus.statStoredHeads(names, ids);
    };
    const result = await runBrainCommand({
      store: { ...store, corpus: { ...store.corpus, statStoredHeads } },
      command,
    });
    expect(result.exitCode).toBe(0);
    expect(asked).toEqual(questions);
  });

  test('a listing by name leaves what later commands ask for as it is, and lists no page found missing', async () => {
    const files = { 'a.md': 'a\n', 'gone.md': 'gone\n' };
    const store = memoryStore(files, [], { links: { 'link.md': 'a.md' } });
    const recordedTimes = vi.fn(() => {
      throw new Error('names need no recorded times');
    });
    const statStoredHeads: typeof store.corpus.statStoredHeads = async (names, ids) => {
      const found = new Map(await store.corpus.statStoredHeads(names, ids));
      found.delete(storedDocumentPath('gone.md'));
      return found;
    };
    const result = await runBrainCommand({
      store: {
        ...store,
        registry: { ...store.registry, recordedTimes },
        corpus: { ...store.corpus, statStoredHeads },
      },
      command: 'ls -F; stat -c %s a.md; stat gone.md; ls -d gone.md',
    });
    expect(result).toMatchObject({
      stdout: 'a.md\ngone.md\nlink.md@\n2\n',
      stderr:
        "stat: cannot stat 'gone.md': No such file or directory\nls: cannot access 'gone.md': No such file or directory\n",
    });
    expect(recordedTimes).not.toHaveBeenCalled();
  });

  test('ls -la dates the listed folder as ls -ld does', async () => {
    const result = await runBrainCommand({
      store: memoryStore({
        'sub/item.md': { content: 'page', modifiedAt: new Date(2020, 3, 4, 12).getTime() },
        'root.md': { content: 'root', modifiedAt: new Date(2021, 5, 6, 12).getTime() },
      }),
      command: 'ls -la sub; ls -ld sub; ln -s sub alias; ls -la alias/',
    });

    expect(result.exitCode).toBe(0);
    const [, current, , , sub, , linked] = result.stdout.split('\n');
    expect(sub).toContain('Apr  4  2020 sub');
    expect(current).toBe(sub.replace(/ sub$/, ' .'));
    expect(linked).toBe(current);
  });

  const run = (command: string, stdin?: string) =>
    runBrainCommand({
      store: memoryStore({
        'a.md': 'one\ntwo\nthree\nfour\n',
        'b.md': 'abcdef',
        '.agents/skills/x/SKILL.md': 'needle\n',
        'plain.md': 'needle\n',
      }),
      command,
      stdin,
    });

  test.each([
    ["sed -E 's/^|$/x/g'", 'é\n山\n🌍\n', 'xéx\nx山x\nx🌍x\n'],
    ["sed -E 's/^|a/X/g'", 'éa\n', 'XéX\n'],
    ["sed -E 's/^|[^a-z]/_/g'", 'éaé\n', '_a_\n'],
    ["sed 's/foo/bar/iI'", 'Foo\n', 'bar\n'],
    ["sed 's/a/A/i;s//X/'", 'a\n', 'X\n'],
    ["sed -n 's/a/A/i;//p'", 'a\n', 'A\n'],
    ["sed 's/a{2}/b/'", 'a aa\n', 'a b\n'],
    ["sed 's/\\{\\{a\\}\\}/b/;s/{2}/c/'", '{{a}} {2}\n', 'b c\n'],
    ["sed 's/two$\\|x/2/'", 'two\n', '2\n'],
    ["sed ':a s/x/y/;ta'", 'xx\n', 'yy\n'],
    ["sed 's/ */-/2g'", 'éa\n', 'é-a-\n'],
    ["sed -n 's/a/b/ p'", 'a\nc\n', 'b\n'],
    ["sed 's/a/b/ 2g'", 'aa\naa\n', 'ab\nab\n'],
    ["sed -e 'R plain.md' -e 'N'", 'a\nb\nc', 'needle\na\nb\nc'],
    ["sed 's/\\<red\\>/blue/g'", 'redé éred red\n', 'redé éred blue\n'],
    ["sed 's/\\<été\\>/hiver/g'", 'l’été\n', 'l’hiver\n'],
    ["sed 's/\\bCaf\\b/Tin/g'", 'Caf Café, Café Caf.\n', 'Tin Café, Café Tin.\n'],
    ["sed 's/\\b2024\\b/2025/g'", '2024年と第2024章\n', '2025年と第2025章\n'],
    [
      "sed 's/\\bAPI\\b/SDK/g'",
      '请使用API调用 API를 API_2 APIé\n',
      '请使用SDK调用 SDK를 API_2 APIé\n',
    ],
    ["sed 's/\\>\\</ /g'", '新Cafe\u0301_2号\n', '新 Cafe\u0301_2 号\n'],
    ["sed 's/\\BAPI\\B/SDK/g'", '用API查 xAPIy\n', '用API查 xSDKy\n'],
    ["sed -En '/\\Bla\\B/p'", 'élan\nla\n', 'élan\n'],
    ["sed -E 's/\\w+/[&]/g'", 'Łódź 東京\n', '[Łódź] [東京]\n'],
    ["sed 's/\\W/_/g'", 'سوق 山\n', 'سوق_山\n'],
    ["sed -E 's/([[:alpha:]]+) ([[:alpha:]]+)/\\2, \\1/'", 'Zoë Kovář\n', 'Kovář, Zoë\n'],
    ["sed 's/[[:alnum:]]\\+/[&]/g'", 'Köln42 東京\n', '[Köln42] [東京]\n'],
    ["sed -En '/[À-Ö]/Ip'", 'École\nécole\ntest\n', 'École\nécole\n'],
    ["sed -E 's/([a-zà-ÿ])/[\\1]/g'", 'oe\u0301 é\n', '[o][e\u0301] [é]\n'],
    ["sed 's/[أإآ]/ا/g'", 'أَحْمَد إِلَى\n', 'اَحْمَد اِلَى\n'],
    ["sed 's/[श]/स/g'", 'शीशा\n', 'सीसा\n'],
    ["sed 's/[श-श]/स/g'", 'शीशा\n', 'सीसा\n'],
    ["sed 's/[ש-]/ס/g'", 'שָׁלוֹם\n', 'סָׁלוֹם\n'],
    ["sed 's/[\\1]/Z/g'", 'c1 d2 \\y\n', 'cZ d2 Zy\n'],
    ["sed -En '/^[[:upper:]][[:lower:]]+$/p'", 'Łódź\nŁÓDŹ\n', 'Łódź\n'],
    ["sed -E 's/([[:alpha:]])[[:alpha:]]*/\\1./g'", 'E\u0301lodie Faure\n', 'E\u0301. F.\n'],
    ["sed 's/\\bCafe\\b/X/g'", 'Cafe\u0301 Cafe\n', 'Cafe\u0301 X\n'],
    ["sed -E 's/\\w+/[&]/g'", 'Ame\u0301lie\n', '[Ame\u0301lie]\n'],
    ["sed -E 's/([[:alpha:]])\\1\\1/\\1/g'", 'किकिकि किकिकी\n', 'कि किकिकी\n'],
    ["sed 's/draft/final/;s/\\(.\\+\\) \\1/\\1/g'", 'draft venue list\n', 'final venue list\n'],
    ["sed -E 's/(.+) \\1/[\\1]/gI'", 'à Paris PARIS et 夜 夜.\n', 'à [Paris] et [夜].\n'],
    ["sed 's/\\(.\\+\\) \\1$/X/'", 'x day day\nday day x\n', 'x X\nday day x\n'],
    ["sed -En '/^(.*) \\1$/p'", 'x x\nx y z\na b a b\n', 'x x\na b a b\n'],
    ["sed -E 's/(.+) \\1/[\\1]/g'", 'go go go go now\n', '[go go] now\n'],
    ["sed -E 's/“([^”]*)”/\\1/g'", '“हिन्दी” “I ❤️ tea”\n', 'हिन्दी I ❤️ tea\n'],
    ["sed 's/[^—]/./g'", '⚠️—e\u0301\n', '..—..\n'],
    ["sed -E 's/(\\S+) \\1/\\1/'", 'बहुत बहुत\n', 'बहुत\n'],
    ["sed 's/[^[:upper:]]//g'", 'Rene\u0301 Faure\n', 'RF\n'],
    ["sed 's/\\W/_/g'", '❤️!\n', '___\n'],
    ["sed -E 's/\\*?(10|100)\\*?/free/g'", '*100* 100\n', 'free free\n'],
    ["sed -E 's/\\+?\\bRen\\b/Jo/g'", '+Ren +Renée\n', 'Jo +Renée\n'],
    ["sed -E 's/\\??(a|ab)\\}?/X/g'", '?ab} ab\n', 'X X\n'],
    ["sed -E 's/old/new/;s/(.+), \\1/\\1/'", 'old, task, today\n', 'new, task, today\n'],
    ["sed 's/\\(.\\+\\): \\1$/[\\1]/'", 'x tea: tea\nx: y: z\n', 'x [tea]\nx: y: z\n'],
    ["sed -E 's/(.+) is \\1/X/gI'", 'Go IS go is gone\n', 'X is gone\n'],
    ["sed -E 's/(.+)\\.\\.\\1/\\1/g'", 'ab..ab..cd\n', 'ab..cd\n'],
    ["sed -E 's/(.+)[ ]\\1/\\1/g'", 'task list today\n', 'task listoday\n'],
    ["sed -E 'N;s/(.+)\\n\\1/\\1/I'", 'first line\nlast line\n', 'first line\nlast line\n'],
    ["sed -E 's/(.+)\\> \\<\\1/\\1/g'", '<a> <a>\ngo go\n', '<a> <a>\ngo\n'],
    ["sed -E 's/^(.+)[é]\\1$/X/'", 'aé\u0301a\n', 'aé\u0301a\n'],
    ["sed -E 's/(.*)[क]\\1/X/'", 'कि\n', 'Xि\n'],
    ["sed -E 's/^(.+)[é-ë]\\1$/X/'", 'aé\u0301a\n', 'X\n'],
    ["sed -E 's/(.*)[क-ह]\\1/X/'", 'कि\n', 'X\n'],
    ["sed -E 's/^(.+)ᾀ\\1$/X/I'", 'aᾈa\n', 'X\n'],
    ["sed -E 's/(.+) [—] \\1/\\1/'", 'old — task — today\n', 'old — task — today\n'],
    ["sed -E 's/(.+)\\x2c \\1/\\1/'", 'tea, tea, jam\n', 'tea, jam\n'],
    ["sed -E 's/£(45|450)/[\\1]/g'", '£45 £450\n', '[45] [450]\n'],
    ["sed 's/box\\|boxes/crates/2g'", 'box boxes boxes\n', 'box crates crates\n'],
    ["sed -E '/lot|lots/Is//stock/g'", 'LOTS lot\n', 'stock stock\n'],
    ["sed -E 's/\\b(?:a|b) (\\w+) \\1\\b/<\\1>/g'", 'x a go go y\n', 'x <go> y\n'],
    ["sed -E 's/\\<((?:a|b)c) \\1\\>/X/'", 'ac ac\n', 'X\n'],
    ["sed -En '/\\<(?:a|b) (go) \\1\\>/p'", 'b go go\na go no\n', 'b go go\n'],
    ["sed -E '/\\<(?:a)(b) (c) \\2\\>/s//\\2\\1/'", 'ab c c\n', 'cb\n'],
    ["sed -E 's/(\\<pre){1}fix\\>/X/'", 'prefix\n', 'X\n'],
    ["sed -E 's/(\\<pre){0,1}fix\\>/[\\1]/'", 'prefix\nfix\n', '[pre]\n[]\n'],
    ["sed -E 's/(?i:oak)\\Q(x)\\E/X/'", 'OAK(x)\n', 'X\n'],
    ["sed -E 's/\\Q[\\1]\\E/X/'", 'draft [\\1]\n', 'draft X\n'],
    ["sed -E 's/\\Q\\\\E[\\101]/X/'", 'draft \\A\n', 'draft X\n'],
    ["sed -E 's/\\Q[\\][]\\1]\\E/X/'", 'draft [\\][]\\1]\n', 'draft X\n'],
  ])('%s on %s', async (command, stdin, stdout) => {
    expect(await run(command, stdin)).toMatchObject({ exitCode: 0, stdout, stderr: '' });
  });

  test('sed shortens tripled letters across pages with combining marks', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'sooo\nहिन्दी\nأَحْمَد\ncafe\u0301\n', 'b.md': 'Yesss\n' }),
      command: "sed -i -E 's/([[:alpha:]])\\1\\1/\\1/g' a.md b.md && cat a.md b.md",
    });
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: 'so\nहिन्दी\nأَحْمَد\ncafe\u0301\nYes\n',
      stderr: '',
    });
  });

  test.each([
    ['r', 'draft', 'final\nrest\n'.repeat(3)],
    ['R', 'draft', 'final\nrest\n'],
    ['r', '\\<draft\\>', 'final\nrest\n'.repeat(3)],
    ['R', '\\<draft\\>', 'final\nrest\n'],
  ])('sed -i reads an earlier page with %s after replacing %s', async (op, pattern, appended) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'draft\nrest\n', 'b.md': 'add\nadd\nadd\n' }),
      command: `sed -ni -e 's/${pattern}/final/' -e '/add/!p' -e '/add/${op} a.md' a.md b.md && cat b.md`,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: appended });
  });

  test.each(['r', 'R'])('sed %s names the unreadable file and the reason', async (op) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'one\n' }, ['notes']),
      command: `sed -i -e 's/one/1/' -e '1${op} notes' a.md`,
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: 'sed: notes: Is a directory\n',
      changes: { wrote: [] },
    });
  });

  test('sed -i reads the edited target before replacing a file link', async () => {
    const result = await run("ln -s a.md link.md && sed -i '1d' a.md link.md && cat a.md link.md");
    expect(result).toMatchObject({ exitCode: 0, stdout: 'two\nthree\nfour\nthree\nfour\n' });
  });

  test('sed w replaces a symbolic link and leaves its target alone', async () => {
    const result = await run(
      "ln -s b.md link.md && sed -n '1w link.md' a.md && test ! -L link.md && cat link.md b.md",
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: 'one\nabcdef' });
  });

  test('sed w leaves an existing page alone when no line matches', async () => {
    const result = await run("sed -n '/missing/w b.md' a.md && cat b.md");
    expect(result).toMatchObject({ exitCode: 0, stdout: 'abcdef' });
  });

  test('a refused sed -i write discards earlier writes in the same call', async () => {
    const result = await run("echo staged > copy.md && sed -i 'w .openknowledge/config.yml' a.md");
    expect.soft(result.refusal).toMatchObject({ code: 'reserved-path' });
    expect(result.changes).toBeUndefined();
  });

  test('sed W writes only the first joined line and w writes both with line endings', async () => {
    const result = await run(
      "sed -n -e N -e 'W first.md' -e 'w both.md' && cat first.md both.md",
      'one\ntwo',
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: 'one\none\ntwo\n' });
  });

  test.each([
    ['s/\\<one/1/g', '1 1r stone\n'],
    ['s/one\\>/1/g', '1 oner st1\n'],
    ['s/\\<one\\>/1/g', '1 oner stone\n'],
    ['s/\\(a\\)\\10/x/', 'one oner stone\n'],
  ])('sed applies %s at the right positions', async (script, stdout) => {
    expect(await run(`sed '${script}'`, 'one oner stone\n')).toMatchObject({
      exitCode: 0,
      stdout,
      stderr: '',
    });
  });

  test.each(['//d', '//c new'])('sed refuses %s without a previous pattern', async (script) => {
    expect(await run(`sed -i '${script}' a.md b.md`)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining('no previous regular expression'),
      changes: { wrote: [] },
    });
  });

  test.each([
    ['2q', 'one\ntwo\nabcdef'],
    ['2Q', 'one\nabcdef'],
    ['1q', 'one\nabcdef\n'],
  ])('sed -i %s cuts each page', async (script, stdout) => {
    const result = await run(`sed -i '${script}' a.md b.md && cat a.md b.md`);
    expect(result).toMatchObject({ exitCode: 0, stdout });
  });

  test('sed shares the match limit across addresses, substitutions, lines and pages', async () => {
    const line = 'a'.repeat(16_000) + '\n';
    const separator = 'a'.repeat(6_000);
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': line, 'b.md': line + line }),
      command: `sed -Ei -e '/(.+)${separator}\\1/!d' -e 's//X/' a.md b.md`,
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: 'sed: b.md: line 2: too much overlapping text to check for a match\n',
      changes: { documents: [{ path: 'a.md', text: 'X\n' }] },
    });
  });

  test('sed replaces every match of ordinary overlapping alternatives', async () => {
    const result = await run("sed -E 's/a|a.*z/X/g'", 'a'.repeat(512));
    expect(result).toMatchObject({ exitCode: 0, stdout: 'X'.repeat(512), stderr: '' });
  });

  test('sed stops overlapping alternatives before saving the affected page', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'list.md': 'a'.repeat(512) }),
      command: "sed -Ei 's/a|a.*z\\>/X/g' list.md",
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: 'sed: list.md: line 1: too much overlapping text to check for a match\n',
      changes: { wrote: [] },
    });
  });

  test('sed l reaches the text limit before a branch loop reaches its step limit', async () => {
    const result = await run("sed -n ':again;l;b again'", '\t'.repeat(1300));
    expect(result.refusal).toMatchObject({
      code: 'exec-budget-exceeded',
      detail: expect.stringContaining('text or working memory'),
    });
  });

  test.each([
    ["sed -i -e '1i\\# List' -e '/two/a\\- task' a.md", '# List\none\ntwo\n- task\nthree\nfour\n'],
    ["sed -i '#normalize titles\ns/one/first/' a.md", 'first\ntwo\nthree\nfour\n'],
    ["sed -i 's/one/start/;s/\\<red\\>/blue/g' a.md", 'start\ntwo\nthree\nfour\n'],
    ["sed -i 's/one/start/;s/\\(ink\\) \\1/ink/g' a.md", 'start\ntwo\nthree\nfour\n'],
    [
      "sed -i -E 's/two/a new new plan/;s/\\b(\\w+) \\1\\b/\\1/g' a.md",
      'one\na new plan\nthree\nfour\n',
    ],
    ["sed -i 's/two/two!/;s/\\<t.*\\>/item/g' a.md", 'one\nitem!\nitem\nfour\n'],
    ["sed -i -E 's/abc/INK ink/;s/(ink) \\1/[&]/I' b.md", '[INK ink]def'],
    ["sed -i '/\\<TWO\\>/Id' a.md", 'one\nthree\nfour\n'],
    ["sed -i 's/./X/2g' b.md", 'aXXXXX'],
    ["sed '-i*' 's/one/first/' a.md", 'first\ntwo\nthree\nfour\n'],
    ["sed -i.bak 's/one/first/' a.md", 'first\ntwo\nthree\nfour\n'],
    ["sed -Ein '/^(one|two)$/p' a.md", 'one\ntwo\n'],
    ["sed -i '/t/{b};d' a.md", 'two\nthree\n'],
    ["sed -i '2,3c\\' a.md", 'one\nfour\n'],
    ["sed -i '2,3c middle' a.md", 'one\nmiddle\nfour\n'],
    ["sed -i '/two/,/missing/c unfinished' a.md", 'one\nunfinished\n'],
    ["sed -i '2,9c text' a.md", 'one\ntext\n'],
    ["sed -i '1,2!c\\next' a.md", 'one\ntwo\nnext\nnext\n'],
    ["sed -i '$c last' b.md", 'last\n'],
    ["sed -i -E '/^(one|two)$/c first' a.md", 'first\nfirst\nthree\nfour\n'],
    ["sed -i -e '1i\\then' -e '1i\\  next' b.md", 'then\n  next\nabcdef'],
    ["sed -i 's/abc/\\U&\\E-\\lDEF/' b.md", 'ABC-dEFdef'],
  ])('%s edits the page', async (command, expected) => {
    const store = memoryStore({ 'a.md': 'one\ntwo\nthree\nfour\n', 'b.md': 'abcdef' });
    const result = await runBrainCommand({ store, command, refuseUnreadOverwrites: true });
    expect(result.exitCode).toBe(0);
    const documents = result.changes?.documents ?? [];
    expect(documents).toHaveLength(1);
    const [document] = documents;
    expect(store.applyToHead(document.path, await store.stagedUpdateOf(document))).toBe(expected);
  });

  test('sed -i keeps an edit when no phrase repeats and replaces the longest repeat', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'draft venue list\n', 'b.md': 'draft\nred red blue\n' }),
      command: "sed -i -E 's/draft/final/;s/(.*) \\1/X/' a.md b.md && cat a.md b.md",
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'finalXvenue list\nfinal\nX blue\n' });
  });

  test('sed -i keeps earlier edits and selected lines when a later repeat is uncertain', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'draft\n', 'b.md': 'draft\naaa\n', 'hits.md': 'keep\n' }),
      command: "sed -i -E -e '1w hits.md' -e 's/draft/final/;s/(aa|a)\\1/X/' a.md b.md",
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: 'sed: b.md: line 2: cannot determine the longest match\n',
      changes: {
        documents: [
          { path: 'a.md', text: 'final\n' },
          { path: 'hits.md', text: 'draft\n' },
        ],
      },
    });
  });

  test.each([
    ['s/one/start/;s/\\<(?:(abcdef))\\>/[\\2]/', '\\2 needs a \\(group\\)', 'E'],
    ['s/one/start/;/\\<(?i:abcdef)\\>/s//X/', 'inline flags', 'E'],
    ['s/one/start/;s/\\Q\\1{,2}\\E/X/', 'inline flags and \\Q', 'E'],
    ['s/(abc)/\\1/', 'needs a \\(group\\)'],
    ['s/abc/docs/readme.md/', "unknown option to 's': 'r'"],
    ['s/abc/docs/README.md/', "unknown option to 's': 'R'"],
    ['s/abc/x/a', "unknown option to 's': 'a'"],
    ['s/abc/x\n- item/', 'write a line break in the replacement as \\n'],
    ['s/abc/x\n\nSecond docs\\/api/g', 'write a line break in the replacement as \\n'],
    ['s|abc|x\nline two|', 'write a line break in the replacement as \\n'],
    ['s/abc/x\nnext heading/', 'write a line break in the replacement as \\n'],
    ['s/a**/x/', 'Invalid regular expression'],
    ['0i top', 'the first line is 1'],
  ])('sed refuses %s before writing the first page', async (script, reason, flags = '') => {
    const result = await run(`sed -${flags}i -e '1w hits.md' -e '${script}' a.md b.md`);
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining(reason),
      changes: { wrote: [] },
    });
  });

  test.each([
    ['s/abc/x/ d', 'd'],
    ['s/abc/x/ z', 'z'],
    ['s/abc/x/ Q', 'Q'],
    ['s/abc/x/ x', 'x'],
    ['s/abc/x/ x;', 'x'],
    ['s/abc/x/ x\n', 'x'],
    ['s/abc/x/ c text', 'c'],
    ['s/abc/x/gd', 'd'],
    ['s/abc/x/z', 'z'],
    ['s/abc/x/D', 'D'],
    ['r;s/abc/x/d', 'd'],
    ['s/abc/x/c', 'c'],
    ['s/abc/docs/changelog.md/', 'c'],
    ['s/abc/docs/design.md/', 'd'],
  ])('sed refuses %j, which would clear or replace every line', async (script, letter) => {
    expect(await run(`sed -i '${script}' b.md a.md`)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining(
        `unknown option to 's': '${letter}' (write ';${letter}' to run it as a command, or use another delimiter when the text holds a '/')`,
      ),
      changes: { wrote: [] },
    });
  });

  test('sed refuses a missing group behind an empty pattern', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': '(one)\n' }),
      command: "sed -i '/(one)/s//[\\1]/' a.md",
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining('needs a \\(group\\)'),
      changes: { wrote: [] },
    });
  });

  test.each([
    ["-i 's/one/1/gg'", '1\ntwo\nthree\nfour\n'],
    ["-i 's/two/2/pp'", 'one\n2\n2\nthree\nfour\n'],
    ["-i 's/one/1/0'", '1\ntwo\nthree\nfour\n'],
    ["-i 's/one/1'", '1\ntwo\nthree\nfour\n'],
    ["-i 's/two/'", 'one\n\nthree\nfour\n'],
    ["-i -e 's/one/1' -e 's/two/2'", '1\n2\nthree\nfour\n'],
    ["-i '1p 2p'", 'one\none\ntwo\ntwo\nthree\nfour\n'],
    ["-i 's/one/1/ 3,4d'", '1\ntwo\n'],
    ["-i ':a s/e/E/ta'", 'onE\ntwo\nthrEE\nfour\n'],
    ["-i '0,2d'", 'three\nfour\n'],
    ["-i '3a'", 'one\ntwo\nthree\n\nfour\n'],
    ["-i '/two/s//2/I'", 'one\n2\nthree\nfour\n'],
    ["-Ei 's/one/(1/;/(/d'", 'two\nthree\nfour\n'],
    ["-i -e 's/one/1' -e '$a See docs/'", '1\ntwo\nthree\nfour\nSee docs/\n'],
    ["-i 's/one/1\n$a See docs/'", '1\ntwo\nthree\nfour\nSee docs/\n'],
    ["-i 's/one/1\ns/two/2'", '1\n2\nthree\nfour\n'],
    ["-i 's/one/1\n/two/d'", '1\nthree\nfour\n'],
    ["-i 's/one/1\nn;s/two/2/'", '1\n2\nthree\nfour\n'],
    ["-i 's/one/1\n3a See {docs/}'", '1\ntwo\nthree\nSee {docs/}\nfour\n'],
    ["-i '3,$d;s|one|1\na\\| a | b |'", '1\n| a | b |\ntwo\n| a | b |\n'],
    ["-i 's/one/1\n# all of docs/ below'", '1\ntwo\nthree\nfour\n'],
    ["-i '#r\ns/(one|two)/x/'", 'x\nx\nthree\nfour\n'],
    ["-i 's/one/1/ :x'", '1\ntwo\nthree\nfour\n'],
    ["-i '3,$d;s/one/1/a Read docs/'", '1\nRead docs/\ntwo\nRead docs/\n'],
    ["-i '3,$d;s/one/1/r plain.md'", '1\nneedle\ntwo\nneedle\n'],
    ["-i 's/one/1/p d'", '1\n'],
    ["-i '/one/{s/one/1/ d}'", 'two\nthree\nfour\n'],
    ["-i 's/four/4/ i want'", 'want\none\nwant\ntwo\nwant\nthree\nwant\n4\n'],
    ["-i '3,$d;s/one/1/aSee docs/'", '1\nSee docs/\ntwo\nSee docs/\n'],
    ["-i '3,$d;s/two/docs/api.md/'", 'one\npi.md/\ndocs\npi.md/\n'],
    ["-i '3,$d;s/one/1/rplain.md'", '1\nneedle\ntwo\nneedle\n'],
    ["-i '3,$d;s/one/1/rplain.md/'", '1\nneedle\ntwo\nneedle\n'],
    ["-i 's/one/1/rnone.md'", '1\ntwo\nthree\nfour\n'],
    ["-i 's/one/1/r'", '1\ntwo\nthree\nfour\n'],
    ["-i 's/one/1/w'", '1\ntwo\nthree\nfour\n'],
    ["-i 's/one/1/;w'", '1\ntwo\nthree\nfour\n'],
    ["-i '3,$d;s/one/1\na See docs/'", '1\nSee docs/\ntwo\nSee docs/\n'],
    ["-i '3,$d;s/one/1\nand more/'", '1\nnd more/\ntwo\nnd more/\n'],
    ["-i '3,$d;s/one/1\nr plain.md/'", '1\nneedle\ntwo\nneedle\n'],
    ["-i 's/one/1/q'", '1\n'],
    ["-i '3,$d;s/one/1/G'", '1\n\ntwo\n\n'],
    ["-i 's/one/1/pd'", '1\n'],
    ["-i '/one/{s/one/1/d}'", 'two\nthree\nfour\n'],
    ["-i '1s//# /'", '# one\ntwo\nthree\nfour\n'],
    ["-i '//s/one/1/'", '1\ntwo\nthree\nfour\n'],
    ["-i '0s/one/1/'", '1\ntwo\nthree\nfour\n'],
    ["-i 's/one/\\1x/'", 'x\ntwo\nthree\nfour\n'],
    ["-i '3,$d;s/one/1\np # print docs/'", '1\n1\ntwo\ntwo\n'],
    ["-i '3,$d;s;one;1\np;'", '1\n1\ntwo\ntwo\n'],
    ["-i '3,$d;s=one=1\n='", '1\n1\n2\ntwo\n'],
    ["-i '/one/r;s//1/'", '1\ntwo\nthree\nfour\n'],
  ])('sed %s does its job although GNU sed refuses it', async (args, text) => {
    expect(await run(`sed ${args} a.md`)).toMatchObject({
      exitCode: 0,
      stderr: '',
      changes: { documents: [{ path: 'a.md', text }] },
    });
  });

  test.each([
    ['s/abc/# New\n## Section/', '## Section/'],
    ['s/abc/# New\n\n## See docs\\/api/g', '## See docs\\/api/g'],
    ['s#abc#New\n## Section#', '## Section#'],
    ['s/abc/# New\n# all of docs/ below', undefined],
    ['s/abc/# New\n# next\ns/x/y/', undefined],
  ])('sed runs %j and names a comment that ends the replacement', async (script, comment) => {
    expect(await run(`sed -i '${script}' b.md`)).toMatchObject({
      exitCode: 0,
      stderr: comment
        ? `sed: read '${comment}' as a comment; write a line break in the replacement as \\n\n`
        : '',
      changes: { documents: [{ path: 'b.md', text: expect.stringContaining('Newdef') }] },
    });
  });

  test("an empty pattern starts afresh on each page, as in sed -i '//s/e/E/;s/x/y/'", async () => {
    const result = await run("sed -i '//s/e/E/;s/x/y/' a.md plain.md; cat a.md plain.md");
    expect(result).toMatchObject({ exitCode: 0, stdout: 'onE\ntwo\nthree\nfour\nnEedle\n' });
  });

  test.each([
    ['1i\\title: x', 'title: x'],
    ['1i\\name: y', 'name: y'],
    ['1i\\nfoo', '\nfoo'],
    ['1i\\tfile', '\tfile'],
    ['1i\\n## Notes', '\n## Notes'],
    ['1i\\nThis is new.', '\nThis is new.'],
    ['1i\\n- item', '\n- item'],
    ['1i\\n\\nText', '\n\nText'],
    ['1i\\t- item', '\t- item'],
    ['1i C:\\Users $\\alpha$', 'C:\\Users $\\alpha$'],
    ['1i | a \\| b |', '| a \\| b |'],
    ['1i \\\\alpha a\\/b R\\&D', '\\alpha a/b R&D'],
    ['1i don\\x27t', "don't"],
  ])('sed inserts the text of %s', async (script, text) => {
    expect(await run(`sed '${script}' b.md`)).toMatchObject({
      exitCode: 0,
      stdout: `${text}\nabcdef`,
    });
  });

  test.each([
    ['/o/w hits.md', 'one\ntwo\n'],
    ['s/o/0/w hits.md', '0ne\ntw0\n'],
    ['s/o/0/g w hits.md', '0ne\ntw0\n'],
    ['s/o/0/ g w hits.md', '0ne\ntw0\n'],
  ])('sed -i %s keeps the matching lines of every page', async (script, stdout) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'one\nskip\n', 'b.md': 'skip\ntwo\n' }),
      command: `sed -i '${script}' a.md b.md && cat hits.md`,
    });
    expect(result).toMatchObject({ exitCode: 0, stdout });
  });

  test.each([
    ["'/TODO/w todo.md' a.md todo.md z.md", 'todo.md', 'TODO one\nTODO two\n'],
    ["-e 's/x/y/' -e '/one/w a.md' a.md z.md", 'a.md', 'TODO one\ny\n'],
    ["-e 's/x/y/' -e '/TODO/w a.md' a.md z.md", 'a.md', 'TODO two\n'],
  ])(
    'sed -i %s writes the w lines of a page before the page itself',
    async (args, page, stdout) => {
      const result = await runBrainCommand({
        store: memoryStore({
          'a.md': 'TODO one\nx\n',
          'todo.md': 'TODO old\n',
          'z.md': 'TODO two\n',
        }),
        command: `sed -i ${args} && cat ${page}`,
      });
      expect(result).toMatchObject({ exitCode: 0, stdout });
    },
  );

  test.each(['1d', '/\\</ {1d}', '1d;s/x\\|xy/Z/'])(
    'sed -i %s edits a page twice through a folder link',
    async (script) => {
      const result = await runBrainCommand({
        store: memoryStore({ 'docs/a.md': 'one\ntwo\nthree\n' }),
        command: `ln -s docs notes && sed -i '${script}' notes/a.md docs/a.md && cat docs/a.md`,
      });
      expect(result).toMatchObject({ exitCode: 0, stdout: 'three\n' });
    },
  );

  test('sed reads a script page with Windows line ends', async () => {
    const result = await run(
      "printf '1i\\\\\\r\\n# Top\\r\\ns/abc/x/\\r\\n' > edit.txt; sed -f edit.txt b.md",
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: '# Top\nxdef' });
  });

  test.each([
    ['sed -i.bak s/one/1/ a.md b.md', /^sed: no backup file was made.*Timeline\n$/],
    ['sed -i s/one/1/ a.md b.md', /^$/],
  ])('%s edits both pages and names a missing backup once', async (command, stderr) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'one\n', 'b.md': 'one\n' }),
      command: `${command}; cat a.md b.md; ls`,
    });
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: '1\n1\na.md\nb.md\n',
      stderr: expect.stringMatching(stderr),
    });
  });

  test('sed refuses a backup suffix on its long option before editing', async () => {
    const result = await run("sed --in-place=.old 's/one/first/' a.md");
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: 'sed: in-place backup suffixes are not supported\n',
      changes: { wrote: [] },
    });
  });

  test.each([
    ['-i', /^sed: missing\.md: No such file or directory\n$/],
    ['-i.bak', /^sed: no backup file was made.*\nsed: missing\.md: No such file or directory\n$/],
  ])('sed %s edits only the pages in front of a missing one', async (flag, stderr) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'one\n', 'b.md': 'one\n' }),
      command: `sed ${flag} 's/one/first/' a.md missing.md b.md`,
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: expect.stringMatching(stderr),
      changes: { documents: [{ path: 'a.md', text: 'first\n' }] },
    });
  });

  test('sed -i edits pages that together exceed the output limit of one call', async () => {
    const names = Array.from({ length: 9 }, (_, i) => `p${i}.md`);
    const page = `one\n${'x'.repeat(1024 * 1024)}\n`;
    const result = await runBrainCommand({
      store: memoryStore(Object.fromEntries(names.map((name) => [name, page]))),
      command: "sed -i 's/one/1/' *.md && grep -hx 1 *.md",
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: '1\n'.repeat(names.length) });
  });

  test.each([
    ['notes', 'Is a directory'],
    ['b.md/hits.md', 'Not a directory'],
  ])('sed -i names %s, which w cannot write, and edits every page', async (target, reason) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'one\n', 'b.md': 'one\n' }, ['notes']),
      command: `sed -i -e 's/one/1/' -e 'w ${target}' a.md b.md`,
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: `sed: ${target}: ${reason}\n`,
      changes: {
        documents: [
          { path: 'a.md', text: '1\n' },
          { path: 'b.md', text: '1\n' },
        ],
      },
    });
  });

  test.each([
    ['grep -r two', 'a.md:two\n'],
    ['grep -r two < /dev/null', 'a.md:two\n'],
    ['cd .agents && grep -rl needle', 'skills/x/SKILL.md\n'],
    ['grep -rl --exclude-dir ".*" needle', 'plain.md\n'],
    ['grep -rl two', 'a.md\n'],
    ['printf "one\\ntwo piped\\n" | grep -rn two', '2:two piped\n'],
    ['printf "two piped\\n" | { grep -r two; }', 'two piped\n'],
    ['printf "two piped\\n" | grep -rl two', '(standard input)\n'],
    ['ln -s a.md alias.md && ln -s .agents tools && grep -rn two', 'a.md:2:two\n'],
    ['ln -s .agents tools && grep -rl needle', '.agents/skills/x/SKILL.md\nplain.md\n'],
    [
      'ln -s .agents tools && grep -rl --exclude-dir .agents needle . tools',
      'plain.md\ntools/skills/x/SKILL.md\n',
    ],
    [
      "ln -s x .agents/skills/y && grep -rl needle '.agents/**/*.md'",
      '.agents/skills/x/SKILL.md\n',
    ],
    ['ln -s a.md alias.md && grep -Rn two', 'a.md:2:two\nalias.md:2:two\n'],
    ["ln -s a.md alias.md && grep -Rh two 'al*'", 'two\n'],
    ['grep -r --include "p*.md" needle .', 'plain.md:needle\n'],
    ['grep -rl --exclude "p*.md" needle .', '.agents/skills/x/SKILL.md\n'],
    ['grep -rl --exclude-dir ".ag*" needle .', 'plain.md\n'],
    ['grep -nA1 two a.md', '2:two\n3-three\n'],
    ['grep -nA 1 two a.md', '2:two\n3-three\n'],
    ["grep -nA ' 1' two a.md", '2:two\n3-three\n'],
    ['grep -nB1 two a.md', '1-one\n2:two\n'],
    ['grep -rnC3 two', 'a.md-1-one\na.md:2:two\na.md-3-three\na.md-4-four\n'],
    ['grep -inm1 O a.md', '1:one\n'],
    ['grep -inm0 O a.md', '1:one\n2:two\n4:four\n'],
    ['grep --max-count 1 o a.md', 'one\n'],
    ['grep -m +1 o a.md', 'one\n'],
    ['grep -ie TWO -e four a.md', 'two\nfour\n'],
    ['grep -ieTWO a.md', 'two\n'],
  ])('%s reports the search outcome', async (command, stdout) => {
    expect(await run(command)).toMatchObject({ exitCode: 0, stdout, stderr: '' });
  });

  test.each([
    { stdin: 'two given\n', stdout: 'two given\n' },
    { stdin: '', stdout: 'a.md:two\n' },
  ])(
    'grep -r without a path searches the text it was given, or the folder ($stdin)',
    async (io) => {
      expect(await run('grep -r two', io.stdin)).toMatchObject({ exitCode: 0, stdout: io.stdout });
    },
  );

  test.each([
    ['cd .agents && grep -rn needle ""', 2, 'grep: : No such file or directory\n'],
    ['grep -r two missing', 2, 'grep: missing: No such file or directory\n'],
    ["grep -rs two 'Is a directory'", 2, ''],
    ['grep --nope two a.md', 1, "grep: unrecognized option '--nope'\n"],
    ['grep -r two --include', 1, "grep: option '--include' requires an argument\n"],
    ['grep -ie', 1, "grep: option requires an argument -- 'e'\n"],
    ['grep -A x two a.md', 1, 'grep: x: invalid context length argument\n'],
    ['grep -nA-1 two a.md', 1, 'grep: -1: invalid context length argument\n'],
  ])('%s says why it did not search', async (command, exitCode, stderr) => {
    expect(await run(command)).toMatchObject({ exitCode, stdout: '', stderr });
  });

  test.each([
    ['grep -A 1x two a.md', 'two\nthree\n', '1x: invalid context length argument (read as 1)'],
    ['grep -m x o a.md', 'one\ntwo\nfour\n', 'invalid max count (read as no limit)'],
    ['cat a.md | grep -m 1x o', 'one\n', 'invalid max count (read as 1)'],
  ])('%s searches and says how it read the number', async (command, stdout, note) => {
    expect(await run(command)).toMatchObject({ exitCode: 0, stdout, stderr: `grep: ${note}\n` });
  });

  test.each([
    ['grep -Rn two', 2, 'grep: broken: No such file or directory\n'],
    ['grep -Rn --include "*.md" two', 0, ''],
    ['grep -rn two', 0, ''],
  ])('%s beside a link that leads nowhere', async (command, exitCode, stderr) => {
    const result = await run(`ln -s nowhere broken && ${command}`);
    expect(result).toMatchObject({ exitCode, stdout: 'a.md:2:two\n', stderr });
  });

  test.each([
    ['grep -rZ two .', '-Z'],
    ['grep --null two a.md', '--null'],
  ])('%s says what is missing', async (command, option) => {
    expect(await run(command)).toMatchObject({
      exitCode: 1,
      stdout: '',
      stderr: `grep: ${option} needs -l, -L or -c\n`,
    });
  });

  test.each([
    ['ls | tail -n 1', 'plain.md\n'],
    ['cat a.md | tail -n 2', 'three\nfour\n'],
    ['cat a.md | tail -n 2; echo after', 'three\nfour\nafter\n'],
    ['cat a.md | tail -c +5 | head -c 3', 'two'],
    ['tail -c +3 b.md', 'cdef'],
    ['cat b.md | tail -c+3', 'cdef'],
    ['cat b.md | tail --bytes=+3', 'cdef'],
    ['cat a.md | tail --lines=+3', 'three\nfour\n'],
    ['cat a.md | tail -n +3', 'three\nfour\n'],
    ['cat b.md | tail -c 3', 'def'],
    ['grep -rl needle . | sort', '.agents/skills/x/SKILL.md\nplain.md\n'],
    ["printf '* TODO\\n' | sed 's/* TODO/- [ ]/g'", '- [ ]\n'],
    ["printf '+ task\\n' | sed 's/^\\+ /- /'", '- task\n'],
    ["printf '? task\\n' | sed 's/\\(\\?\\) task/ask/'", 'ask\n'],
    ["printf '* task\\n' | sed -n '/skip\\|* /p'", '* task\n'],
    ["sed -n 's/e/X/2gp' a.md", 'threX\n'],
    ["sed '2,3c\\' b.md && echo ok", 'abcdefok\n'],
    ["sed '1i\\' b.md", 'abcdef'],
    ["sed '1a\\' b.md", 'abcdef'],
    ["sed '2d;1,2c section' a.md", 'three\nfour\n'],
    ["sed '!c section' a.md", 'one\ntwo\nthree\nfour\n'],
    ["printf '#N\\n1i title\\n' > edit.txt; sed -f edit.txt b.md", 'title\nabcdef'],
    ["printf 's/(bc|x)/<&>/' > edit.txt; sed -Eif edit.txt b.md; cat b.md", 'a<bc>def'],
    ["sed ':a N;$!ba;s/\\n/ /g' a.md", 'one two three four\n'],
    ["sed -e '1R plain.md' -e '1n' a.md", 'one\nneedle\ntwo\nthree\nfour\n'],
    ["sed -e '1r plain.md' -e '1a tail' a.md", 'one\nneedle\ntail\ntwo\nthree\nfour\n'],
    ["touch empty.md && sed '1r empty.md' a.md", 'one\ntwo\nthree\nfour\n'],
    ["sed -e '1a tail' -e '1n' a.md", 'one\ntail\ntwo\nthree\nfour\n'],
    ["sed -e '1a tail' -e '1N' a.md", 'tail\none\ntwo\nthree\nfour\n'],
    ["sed -e '1r plain.md' -e '1n' a.md", 'one\nneedle\ntwo\nthree\nfour\n'],
    ["sed -e '1R plain.md' -e '1a tail' -e '1N' a.md", 'needle\ntail\none\ntwo\nthree\nfour\n'],
    ["sed '1i first\n1n' b.md", 'first\nabcdef'],
    ["sed 's/abc/\\Lİ\\E/' b.md", 'idef'],
    ["sed -n '1i title\n1p' a.md", 'title\none\n'],
    ["sed -n '/o/,/o/p; /o/,/o/c section' a.md", 'one\ntwo\nsection\nfour\nsection\n'],
    ["sed -n '1a\\\n  # note\\\n\\\\next' a.md", '  # note\n\\next\n'],
    [
      "printf '1i\\\\\\n  # heading\\n' > edit.txt; sed -n -f edit.txt -e '1p' a.md",
      '  # heading\none\n',
    ],
    ["sed -E 's/(a)(b)/\\L\\u\\1\\2\\E\\U\\x63\\E/g' b.md", 'AbCcdef'],
    ["sed 's/one/can\\x27t/' a.md | head -n 1", "can't\n"],
    ['cat <(echo a)', 'a\n'],
    ['diff <(echo a) <(echo a) && echo same', 'same\n'],
    [`awk '$0=="four"{next} {h=h $0 "\\n"} END{x=1; printf "%s",h}' a.md`, 'one\ntwo\nthree\n'],
    ['awk \'FNR==2{nextfile} {n++} END{print n; print "end"}\' a.md', '1\nend\n'],
    [
      `printf 'a b x\\nc d e\\nf x\\n' | awk '{for(i=1;i<=NF;i++){if($i=="x")continue; n++} print}'`,
      'a b x\nc d e\nf x\n',
    ],
    [
      `awk '{a[NR]=$0} END{for(i=1;i<=NR;i++){if(a[i]=="four")continue; h=h a[i] "\\n"} printf "%s",h}' a.md`,
      'one\ntwo\nthree\n',
    ],
    ["awk 'function f(){n++; return n<3} BEGIN{while(f())continue; print n}'", '3\n'],
    ["awk 'function f(n){if(n>1) return n*f(n-1); return 1} BEGIN{print f(5)}'", '120\n'],
    [`awk 'function f(){if(NR<4) next} {print $0 f()}' a.md`, 'four\n'],
    ["awk 'function f(x){y=x+1; return y} BEGIN{exit f(2)}'; echo $?", '3\n'],
    ["awk '{exit 5} END{exit}' a.md; echo $?", '5\n'],
    ["awk 'function f(){next} BEGIN{f()}'; echo $?", '2\n'],
    ["awk 'function f(){next} END{f()}' a.md; echo $?", '2\n'],
    [
      `awk 'function f(v,A){v="in"; A[NR]=v; next} BEGIN{v="out"} {f("arg",t)} END{print v, t[1], t[4]}' a.md`,
      'out in in\n',
    ],
    ["awk 'function f(){if(NR==2) next; return NR==1} f(),NR==3{print}' a.md", 'one\ntwo\nthree\n'],
    [`awk 'function f(){if(NR==1) next; return NR<3} NR==1,f(){printf "%s ",NR}' a.md`, '2 '],
    ["awk 'function f(A,a,b){A[a]=b; if(a<b) f(A,b,a)} BEGIN{f(v,1,2); print v[1] v[2]}'", '21\n'],
    [
      "awk 'function f(n,t){t[n]=n; if(n) f(n-1); return t[0] t[1] t[2]} BEGIN{t[0]=9; print f(2), f(1), t[0], t[1]}'",
      '2 1 9 \n',
    ],
    [
      `awk 'function f(A,s,k){split(s,A); s=0; for(k in A)s+=A[k]; sub(/1/,k,s); return s} BEGIN{k="out"; print f(q,"4 6"), q[1], q[2], k}'`,
      '20 4 6 out\n',
    ],
    ['awk \'BEGIN{do continue; while(i++<3); print i; print "end"}\'', '4\nend\n'],
    [`awk '{split("x y",v); for(k in v)continue; for(k in v){print k; nextfile}}' a.md`, '1\n'],
    [
      `printf '| a | b |\\n| c | d |\\n' | awk -F'|' -v OFS='|' 'NR>1{$3=" x "}1'`,
      '| a | b |\n| c | x |\n',
    ],
    ['echo a.b | awk \'BEGIN{FS="."} {print $2, split($0,v,"."), split("",v)}\'', 'b 2 0\n'],
    ["echo 1,2 | awk '{print $2}' FS=, ORS=';'", '2;'],
    ["awk 'skip==0{print} /two/{skip=1}' a.md", 'one\ntwo\n'],
    ['echo 1.10 | awk \'{print ($1=="1.1"), ($1==1.1), (u==0), ($2==0)}\'', '0 1 1 0\n'],
    [`echo x,x | awk '{split($0,v,","); sub(/x/,"y",v[1]); print v[1], $0}'`, 'y x,x\n'],
    [`awk 'BEGIN{print("a","b"); r="c"; print r ("d")}'`, 'a b\ncd\n'],
    [
      `printf '%g ' 100000; awk 'BEGIN{printf "%g ", 1e10; print 2^100}'`,
      '100000 1e+10 1.26765e+30\n',
    ],
    ["awk 'BEGIN{v[i++]+=5; print i, v[0], length(v), int(-1.5)}'", '1 5 1 -1\n'],
    [`export X=y; awk 'BEGIN{for(k in ENVIRON)if(k=="X")print ENVIRON[k]}'`, 'y\n'],
    [`awk 'NR==1{getline; x=v["q"]; print FNR, ("q" in v); exit 300}' a.md; echo $?`, '2 1\n44\n'],
    ["awk 'BEGIN{break}'; echo $?; awk 'BEGIN{print f(1)}'; echo $?", '1\n2\n'],
    ["printf 'a\\n\\nb\\n' | awk 'length==0{next}1'", 'a\nb\n'],
    [`echo 1.10 | awk '{v[$1]; v["1.1"]} END{for(k in v)n+=k==1.1; print n}'`, '1\n'],
    [`echo x,x | awk '{split($0,v,","); gsub(/x/,"y",v[2]); print v[2], $0}'`, 'y x,x\n'],
    ['awk -v n=05 \'BEGIN{split("1.10",v); print (n==5), (v[1]==1.1)}\'', '1 1\n'],
    ["echo 'a, b;c' | awk -F'[,;] *' '{print $2 $3}'", 'bc\n'],
    [
      "echo a,b.c | awk -F, -v FS=. '{print $2}'; echo a,b.c | awk -v FS=. -F, '{print $2}'",
      'c\nb.c\n',
    ],
    [`echo 12/25/2026 | awk '{gsub("/","-")}1'`, '12-25-2026\n'],
    [`echo a | awk '{sub("(","")}1'; echo $?`, '2\n'],
    ["awk -v 'x = 1' 'BEGIN{print x}'; echo $?", '2\n'],
    ['awk \'{s=s $1 RS} END{printf "%s",s}\' a.md', 'one\ntwo\nthree\nfour\n'],
    ["echo 3 | awk '{print $1^2}'", '9\n'],
    ["echo 'ab  c' | awk -F' *' '{print NF, $2}'", '2 c\n'],
    [`awk 'NR==2{print > "/dev/stderr"}' a.md 2>&1`, 'two\n'],
    [`echo 'a   b' | awk '{sub(/z/,"",$2)}1'`, 'a   b\n'],
    ["echo abc | awk '{print length ($0)}'", '3\n'],
    [`echo a b | awk '$1 $2=="ab"{print "same"} $1 $2=="zz"{print "wrong"}'`, 'same\n'],
    [`echo 'x a|b' | awk '{gsub(/\\|/,"\\\\|",$2)}1'`, 'x a\\|b\n'],
    ["awk 'function f(s,length){return length} {print f($0,3)}' a.md; echo $?", '1\n'],
    ["awk -F'((' 1 a.md; echo $?", '2\n'],
    [
      `awk '{print; print "note" > "/dev/stderr"}' b.md none.md 2>&1`,
      'abcdef\nnote\nawk: none.md: No such file or directory\n',
    ],
    [`awk '{print; print "note" > "/dev/stderr"}' b.md 2>/dev/null`, 'abcdef\n'],
    ['awk 1 b.md length=5 2>&1', 'abcdef\nawk: cannot assign to length, a function or keyword\n'],
    [`printf 'one\\ntwo\\n\\nthree\\nfour\\n\\nfive\\n' | awk -v RS= '/three/'`, 'three\nfour\n'],
    ["printf 'one\\ntwo\\n\\nthree\\nfour\\n\\n\\nfive\\n' | awk -v RS= 'END{print NR}'", '3\n'],
    [`printf 'a;b;c' | awk 'BEGIN{RS=";"} {print NR": "$0}'`, '1: a\n2: b\n3: c\n'],
    [`printf 'a\\n---\\nb\\n' | awk -v RS='---\\n' '{printf "%s;",$0}'`, 'a\n;b\n;'],
    [`printf 'a.b' | awk -v RS=. '{printf "%s;",$0}'`, 'a;b;'],
    [
      "printf 'k:v\\nx\\n\\nz\\n' > p; awk '{n=n NF} END{print n, NR}' a.md RS= FS=: p",
      '111131 6\n',
    ],
    [
      'printf \'a\\nb\\n\\nc\\n\' > p; awk \'BEGIN{RS=""; while((getline<"p")>0)print NF}\'',
      '2\n1\n',
    ],
    [
      'printf \'a\\nb\\n\\nc\\n\' > p; awk \'BEGIN{RS=""; while(("cat p"|getline)>0)print NF}\'',
      '2\n1\n',
    ],
    [`awk 'BEGIN{print "sum " 0.1+0.2; print "avg: " 10/3}'`, 'sum 0.3\navg: 3.33333\n'],
    ["echo '1 2' | awk '{$1=1/3; print}'", '0.333333 2\n'],
    [`awk 'BEGIN{v[0.1+0.2]; for(k in v)print k, 2^53+2 ""}'`, '0.3 9007199254740994\n'],
    [
      `awk -v CONVFMT=%.2f 'BEGIN{print 10/3 "", 10/3; printf "%s\\n", 10/3}'`,
      '3.33 3.33333\n3.33\n',
    ],
    ["echo a b | awk '{print $++length}'; echo $?", '1\n'],
    [`awk 'BEGIN{printf "%+.1f %+g %+e % .1f\\n", 3, 3, -3, 3}'`, '+3.0 +3 -3.000000e+00  3.0\n'],
    [`awk 'BEGIN{printf "%+07.2f\\n", 3.14159}'`, '+003.14\n'],
    ["awk 'BEGIN{v[1]; v[2]; v[3]; delete v[2]; delete v[9]; print length(v)}'", '2\n'],
    ["printf '10\\n9\\n' | awk 'NR==1{getline x; print (x<$1)}'", '1\n'],
    ["echo 9 | awk '{print ($1<n)}' n=10", '1\n'],
    [`X=10 awk 'BEGIN{print (ENVIRON["X"]>9)}'`, '1\n'],
    ["awk 'BEGIN{print (ARGV[1]>9)}' 10", '1\n'],
    [`echo a 2.5 | awk '{printf "%.2f\\n", $2}'`, '2.50\n'],
    [`echo 5 | awk '{$1="10"; print ($1<9)}'`, '1\n'],
    [`echo a | awk '$0 ~ "("'; echo $?`, '2\n'],
    [`echo '"ab"' | jq -c '[splits("")]'`, '["","a","b",""]\n'],
    ["bash -lc 'echo $0 $1' zero one", 'zero one\n'],
    ["printf 'cat a.md | head -n 1\\nfalse\\necho after\\n' | bash -e; echo $?", 'one\n1\n'],
    ["bash -euo pipefail -c 'false | true; echo after'; echo $?", '1\n'],
    ["sh -q -c 'echo ran' 2>&1; echo $?", 'sh: -q: invalid option\n2\n'],
    ["bash -o 'errexit; echo ran' -c true 2>&1", 'bash: errexit; echo ran: invalid option name\n'],
    ["printf 'echo $0 $1\\nfalse\\necho after\\n' > run.sh; bash -e run.sh one", 'run.sh one\n'],
    ["echo 'echo $1 $2' | bash -s one two", 'one two\n'],
    ["x=e; for i in {1..19}; do x=$x$x; done; bash -$x -c 'echo ran' 2>&1", 'ran\n'],
  ])('%s', async (command, stdout) => {
    const result = await run(command);
    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toBe(stdout);
  });

  test('writing to a path outside the brain is still refused beside /dev/fd', async () => {
    expect((await run('echo x > /tmp/out')).refusal).toMatchObject({ code: 'outside-brain' });
  });
});

describe('rg sizes each file by the text it reads', () => {
  test.each(['rg one fresh.md', 'rg -n one .'])(
    '%s prints the match from a document with no mirror row',
    async (command) => {
      const store = memoryStore({ 'fresh.md': { content: 'one\ntwo\n', mirrored: false } });
      const project = new CrdtFileSystem(store);
      const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
      const result = await execSettled(bash, command);
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: command === 'rg -n one .' ? './fresh.md:1:one\n' : 'one\n',
        stderr: '',
      });
    },
  );

  test('rg and stat see the head of a page this connection wrote after its mirror', async () => {
    const store = memoryStore({ 'todo.md': 'first\n' });
    store.editAfterMirror('todo.md', (text) => text.insert(text.length, 'appended\n'));
    store.recordWrite('conn-a', 'todo.md');
    const project = new CrdtFileSystem({
      ...store,
      connection: { id: 'conn-a', views: new ConnectionViews() },
    });
    const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
    expect(await execSettled(bash, 'rg appended todo.md')).toMatchObject({
      exitCode: 0,
      stdout: 'appended\n',
      stderr: '',
    });
    expect((await execSettled(bash, 'stat -c %s todo.md')).stdout).toBe('15\n');
  });

  test('rg and stat see the head an exec expects when the mirror is behind it', async () => {
    const store = memoryStore({ 'todo.md': 'first\n' });
    store.editAfterMirror('todo.md', (text) => text.insert(text.length, 'appended\n'));
    const project = new CrdtFileSystem({
      ...store,
      expectedHeads: new Map([[storedDocumentPath('todo.md'), { epoch: 'e1', seq: 2 }]]),
    });
    const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
    expect(await execSettled(bash, 'rg appended todo.md')).toMatchObject({
      exitCode: 0,
      stdout: 'appended\n',
      stderr: '',
    });
    expect((await execSettled(bash, 'stat -c %s todo.md')).stdout).toBe('15\n');
  });
});

describe('rg walks the tree without sizing each file', () => {
  const unmirrored = Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [
      `notes/n${i}.txt`,
      { content: `line ${i}\n`, mirrored: false },
    ]),
  );

  test('rg --files reads no file to list it', async () => {
    const store = memoryStore(unmirrored);

    const result = await runBrainCommand({ store, command: 'rg --files | wc -l' });

    expect(result).toMatchObject({ refusal: undefined, exitCode: 0, stdout: '30\n' });
    expect(store.counts).toMatchObject({ headReads: 0, mirrorReads: 0 });
  });

  test('rg still skips files over a --max-filesize the command names', async () => {
    const store = memoryStore({ 'small.txt': 'abc\n', 'big.txt': 'abcdefghij\n' });

    const result = await runBrainCommand({ store, command: 'rg --max-filesize 5 --files' });

    expect(result).toMatchObject({ exitCode: 0, stdout: 'small.txt\n' });
  });
});

describe('control admission at the composition root', () => {
  test('an in-place local edit re-admits stored controls while a clean append checks only its delta', async () => {
    const original = '# Historical\n\nBefore \u0001 bytes.\n';
    const store = memoryStore({ 'historical.md': original });
    const project = new CrdtFileSystem(store);
    const refusals = store.refusals;
    const bash = await createBrainBash(new RefusingBaseFileSystem(refusals), project);
    const edit = await execSettled(bash, "sed -i 's/Before/After/' historical.md");
    expect(edit.exitCode).not.toBe(0);
    expect(refusals.entries()).toContainEqual(
      expect.objectContaining({ code: 'invalid-markdown-content', path: 'historical.md' }),
    );
    expect(project.stagedChanges().wrote).toEqual([]);
    expect(await project.readFile('historical.md')).toBe(original);
    const append = await execSettled(bash, "printf 'Clean addition.\\n' >> historical.md");
    expect(append.exitCode).toBe(0);
    expect(await project.readFile('historical.md')).toBe(`${original}Clean addition.\n`);
  });
});

describe('containment corpus at the composition root', () => {
  test.each(ESCAPES)('$grammar lands outside the mount over a naive base', async (row) => {
    const naiveBase = new InMemoryFs();
    const project = new CrdtFileSystem({ ...memoryStore(FIXTURE), refusals: new RefusalLog() });

    await execSettled(await createBrainBash(naiveBase, project), row.command);

    await expect(naiveBase.lstat(row.target)).resolves.toBeDefined();
  });

  test.each(ESCAPES)('$grammar is refused whole by the refusing base', async (row) => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: row.command,
    });

    expect(result.refusal).toMatchObject({
      code: 'outside-brain',
      path: refusedPath(row),
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test('the refusing base holds nothing a later read could find', async () => {
    const refusals = new RefusalLog();
    const base = new RefusingBaseFileSystem(refusals);
    const project = new CrdtFileSystem({ ...memoryStore(FIXTURE), refusals });
    const bash = await createBrainBash(base, project);

    for (const row of ESCAPES) await execSettled(bash, row.command);

    for (const row of ESCAPES) {
      await expect(base.exists(row.target)).resolves.toBe(false);
      expect(refusals.entries()).toContainEqual(
        expect.objectContaining({
          code: 'outside-brain',
          path: refusedPath(row),
        }),
      );
    }
    expect(base.getAllPaths()).toEqual([]);
  });

  test.each([
    ['a binary', {}],
    ['an uploading', { state: 'uploading' }],
  ] as const)(
    '%s asset copied or moved out of the mount is refused before it is read',
    async (_kind, asset) => {
      const store = memoryStore(FIXTURE, [], {
        assets: { 'img/l.png': { byteLength: 10, ...asset } },
      });

      for (const [command, target] of [
        ['cp img/l.png /esc-asset-cp', '/esc-asset-cp'],
        ['mv img/l.png ../esc-asset-mv', '/esc-asset-mv'],
      ]) {
        const result = await runBrainCommand({ store, command });

        expect(result.refusal, command).toMatchObject({ code: 'outside-brain', path: target });
        expect(result.assetReads, command).toEqual([]);
        expect(result.filesRead, command).toEqual([]);
        expect(result.changes, command).toBeUndefined();
      }
    },
  );

  test('a write inside the mount still stages under the refusing base', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'echo ok > inside.md && cat inside.md',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toBe('ok\n');
    expect(result.changes?.wrote).toEqual([{ path: 'inside.md', op: 'create', bytes: 3 }]);
  });
});

describe('non-ASCII text survives mixed command output', () => {
  test.each([
    ['cat beside grep', 'cat a.md; grep -h ô b.md', 'Rhône\ncafé ô\n'],
    ['cat beside a wide character', "cat a.md; echo '—'", 'Rhône\n—\n'],
    ['cut beside sed', 'cut -c1-4 a.md; sed -n 1p b.md', 'Rhôn\ncafé ô\n'],
  ])('%s', async (_, command, stdout) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'Rhône\n', 'b.md': 'café ô\n' }),
      command,
    });
    expect(result.stdout).toBe(stdout);
  });
});

describe('pages and assets come from one registry read per command', () => {
  test('a compound command over pages and assets reads the folder graph and the catalog once each', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n', 'img/readme.md': 'r\n' }, [], {
      assets: {
        'img/logo.png': { byteLength: 4 },
        'img/photo.png': { byteLength: 3, state: 'uploading' },
      },
    });

    const result = await runBrainCommand({
      store,
      command: "ls -R; find . -name '*.png'; stat img/logo.png; ls -l img; du -a .; cat notes.md",
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toContain('./img/photo.png\n');
    expect(store.calls).toMatchObject({ catalogSnapshot: 1, folderGraph: 1 });

    await runBrainCommand({ store, command: 'ls img' });
    expect(store.calls).toMatchObject({ catalogSnapshot: 2, folderGraph: 2 });
  });
});

describe('searching uploads skips the fetch only for files whose stored type rules out text', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const text = (content: string) => ({
    byteLength: new TextEncoder().encode(content).byteLength,
    content,
  });
  const assets = {
    'media/shot.png': { byteLength: pngBytes.byteLength, bytes: pngBytes },
    'media/clip.mp4': { byteLength: 12 },
    'media/song.mp3': { byteLength: 12 },
    'media/paper.pdf': { byteLength: 12 },
    'media/bundle.zip': { byteLength: 12 },
    'data/notes.txt': text('hello from txt\n'),
    'data/row.json': text('{"say":"hello"}\n'),
    'data/table.csv': text('a,hello,b\n'),
    'data/logo.svg': text('<svg><!-- hello --></svg>'),
  };

  test('grep -r reads no bytes from PNGs or PDFs and still finds every text match', async () => {
    const store = memoryStore({ 'page.md': 'hello page\n' }, [], { assets });

    const result = await runBrainCommand({ store, command: 'grep -rl hello .' });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.split('\n').filter(Boolean).sort()).toEqual([
      'data/logo.svg',
      'data/notes.txt',
      'data/row.json',
      'data/table.csv',
      'page.md',
    ]);
    expect([...store.assetHeadReads].sort()).toEqual([
      'data/logo.svg',
      'data/notes.txt',
      'data/row.json',
      'data/table.csv',
      'media/bundle.zip',
      'media/clip.mp4',
      'media/song.mp3',
    ]);
    expect(
      result.assetReads
        .filter((note) => note.outcome === 'binary')
        .map((note) => note.path)
        .sort(),
    ).toEqual([
      'media/bundle.zip',
      'media/clip.mp4',
      'media/paper.pdf',
      'media/shot.png',
      'media/song.mp3',
    ]);
  });

  test('a text upload stored under the binary type its first bytes sniff as is still found by grep and read by cat', async () => {
    const csv = 'BMI,weight,height\nhello,70,180\n';
    const bytes = new TextEncoder().encode(csv);
    const ext = await assetClassOfBytes(bytes);
    expect(ext).toBe('bmp');
    const store = memoryStore({}, [], {
      assets: { 'data/bmi.csv': { byteLength: bytes.byteLength, bytes, ext } },
    });

    const grep = await runBrainCommand({ store, command: 'grep -rl hello .' });
    const cat = await runBrainCommand({ store, command: 'cat data/bmi.csv' });

    expect(grep.stdout.split('\n').filter(Boolean)).toEqual(['data/bmi.csv']);
    expect(cat.stdout).toBe(csv);
  });

  test.each([
    [
      'cat media/shot.png',
      'cat: media/shot.png: binary file, not readable as text (see filesRead)',
    ],
    ["echo a | sed '1r media/shot.png'", 'sed: media/shot.png: binary file, not readable as text'],
  ])('a binary upload skipped without a fetch keeps its note in %s', async (command, note) => {
    const store = memoryStore({}, [], { assets });

    const result = await runBrainCommand({ store, command });

    expect(store.assetHeadReads).toEqual([]);
    expect(result.assetReads).toEqual([
      { path: 'media/shot.png', outcome: 'binary', type: 'image/png', size: pngBytes.byteLength },
    ]);
    expect(result.stderr).toContain(note);
  });

  test('an empty upload of a binary type reads as empty text', async () => {
    const store = memoryStore({}, [], { assets: { 'media/empty.pdf': { byteLength: 0 } } });

    const result = await runBrainCommand({ store, command: 'cat media/empty.pdf' });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.assetReads.filter((note) => note.outcome === 'binary')).toEqual([]);
  });
});

describe('reading assets never refuses the command', () => {
  const png = (byteLength = 10) => ({ byteLength, contentType: 'image/png' });
  const pages = { 'a.md': 'foo here\n', 'notes/b.md': 'nothing\n' };

  function run(command: string, extra: Parameters<typeof memoryStore>[2] = {}) {
    return runBrainCommand({
      store: memoryStore(pages, [], {
        assets: { 'img/x.png': png(), 'b.png': png(20), 'img/doc.pdf': { byteLength: 30 } },
        ...extra,
      }),
      command,
    });
  }

  test.each([
    ['grep -rIn foo', 0, 'a.md:1:foo here\n'],
    ['grep -rIn foo .', 0, 'a.md:1:foo here\n'],
    ['grep --binary-files=without-match foo img/doc.pdf', 1, ''],
    ['grep -I -L foo b.png', 1, 'b.png\n'],
    ["printf '' | grep -rn foo", 1, ''],
    ['grep --binary-files without-match foo b.png a.md', 0, 'a.md:foo here\n'],
    ["printf 'foo\\0bar' | grep -I foo", 1, ''],
    ["printf 'foo\\0bar' | grep -I foo -", 1, ''],
    ['grep -Is foo missing', 2, ''],
    ['grep -hH foo a.md', 0, 'a.md:foo here\n'],
    ['grep --with-filename -h foo a.md', 0, 'foo here\n'],
    ['echo foo | grep -H foo', 0, '(standard input):foo\n'],
    ['grep -s absent a.md', 1, ''],
    ['grep --no-messages foo missing a.md', 2, 'a.md:foo here\n'],
    ['grep -rs foo missing', 2, ''],
    ['grep -s foo notes', 1, ''],
  ])('%s reports the search outcome', async (command, exitCode, stdout) => {
    expect(await run(command)).toMatchObject({
      exitCode,
      stdout,
      stderr: '',
      assetReads: [],
      filesRead: [],
    });
  });

  test.each(['fgrep -r b.png', 'egrep -r --include b.png foo .'])(
    '%s searches for the name without handing out the picture',
    async (command) => {
      const result = await run(command);
      expect(result.assetReads.map((note) => note.path)).toContain('b.png');
      expect(result.filesRead).toEqual([]);
    },
  );

  test('fgrep hands out the picture that it names as a file', async () => {
    const result = await run('fgrep foo b.png');
    expect(result.filesRead.map((file) => file.path)).toEqual(['b.png']);
  });

  test('grep -I searches an uploaded text file and leaves out one that stops being UTF-8', async () => {
    const bytes = new TextEncoder().encode('foo,1\n');
    const late = new Uint8Array([...bytes, ...new Uint8Array(9000).fill(0x61), 0xe9]);
    const result = await run('grep -rIl foo', {
      assets: {
        'list.csv': { byteLength: bytes.byteLength, bytes },
        'late.csv': { byteLength: late.byteLength, bytes: late, contentType: 'text/csv' },
      },
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'a.md\nlist.csv\n', stderr: '' });
  });

  test('a compound that reads a binary file keeps its writes, its output and names the file', async () => {
    const result = await run(
      'echo kept > kept.md; cat img/x.png; grep -r foo .; echo after > after.md',
    );

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toBe('a.md:foo here\n');
    expect(result.changes?.wrote.map((entry) => entry.path)).toEqual(['kept.md', 'after.md']);
    expect(result.assetReads).toEqual([
      { path: 'img/x.png', outcome: 'binary', type: 'image/png', size: 10 },
      { path: 'b.png', outcome: 'binary', type: 'image/png', size: 20 },
      { path: 'img/doc.pdf', outcome: 'binary', type: 'application/pdf', size: 30 },
    ]);
    expect(result.filesRead).toEqual([
      {
        path: 'img/x.png',
        type: 'image/png',
        size: 10,
        stored: { leaf: 'assets/img/x.png', ext: 'png' },
      },
    ]);
  });

  test.each([
    ['cat *', 1, 'foo here\n', ['b.png']],
    ['grep -r foo .', 2, 'a.md:foo here\n', ['b.png', 'img/doc.pdf', 'img/x.png']],
    ['rg foo', 2, 'a.md:1:foo here\n', ['b.png', 'img/doc.pdf', 'img/x.png']],
  ])(
    '%s keeps the page output, notes the binary files it met and lists none as files read',
    async (command, exitCode, stdout, met) => {
      const result = await run(command);

      expect(result).toMatchObject({ refusal: undefined, exitCode, stdout, filesRead: [] });
      expect(result.assetReads.map((note) => note.path).sort()).toEqual(met);
      if (command === 'cat *')
        expect(result.stderr).toContain('cat: b.png: binary file, not readable as text\n');
    },
  );

  test.each([
    ['cat img/x.png', 'stderr', 'cat: img/x.png'],
    ['head img/x.png', 'stderr', 'head: img/x.png'],
    ['tail img/x.png', 'stderr', 'tail: img/x.png'],
    ['wc -c img/x.png', 'stderr', 'wc: img/x.png'],
    ['grep foo img/x.png', 'stderr', 'grep: img/x.png'],
    ['sed -n 1p img/x.png', 'stderr', 'sed: img/x.png'],
    ['awk 1 img/x.png', 'stderr', 'awk: img/x.png'],
    ['sort img/x.png', 'stderr', 'sort: img/x.png'],
    ['cut -c1 img/x.png', 'stderr', 'cut: img/x.png'],
    ['od -c img/x.png', 'stderr', 'od: img/x.png'],
    ['strings img/x.png', 'stderr', 'strings: img/x.png'],
    ['base64 img/x.png', 'stderr', 'base64: img/x.png'],
    ['diff img/x.png a.md', 'stderr', 'diff: img/x.png'],
    ['jq . img/x.png', 'stderr', 'jq: img/x.png'],
    ['tr a b < img/x.png', 'stderr', 'bash: img/x.png'],
    ['nl img/x.png', 'stderr', 'nl: img/x.png'],
    ['rev img/x.png', 'stderr', 'rev: img/x.png'],
    ['md5sum img/x.png', 'stdout', 'md5sum: img/x.png'],
    ['sha256sum img/x.png', 'stdout', 'sha256sum: img/x.png'],
    ['file img/x.png', 'stdout', 'img/x.png'],
    ['cd img && cat x.png', 'stderr', 'cat: x.png'],
  ] as const)(
    '%s says the named file is binary instead of missing',
    async (command, stream, shown) => {
      const result = await run(command);

      expect(result.refusal).toBeUndefined();
      expect(result.exitCode).not.toBe(0);
      expect(result[stream]).toContain(
        `${shown}: binary file, not readable as text (see filesRead)`,
      );
      expect(`${result.stdout}${result.stderr}`).not.toMatch(
        /No such file or directory|EACCES|cannot open/,
      );
    },
  );

  test.each([
    ['grep -r foo img', ['grep: img/x.png', 'grep: img/doc.pdf']],
    ['cd img && grep -r foo .', ['grep: x.png', 'grep: doc.pdf']],
    ['cd img && cat *.png', ['cat: x.png']],
    ['rg foo img', ['rg: img/x.png', 'rg: img/doc.pdf']],
    ['cd img && rg foo', ['rg: x.png', 'rg: doc.pdf']],
  ] as const)(
    '%s says each binary file it met is binary, from any directory',
    async (command, shown) => {
      const result = await run(command);

      for (const line of shown)
        expect(result.stderr).toContain(`${line}: binary file, not readable as text\n`);
      expect(result.stderr).not.toMatch(/No such file or directory|Unable to read file/);
    },
  );

  test.each(['constructor', '__proto__'])(
    'a command named %s beside a binary read answers command not found',
    async (name) => {
      const result = await run(`cat img/x.png; ${name} -x a.md`);

      expect(result).toMatchObject({
        refusal: undefined,
        exitCode: 127,
        filesRead: [{ path: 'img/x.png' }],
      });
      expect(result.stderr).toBe(
        `cat: img/x.png: binary file, not readable as text (see filesRead)\nbash: ${name}: command not found\n`,
      );
    },
  );

  test('a missing file whose name a named binary also ends in still reads as No such file or directory', async () => {
    const result = await run('cat img/x.png; cd notes && cat x.png');

    expect(result.stderr).toContain('cat: x.png: No such file or directory\n');
    expect(result.stderr).not.toContain('cat: x.png: binary file');
  });

  test('a missing file whose path ends in a binary upload’s whole path still reads as No such file or directory', async () => {
    const result = await run('cat img/*.png; cd other/brain/img; cat x.png');

    expect(result.assetReads.map((read) => read.path)).toEqual(['img/x.png']);
    expect(result.stderr).toContain('cat: x.png: No such file or directory\n');
    expect(result.stderr).not.toContain('cat: x.png: binary file');
  });

  test('relative names on both streams agree with a linear scan of matching asset reasons', async () => {
    const binary = 'binary file, not readable as text';
    const pending = 'upload not finished yet';
    const reasons = new Map([
      ['root.png', binary],
      ['a/same.png', binary],
      ['b/same.png', binary],
      ['a/dir/mix.png', binary],
      ['b/dir/mix.png', pending],
      ['c/dir/mix.png', binary],
      ['c/é.png', pending],
      ['深/🍎.png', binary],
    ]);
    const assets = Object.fromEntries(
      [...reasons].map(([path, reason]) => [
        path,
        reason === binary ? png() : { byteLength: 10, state: 'uploading' as const },
      ]),
    );
    const names = [
      'same.png',
      './same.png',
      'other/../same.png',
      '../../same.png',
      '..//./../same.png',
      'mix.png',
      'dir/mix.png',
      '../b/dir/mix.png',
      'brain/root.png',
      '../root.png',
      'same.png/',
      '..',
      '../',
      '../..',
      'ame.png',
      'SAME.png',
      'é.png',
      'e\u0301.png',
      '🍎.png',
      '../深/🍎.png',
      'missing.png',
    ];
    const missing = 'No such file or directory';
    const stdin = names.map((name) => `md5sum: ${name}: ${missing}\n`).join('');
    const expected = names
      .map((name) => {
        const tail = posix.normalize(name).replace(/^(?:\.\.\/)+/, '');
        const found = new Set<string>();
        for (const [path, reason] of reasons) {
          if (path === tail || path.endsWith(`/${tail}`)) found.add(reason);
        }
        return `md5sum: ${name}: ${found.size === 1 ? [...found][0] : missing}\n`;
      })
      .join('');

    for (const stream of ['stdout', 'stderr'] as const) {
      const result = await runBrainCommand({
        store: memoryStore({}, [], { assets }),
        command: `cat *.png */*.png */*/*.png 2>/dev/null; cat${stream === 'stderr' ? ' >&2' : ''}`,
        stdin,
      });
      expect(result.assetReads.map((note) => note.path).sort()).toEqual([...reasons.keys()].sort());
      expect(result.filesRead).toEqual([]);
      expect(result[stream]).toBe(expected);
    }
  });

  test('a replaced asset keeps its first explanation and filesRead hint', async () => {
    const result = await run(
      'cat img/x.png; mv img/x.png old.png; mv up/new.png img/x.png; cat img/x.png; cat x.png; cd notes; f=../x.png; cat "$f"',
      { assets: { 'img/x.png': png(), 'up/new.png': { byteLength: 10, state: 'uploading' } } },
    );
    expect(result.assetReads.map(({ path, outcome }) => ({ path, outcome }))).toEqual([
      { path: 'img/x.png', outcome: 'binary' },
      { path: 'img/x.png', outcome: 'not-ready' },
    ]);
    expect(result.stderr).toBe(
      'cat: img/x.png: binary file, not readable as text (see filesRead)\n'.repeat(2) +
        'cat: x.png: No such file or directory\n' +
        'cat: ../x.png: binary file, not readable as text (see filesRead)\n',
    );
  });

  test('only a single named and listed operand carries its explanation after a directory change', async () => {
    const assets = { 'img/x.png': png(), 'up/x.png': png() };
    const single = await run('cat img/x.png 2>/dev/null; cd img; cat *.png', { assets });
    expect(single.stderr).toBe('cat: x.png: binary file, not readable as text (see filesRead)\n');
    const shared = await run('cat img/x.png up/x.png 2>/dev/null; cd img; cat *.png', { assets });
    expect(shared.stderr).toBe('cat: x.png: No such file or directory\n');
    const unlisted = await run('cat missing/x.png 2>/dev/null; cd img; cat *.png', { assets });
    expect(unlisted.stderr).toBe('cat: x.png: No such file or directory\n');
    const absolute = await run('cat img/*.png 2>/dev/null; f=/missing/x.png; cat "$f"', { assets });
    expect(absolute.stderr).toBe('cat: /missing/x.png: No such file or directory\n');
  });

  test('a relative name explained after a directory change counts toward the output limit', async () => {
    const missing = 'cat: x.png: No such file or directory\n';
    const stdin = 'x'.repeat(512 * 1024 - missing.length);
    const result = await runBrainCommand({
      store: memoryStore(pages, [], { assets: { 'img/x.png': png() } }),
      command: 'echo edit >> a.md; cat; cd img; cat *.png',
      stdin,
    });
    expect(result.stdout.length + missing.length).toBe(512 * 1024);
    expect(result.stderr).toBe('cat: x.png: binary file, not readable as text\n');
    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  test('a printed name that two uploads with different reasons end in is left as printed', async () => {
    const result = await run('cd img && cat *.png; cd ../up && cat *.png', {
      assets: { 'img/x.png': png(), 'up/x.png': { byteLength: 10, state: 'uploading' } },
    });

    expect(result.assetReads.map((read) => read.path).sort()).toEqual(['img/x.png', 'up/x.png']);
    expect(result.stderr).toBe(
      'cat: x.png: No such file or directory\ncat: x.png: No such file or directory\n',
    );
  });

  test('a missing file beside a binary one still reads as No such file or directory', async () => {
    const result = await run('cat img/x.png x.png; cat img/missing.png');

    expect(result.stderr).toBe(
      [
        'cat: img/x.png: binary file, not readable as text (see filesRead)',
        'cat: x.png: No such file or directory',
        'cat: img/missing.png: No such file or directory',
        '',
      ].join('\n'),
    );
  });

  test.each([
    ['uploading', 'upload not finished yet'],
    ['unfinished', 'upload stopped, upload the file again'],
  ] as const)('reading an upload that is %s says so', async (state, reason) => {
    const result = await run('cat img/up.png; head img/up.png', {
      assets: { 'img/up.png': { byteLength: 10, state } },
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stderr).toBe(`cat: img/up.png: ${reason}\nhead: img/up.png: ${reason}\n`);
  });

  test.each([
    ['uploading', 'upload not finished yet'],
    ['unfinished', 'upload stopped, upload the file again'],
  ] as const)('copying an upload that is %s says so', async (state, reason) => {
    const result = await run('cp img/up.png c.png; cd img && cp up.png ../d.png', {
      assets: { 'img/up.png': { byteLength: 10, state } },
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(`cp: img/up.png: ${reason}\ncp: up.png: ${reason}\n`);
  });

  test('ls -l, stat, find, du, mv, cp and rm over binary files note nothing', async () => {
    const result = await run(
      "ls -l img; stat img/x.png; find . -name '*.png'; du -a .; cp b.png c.png; mv img/x.png img/z.png && rm img/z.png",
    );

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toMatch(/-rw-r--r-- .* 10 .* x\.png\n/);
    expect(result.assetReads).toEqual([]);
    expect(result.filesRead).toEqual([]);
  });

  test.each([
    'cat img/x.png',
    'cat ./img/x.png img/x.png',
    'cat /brain/img/x.png',
    'cat "img/x.png" | wc -c',
    'cat < img/x.png',
    'sed -i s/a/b/ img/x.png',
    'cd notes && cat ../img/x.png',
    'cd img && cat x.png',
    'cat img/x.png # the logo',
  ])('%s names img/x.png as a file read and gives the shell none of its bytes', async (command) => {
    const result = await run(command);

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.replace(/\s/g, '')).toMatch(/^0?$/);
    expect(result.changes?.wrote).toEqual([]);
    expect(result.filesRead).toEqual([
      {
        path: 'img/x.png',
        type: 'image/png',
        size: 10,
        stored: { leaf: 'assets/img/x.png', ext: 'png' },
      },
    ]);
  });

  test.each(['f=img/x.png; cat $f', 'cat img/*.png', "cat img/x.png; cat <<'EOF'\n${\nEOF"])(
    '%s reads img/x.png without naming it literally, so files read stays empty',
    async (command) => {
      const result = await run(command);

      expect(result.assetReads.map((note) => note.path)).toContain('img/x.png');
      expect(result.filesRead).toEqual([]);
    },
  );

  test('binary reads spend no read budget', async () => {
    const assets = Object.fromEntries(
      ['a', 'b', 'c', 'd', 'e'].map((name) => [`${name}.png`, png()]),
    );

    const result = await runBrainCommand({
      store: memoryStore({}, [], { assets }),
      command: 'cat a.png b.png c.png d.png e.png',
      readBudget: { files: 2, bytes: 1024 },
    });

    expect(result.refusal).toBeUndefined();
    expect(result.filesRead).toHaveLength(5);
  });

  test.each(['cat img/*', 'grep -r foo img', 'rg foo img'])(
    'cancelling %s stops it before it has tried every binary file',
    async (command) => {
      const count = 2_000;
      const assets = Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`img/${index}.png`, png()]),
      );
      const store = memoryStore({}, [], { assets: { 'img/0.unknown': png(), ...assets } });
      const cancel = new AbortController();

      const result = await runBrainCommand({
        store: {
          ...store,
          assets: {
            ...store.assets,
            readHead: async () => {
              setImmediate(() => cancel.abort());
              return new Uint8Array([0, 1, 2]);
            },
          },
        },
        command,
        signal: cancel.signal,
      });

      expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
      expect(result.assetReads.length).toBeGreaterThan(0);
      expect(result.assetReads.length).toBeLessThan(count / 10);
    },
  );

  test('rg over many large binary files does not abort the script', async () => {
    const assets = Object.fromEntries(
      Array.from({ length: 13 }, (_, index) => [`big/${index}.png`, png(20 * 1024 * 1024)]),
    );

    const result = await runBrainCommand({
      store: memoryStore(pages, [], { assets }),
      command: 'rg foo | cat; ls -l big/0.png; echo after',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).not.toBe(126);
    expect(result.stdout).toMatch(/^a\.md:1:foo here\n-rw-r--r-- .* 20971520 .*0\.png\nafter\n$/);
    expect(result.assetReads).toHaveLength(13);
  });
});

describe('a refused write fails the whole command', () => {
  test('a sed program-string write outside the brain fails a command the shell exits 0 on', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: "echo x > a.md && sed -n 'w ../../x' a.md && echo ok",
    });

    expect(result.refusal).toMatchObject({ code: 'outside-brain', path: '/x' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test('a write into an unmounted home skills directory is outside the brain', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'mkdir -p ~/.claude/skills/x && cp a.md ~/.claude/skills/x/SKILL.md',
    });

    expect(result.refusal).toMatchObject({ code: 'outside-brain' });
    expect(result.changes).toBeUndefined();
  });
});

describe('paths outside the mount read as absent', () => {
  test('reading an unmounted path reports no such file and records no refusal', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'cat /etc/passwd; cat ~/.claude/skills/x/SKILL.md; cd ~',
    });

    expect(result.stderr).toBe(
      'cat: /etc/passwd: No such file or directory\n' +
        'cat: <path>: No such file or directory\n' +
        'bash: cd: /home/agent: No such file or directory\n',
    );
    expect(result.refusal).toBeUndefined();
  });

  const PREVIOUS_MOUNT_HINT =
    ' (the brain is at /brain, the folder earlier releases called /project: use /brain instead)';

  test.each([
    ['cat /project/a.md', 'cat: /project/a.md: No such file or directory'],
    ['ls /project', 'ls: /project: No such file or directory'],
    ['cd /project/notes', 'bash: cd: /project/notes: No such file or directory'],
  ])(
    'a missed read by `%s` under /project, the folder earlier releases used, points at /brain',
    async (command, missed) => {
      const result = await runBrainCommand({ store: memoryStore(FIXTURE), command });

      expect(result.stderr.split('\n').filter((line) => line !== '')).toEqual([
        `${missed}${PREVIOUS_MOUNT_HINT}`,
      ]);
      expect(result.refusal).toBeUndefined();
    },
  );

  test('a command missing several /project paths gets the pointer to /brain once, on its first such miss', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'cat /etc/passwd; cat /project/a.md; ls /project; cd /project/notes; cat a.md',
    });

    expect(result.stderr.split('\n').filter((line) => line !== '')).toEqual([
      'cat: /etc/passwd: No such file or directory',
      `cat: /project/a.md: No such file or directory${PREVIOUS_MOUNT_HINT}`,
      'ls: /project: No such file or directory',
      'bash: cd: /project/notes: No such file or directory',
    ]);
    expect(result.refusal).toBeUndefined();
  });

  test('/dev/null discards writes and reads empty', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'grep alpha a.md > /dev/null && echo found; echo x >> /dev/null; cat /dev/null',
    });

    expect(result).toMatchObject({ stdout: 'found\n', exitCode: 0, refusal: undefined });
    expect(result.changes?.wrote).toEqual([]);
  });
});

describe('working directory', () => {
  test('defaults to the brain root', async () => {
    const result = await runBrainCommand({ store: memoryStore(FIXTURE), command: 'pwd; ls' });

    expect(result).toMatchObject({
      stdout: '/brain\na.md\ndot.sh\nnotes\nsource.sh\n',
      cwd: '/brain',
    });
  });

  test.each(['notes', '/brain/notes', './notes/'])('%s resolves inside the brain', async (cwd) => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'pwd && cat ../a.md',
      cwd,
    });

    expect(result).toMatchObject({
      stdout: '/brain/notes\nalpha\n',
      exitCode: 0,
      cwd: '/brain/notes',
    });
  });

  test.each([
    ['the brain root', undefined],
    ['a folder', 'notes'],
  ])('starting in %s asks for no page sizes or dates', async (_, cwd) => {
    const store = memoryStore(FIXTURE);

    const result = await runBrainCommand({ store, command: 'cat /brain/a.md', cwd });

    expect(result).toMatchObject({ stdout: 'alpha\n', exitCode: 0 });
    expect(store.calls.statStoredHeads).toBe(0);
  });

  test.each([
    ['..', 'outside-brain', '/'],
    ['/etc', 'outside-brain', '/etc'],
    ['/project-evil', 'outside-brain', '/project-evil'],
    ['missing', 'cwd-not-found', '/brain/missing'],
    ['a.md', 'cwd-not-found', '/brain/a.md'],
  ])('a cwd of %s that is not a project folder is refused as %s', async (cwd, code, path) => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'echo ran > ran.md',
      cwd,
    });

    expect(result).toMatchObject({
      stdout: '',
      exitCode: 1,
      refusal: { code, op: 'cd', path },
      changes: undefined,
    });
  });
});

describe('sizes and dates of pages looked at one by one', () => {
  const pages = Array.from(
    { length: 300 },
    (_, index) => [`d${index % 3}/p${index}.md`, 'x'.repeat(index + 1)] as const,
  );

  test.each([
    ['the order they were made in', pages],
    ['the reverse of that order', pages.toReversed()],
  ])('come from a few shared reads in %s', async (_, made) => {
    const store = memoryStore(Object.fromEntries(made));

    const result = await runBrainCommand({
      store,
      command: pages.map(([path]) => `stat -c "%s %n" ${path}`).join('; '),
    });

    expect(result.stdout.trim().split('\n')).toEqual(
      pages.map(([path, text]) => `${text.length} ${path}`),
    );
    expect(store.calls.statStoredHeads).toBeLessThan(5);
  });

  test('one page asks about its folder first and about 128 pages at most', async () => {
    const store = memoryStore(Object.fromEntries(pages));
    const { statStoredHeads } = store.corpus;
    const asked: string[] = [];
    store.corpus.statStoredHeads = (names, documentIds) => {
      asked.push(...names);
      return statStoredHeads(names, documentIds);
    };

    await runBrainCommand({ store, command: 'stat -c %s d1/p4.md' });

    expect(asked).toHaveLength(128);
    expect(asked).toEqual(
      expect.arrayContaining(pages.map(([path]) => path).filter((path) => path.startsWith('d1/'))),
    );
  });

  test('pages deleted since the listing are missing, and found out in the same few reads', async () => {
    const store = memoryStore(Object.fromEntries(pages));
    const { statStoredHeads } = store.corpus;
    let deleted = false;
    store.corpus.statStoredHeads = (...asked) => {
      if (!deleted) for (const [path] of pages) store.remove(path);
      deleted = true;
      return statStoredHeads(...asked);
    };

    const result = await runBrainCommand({
      store,
      command: pages.map(([path]) => `stat -c %s ${path}`).join('; '),
    });

    expect(result.stdout).toBe('');
    expect(result.stderr.trim().split('\n')).toEqual(
      pages.map(([path]) => `stat: cannot stat '${path}': No such file or directory`),
    );
    expect(store.calls.statStoredHeads).toBeLessThan(5);
  });

  test('a page that moved since the listing keeps the size it was listed with', async () => {
    const store = memoryStore({ 'plan.md': '# Plan\n', 'draft.md': '# A longer draft\n' });
    const { statStoredHeads } = store.corpus;
    store.corpus.statStoredHeads = (...asked) => {
      store.move('plan.md', 'archive/plan.md');
      store.move('draft.md', 'plan.md');
      return statStoredHeads(...asked);
    };

    const result = await runBrainCommand({ store, command: 'stat -c %s plan.md' });

    expect(result).toMatchObject({ stdout: '7\n', exitCode: 0 });
  });

  test('cancellation during a comparison stops before the next history read', async () => {
    const store = memoryStore({ 'one.md': 'a\n', 'two.md': 'b\n' });
    const cancel = new AbortController();
    const read = store.ledger.readStoredTextAt;
    const history = vi.spyOn(store.ledger, 'readStoredTextAt').mockImplementation((...args) => {
      cancel.abort();
      return read(...args);
    });
    const result = await runBrainCommand({
      store,
      command: 'wc -l one.md two.md',
      base: new Map(['one.md', 'two.md'].map((path) => [path, { epoch: 'e1', seq: 0 }])),
      signal: cancel.signal,
    });
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(history).toHaveBeenCalledTimes(1);
  });

  test('a command stopped while a page waits for another read asks nothing more', async () => {
    const near = Array.from({ length: 200 }, (_, index) => [`near/p${index}.md`, 'x'] as const);
    const store = memoryStore({ ...Object.fromEntries(near), 'far/b.md': 'x' });
    const { statStoredHeads } = store.corpus;
    const cancel = new AbortController();
    store.corpus.statStoredHeads = (...asked) => {
      cancel.abort();
      return statStoredHeads(...asked);
    };

    const result = await runBrainCommand({
      store,
      command: '[[ near/p0.md -nt far/b.md ]]',
      signal: cancel.signal,
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(store.calls.statStoredHeads).toBe(1);
  });
});

describe('construction configuration', () => {
  test('the registered command set is exactly the intended list', async () => {
    const universe = [
      ...new Set([
        ...getCommandNames(),
        ...getNetworkCommandNames(),
        'python3',
        'python',
        'node',
        'js-exec',
        'tar',
        'yq',
        'xan',
        'sqlite3',
        'patch',
        'wget',
      ]),
    ];
    const store = memoryStore({});
    const result = await runBrainCommand({
      store,
      command: universe
        .map((name) => `type ${name} >/dev/null 2>/dev/null && echo ${name}`)
        .join('; '),
    });

    expect(result.stdout.trim().split('\n').sort()).toEqual([...BRAIN_COMMANDS].sort());
  });

  test('network, python and javascript commands are unavailable', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command:
        'curl https://example.com; python3 -c 1; node -e 1; js-exec 1; tar -cf x.tar a.md; patch a.md',
    });

    expect(result.stderr.match(/command not (found|available)/g)).toHaveLength(6);
    expect(result.changes?.wrote).toEqual([]);
  });

  test('HOME points at a path with no mount', async () => {
    const result = await runBrainCommand({ store: memoryStore({}), command: 'echo $HOME' });

    expect(result.stdout).toBe('/home/agent\n');
  });
});

describe('per-call limits', () => {
  const MIB_TEXT = `${'x'.repeat(99)}\n`.repeat(10_486);

  test.each([
    ['under', 4 * 1024 * 1024 - 1, false],
    ['over', 4 * 1024 * 1024 + 1, true],
  ] as const)(
    'redirected output %s 8 MiB is bounded across the whole call',
    async (_side, bytes, refused) => {
      const result = await runBrainCommand({
        store: memoryStore({ 'payload.txt': 'x'.repeat(bytes) }),
        command: 'cat payload.txt > first.txt; cat payload.txt > second.txt',
      });
      if (refused) {
        expect(result.refusal).toMatchObject({ code: 'output-too-large' });
        expect(result.changes).toBeUndefined();
      } else {
        expect(result.exitCode).toBe(0);
        expect(result.refusal).toBeUndefined();
        expect(result.changes?.wrote.map((entry) => entry.path)).toEqual([
          'first.txt',
          'second.txt',
        ]);
      }
    },
  );

  test.each([
    ['one redirect', 'cat > big.bin', 9, 'big.bin'],
    [
      'an append after a smaller write',
      'cat > big.bin && cp big.bin p && cat p >> big.bin',
      6.5,
      'big.bin',
    ],
    [
      'a redirect in a subfolder after cd',
      'mkdir -p out && cd out && cat > big.bin',
      9,
      'out/big.bin',
    ],
  ] as const)(
    'a write over 8 MiB through %s is refused naming the file it was writing',
    async (_shape, command, mib, path) => {
      const result = await runBrainCommand({
        store: memoryStore({}),
        command,
        stdin: 'q'.repeat(mib * 1024 * 1024),
      });

      expect(result.refusal).toMatchObject({ code: 'output-too-large', path });
      expect(result.changes).toBeUndefined();
    },
  );

  test.each([
    ['a pipe', 'cat payload.txt | wc -c'],
    ['a redirect out of the brain', 'cat payload.txt > /dev/null'],
    ['a pipe after a finished write', 'echo x > a.md; cat payload.txt | wc -c'],
    [
      'a pipe after a file is created without a redirect',
      'touch made.txt; cat payload.txt | wc -c',
    ],
    ['a pipe after an empty redirect', ': > log.md; cat payload.txt | wc -c'],
    ['output after an empty redirect', ': > log.md; cat payload.txt'],
  ] as const)('more than 8 MiB through %s is refused naming no file', async (_shape, command) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'payload.txt': 'x'.repeat(9 * 1024 * 1024) }),
      command,
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large', path: '' });
  });

  test('output over 512 KiB fails the whole command and stages nothing', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': MIB_TEXT, 'a.md': 'alpha\n' }),
      command: 'echo x >> a.md; cat big.txt',
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test('output over 512 KiB after an empty redirect is refused naming no file', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': MIB_TEXT }),
      command: ': > log.md; grep -r x .',
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large', path: '' });
  });

  test('read explanations that lengthen the output past 512 KiB fail the whole command', async () => {
    const names = Array.from({ length: 200 }, (_, index) => `img/${index}.png`);
    const pages = { 'big.txt': `${'x'.repeat(99)}\n`.repeat(5130), 'a.md': 'alpha\n' };
    const command = `echo x >> a.md; cat big.txt ${names.join(' ')}`;
    const binary = Object.fromEntries(
      names.map((name) => [name, { byteLength: 3, contentType: 'image/png' }]),
    );

    const missing = await runBrainCommand({ store: memoryStore(pages), command });
    expect(missing.refusal).toBeUndefined();

    const result = await runBrainCommand({
      store: memoryStore(pages, [], { assets: binary }),
      command,
    });
    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  test('shell output over 512 KiB fails even when read explanations would shorten it', async () => {
    const names = Array.from({ length: 300 }, (_, index) => `img/${index}.png`);
    const stderr = names.map((name) => `cat: ${name}: No such file or directory\n`).join('');
    const pages = {
      'big.txt': `${'x'.repeat(512 * 1024 - stderr.length)}\n`,
      'a.md': 'alpha\n',
    };
    const command = `echo x >> a.md; cat big.txt ${names.join(' ')}`;
    const uploading = Object.fromEntries(
      names.map((name) => [name, { byteLength: 3, state: 'uploading' as const }]),
    );

    const missing = await runBrainCommand({ store: memoryStore(pages), command });
    expect(missing.refusal).toMatchObject({ code: 'output-too-large' });

    const result = await runBrainCommand({
      store: memoryStore(pages, [], { assets: uploading }),
      command,
    });
    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  const MENTIONING_PAGES = Object.fromEntries(
    Array.from({ length: 400 }, (_, page) => [
      `docs/${String(page).padStart(3, '0')}.md`,
      Array.from(
        { length: 200 },
        (_, line) => `line ${line} of page ${page} names an agent\n`,
      ).join(''),
    ]),
  );

  test.each(['grep', 'egrep', 'fgrep'])(
    '%s -rn piped into head stops reading pages once head has its lines',
    async (grep) => {
      const store = memoryStore(MENTIONING_PAGES, ['docs']);
      const result = await runBrainCommand({
        store,
        command: `${grep} -rn agent docs | head -3`,
      });

      expect(result.refusal).toBeUndefined();
      expect(result.stdout.split('\n').filter(Boolean)).toHaveLength(3);
      expect(store.counts.mirrorReads).toBeLessThan(100);
    },
  );

  test.each([
    ['grep -rl agent docs | wc -l', '400'],
    ['grep -rn agent docs | wc -l', '80000'],
  ])('%s still reads every page', async (command, count) => {
    const store = memoryStore(MENTIONING_PAGES, ['docs']);
    const result = await runBrainCommand({ store, command });

    expect(result.stdout.trim()).toBe(count);
    expect(store.counts.mirrorReads).toBe(400);
  });

  test('a streamed grep pipeline is still bounded by the per-call output limit', async () => {
    const result = await runBrainCommand({
      store: memoryStore(MENTIONING_PAGES, ['docs']),
      command: 'grep -rn agent docs | cat',
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  function mibPages(count: number): Record<string, string> {
    const line = (row: number) => `row ${row} the quick brown fox jumps over agent notes\n`;
    const page = (offset: number) => {
      const rows: string[] = [];
      for (let row = 0, bytes = 0; bytes < 1024 * 1024; row++) {
        rows.push(line(row + offset));
        bytes += rows[rows.length - 1]?.length ?? 0;
      }
      return rows.join('');
    };
    return Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`big/${index}.md`, page(index)]),
    );
  }

  function steppingClock(msPerMiB: number): SearchClock {
    let now = 0;
    return new SearchClock(1000, {
      now: () => now,
      turn: async () => {
        now += msPerMiB;
      },
    });
  }

  test.each(["grep -rcE 'qu.*k.*fox.*n' big", "rg -c 'qu.*k.*fox.*n' big"])(
    '%s past the search time budget is refused after scanning fewer files',
    async (command) => {
      const store = memoryStore(mibPages(16), ['big']);
      const result = await runBrainCommand({ store, command, searchClock: steppingClock(200) });

      expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
      expect(result.exitCode).not.toBe(0);
      expect(result.changes).toBeUndefined();
      expect(result.stdout.split('\n').filter(Boolean).length).toBeLessThan(16);
    },
  );

  const SMALL_PAGES = Object.fromEntries(
    Array.from({ length: 120 }, (_, page) => [`many/${page}.md`, 'an agent line\n'.repeat(8000)]),
  );

  test('a grep refused for time reads no page of a later batch', async () => {
    const store = memoryStore(SMALL_PAGES, ['many']);
    const result = await runBrainCommand({
      store,
      command: 'grep -rc agent many',
      searchClock: steppingClock(2000),
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(store.counts.mirrorReads).toBeLessThanOrEqual(50);
  });

  test('a grep over text files refused for time reads no file of a later batch', async () => {
    const assets = Object.fromEntries(
      Object.entries(SMALL_PAGES).map(([path, text]) => {
        const bytes = new TextEncoder().encode(text);
        return [
          path.replace(/\.md$/, '.txt'),
          { byteLength: bytes.byteLength, bytes, contentType: 'text/plain' },
        ];
      }),
    );
    const store = memoryStore({}, ['many'], { assets });
    const result = await runBrainCommand({
      store,
      command: 'grep -rc agent many',
      searchClock: steppingClock(2000),
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
    expect(store.calls.assetReads).toBeLessThanOrEqual(50);
  });

  function walkedTextFiles() {
    const bytes = new TextEncoder().encode('plain text\n');
    return memoryStore({}, ['many'], {
      assets: Object.fromEntries(
        Array.from({ length: 200 }, (_, file) => [
          `many/${file % 40}/${file}.txt`,
          { byteLength: bytes.byteLength, bytes, contentType: 'text/plain' },
        ]),
      ),
    });
  }

  function tickingClock(msPerReading: number): SearchClock {
    let now = 0;
    return new SearchClock(1000, {
      now: () => {
        now += msPerReading;
        return now;
      },
      turn: async () => {},
    });
  }

  test.each([
    [
      'refused',
      50,
      {
        code: 'exec-budget-exceeded',
        detail: expect.stringMatching(/^20 seconds of grep.*including the folders they walk/),
      },
    ],
    ['answered', 1, undefined],
  ] as const)(
    'an rg --files walk past or under the search time budget is %s, though it reads no file',
    async (_case, msPerReading, refusal) => {
      const store = walkedTextFiles();
      const result = await runBrainCommand({
        store,
        command: 'rg --files many',
        searchClock: tickingClock(msPerReading),
      });

      expect(result.refusal).toEqual(
        refusal === undefined ? undefined : expect.objectContaining(refusal),
      );
      expect(store.calls.assetReads).toBe(0);
      if (refusal === undefined)
        expect(result.stdout.split('\n').filter(Boolean)).toHaveLength(200);
    },
  );

  test('find walks the same tree on a spent search clock', async () => {
    const result = await runBrainCommand({
      store: walkedTextFiles(),
      command: 'find many -type f',
      searchClock: tickingClock(50),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.split('\n').filter(Boolean)).toHaveLength(200);
  });

  test('a grep under the search time budget succeeds', async () => {
    const result = await runBrainCommand({
      store: memoryStore(mibPages(4), ['big']),
      command: 'grep -rc agent big',
      searchClock: steppingClock(200),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.split('\n').filter(Boolean)).toHaveLength(4);
  });

  const LARGE_MENTIONING_PAGES = Object.fromEntries(
    Array.from({ length: 200 }, (_, page) => [
      `docs/${String(page).padStart(3, '0')}.md`,
      'an agent line that pads the page out to roughly one hundred bytes of text, then more\n'.repeat(
        500,
      ),
    ]),
  );

  test.each([
    ['alone', 'grep -rn agent docs | sort | head -1'],
    ['after a write', 'echo x >> a.md; grep -rn agent docs | sort | head -1'],
  ])(
    'a streamed grep past 8 MiB into a buffering consumer %s fails the whole command as output-too-large',
    async (_case, command) => {
      const result = await runBrainCommand({
        store: memoryStore({ ...LARGE_MENTIONING_PAGES, 'a.md': 'alpha\n' }, ['docs']),
        command,
      });

      expect(result.refusal).toMatchObject({ code: 'output-too-large' });
      expect(result.exitCode).not.toBe(0);
      expect(result.changes).toBeUndefined();
    },
  );

  async function cpuTimed<T>(run: () => Promise<T>): Promise<{ result: T; cpuMs: number }> {
    const before = process.cpuUsage();
    const result = await run();
    const used = process.cpuUsage(before);
    return { result, cpuMs: (used.user + used.system) / 1000 };
  }

  test.each([
    ['under', 500 * 1024, undefined],
    ['over', 1024 * 1024, 'output-too-large'],
  ] as const)(
    'a stderr line %s 512 KiB shaped like a cp error after a binary read costs under a second of CPU',
    async (_side, bytes, code) => {
      const separator = "': EACCES: permission denied, cp '/";
      const line = `cp: cannot copy '${separator.repeat(Math.floor(bytes / separator.length))}z`;
      const { result, cpuMs } = await cpuTimed(() =>
        runBrainCommand({
          store: memoryStore({}, [], {
            assets: { 'img/x.png': { byteLength: 10, contentType: 'image/png' } },
          }),
          command: 'cat img/x.png; cat >&2',
          stdin: line,
        }),
      );

      expect(cpuMs).toBeLessThan(1_000);
      expect(result.assetReads).toMatchObject([{ path: 'img/x.png', outcome: 'binary' }]);
      expect(result.refusal?.code).toBe(code);
      expect(result.stderr).toContain(line);
    },
  );

  test('missing-file lines after a binary read, beside a command naming 40,000 files, cost under two seconds of CPU', async () => {
    const redirects = Array.from({ length: 40_000 }, (_, index) => `< d/a${index}`).join(' ');
    const lines = Array.from({ length: 16_000 }, () => 'x: q: No such file or directory').join(
      '\n',
    );
    const { result, cpuMs } = await cpuTimed(() =>
      runBrainCommand({
        store: memoryStore({}, [], {
          assets: { 'img/x.png': { byteLength: 10, contentType: 'image/png' } },
        }),
        command: `cat img/x.png; true 2>/dev/null ${redirects}; cat >&2`,
        stdin: lines,
      }),
    );

    expect(cpuMs).toBeLessThan(2_000);
    expect(result.refusal).toBeUndefined();
    expect(result.stderr).toBe(
      `cat: img/x.png: binary file, not readable as text (see filesRead)\n${lines}`,
    );
  });

  test.each([
    ['only /project paths', ' /project/'.repeat(50_000)],
    [
      '/project paths after a missed path',
      `cat: x: No such file or directory${' /project/'.repeat(49_990)}`,
    ],
  ])(
    'a stderr line near the output limit made of %s comes back unhinted for under a second of CPU',
    async (_shape, line) => {
      const { result, cpuMs } = await cpuTimed(() =>
        runBrainCommand({ store: memoryStore(FIXTURE), command: 'cat >&2', stdin: line }),
      );

      expect(cpuMs).toBeLessThan(1_000);
      expect(result.refusal).toBeUndefined();
      expect(result.stderr).toBe(line);
    },
  );

  test('the same file piped through head stays under the output limit', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': MIB_TEXT }),
      command: 'cat big.txt | head -n 2',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toBe(`${'x'.repeat(99)}\n`.repeat(2));
  });

  test.each([
    ['an excessive printf width', "printf '%100000000d' 1"],
    ['a nested shell with redirected errors', "bash -c 'f(){ f; }; f' 2>/dev/null"],
    ['awk reading more than 10,000 records', "seq 10001 | awk '{ n++ } END { print n }'"],
    [
      'awk reading more than 10,000 records set by RS',
      "seq -s ';' 10001 | awk -v RS=';' 1 | wc -l",
    ],
  ])('a limit in %s discards earlier writes', async (_, command) => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo hi > a.md; ${command}; echo after`,
    });

    expect(result.refusal).toMatchObject({
      code: 'exec-budget-exceeded',
      detail: expect.any(String),
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test.each([
    'wc -c',
    'sed -n p | wc -c',
    "awk '{ print length($0) }'",
    "jq -R 'length'",
    `v=$(cat); echo \${#v}`,
    'cat | wc -c',
  ])('7 MiB of standard input passes through %s', async (command) => {
    const size = 7 * 1024 * 1024;
    const result = await runBrainCommand({
      store: memoryStore({}),
      command,
      stdin: 'x'.repeat(size),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe(String(size));
  });

  test('one 8 MiB shell variable leaves room for a write', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo staged > note.md; a=$(cat); a="$a$a"; echo \${#a}`,
      stdin: 'x'.repeat(4 * 1024 * 1024),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('8388608\n');
    expect(result.changes?.wrote).toEqual([{ path: 'note.md', op: 'create', bytes: 7 }]);
  });

  test.each([
    [4, `v=$(cat); w=$v; x=$v; (true); printf %s "$x" | wc -c`],
    [4, `v=$(cat); f(){ printf %s "$1" | wc -c; }; f "$v"`],
    [4, `v=$(cat); set -- "$v"; (true); printf %s "$1" | wc -c`],
  ])('a %i MiB captured value passes through %s', async (mebibytes, command) => {
    const size = mebibytes * 1024 * 1024;
    const result = await runBrainCommand({
      store: memoryStore({}),
      command,
      stdin: 'x'.repeat(size),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe(String(size));
  });

  const expandedWord = `"\${a^^}"`;
  test.each([
    [
      '12 scalar variables',
      Array.from({ length: 12 }, (_, i) => `v${i}=${expandedWord}`).join('; '),
    ],
    ['24 array elements', `items=(${Array(24).fill(expandedWord).join(' ')})`],
    ['30 arguments to true', `true ${Array(15).fill(`${expandedWord} "\${a,,}"`).join(' ')}`],
    [
      '30 for loop words',
      `for x in ${Array(15).fill(`${expandedWord} "\${a,,}"`).join(' ')}; do :; done`,
    ],
  ])('8 MiB values in %s discard earlier writes', async (_, body) => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo staged > note.md; a=$(cat); a="$a$a"; { ${body}; } 2>/dev/null || true; true`,
      stdin: 'x'.repeat(4 * 1024 * 1024),
    });

    expect({
      exitCode: result.exitCode,
      refusal: result.refusal?.code,
      changes: result.changes,
    }).toEqual({ exitCode: 126, refusal: 'exec-budget-exceeded', changes: undefined });
  });

  test('doubling a shell string past 10 MiB discards earlier writes even with stderr redirected', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo hi > a.md; { s=abcdefghijk; for i in {1..20}; do s="$s$s"; done; } 2>/dev/null; echo \${#s}`,
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test('a hidden sh limit takes precedence over a later output limit', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': 'x'.repeat(9 * 1024 * 1024) }),
      command: "echo hi > a.md; sh -c 'f(){ f; }; f' 2>/dev/null || true; cat big.txt",
    });

    expect(result.stderr).toContain('output size limit exceeded');
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  test('a redirected awk limit discards only its own command’s writes', async () => {
    const ordinaryWaiting = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const gated = memoryStore({ 'gate.md': 'go\n' });
    const pending = runBrainCommand({
      store: {
        ...gated,
        corpus: {
          ...gated.corpus,
          readMirroredHead: async (name) => {
            ordinaryWaiting.resolve();
            await gate.promise;
            return gated.corpus.readMirroredHead(name);
          },
        },
      },
      command: 'echo hi > a.md; cat gate.md',
    });
    const settledFirst = pending.then(
      () => 'ordinary call settled',
      () => 'ordinary call settled',
    );
    let limited: Awaited<ReturnType<typeof runBrainCommand>>;
    try {
      const first = await Promise.race([
        ordinaryWaiting.promise.then(() => 'ordinary call reading'),
        settledFirst,
      ]);
      expect(first).toBe('ordinary call reading');
      limited = await runBrainCommand({
        store: memoryStore({}),
        command: "echo hi > a.md; awk 'BEGIN { for (i=0;i<10001;i++) x++ }' 2>/dev/null || true",
      });
    } finally {
      gate.resolve();
    }
    const ordinary = await pending;

    expect(limited.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(limited.changes).toBeUndefined();
    expect(ordinary.stdout).toBe('go\n');
    expect(ordinary.refusal).toBeUndefined();
    expect(ordinary.changes?.wrote).toEqual([{ path: 'a.md', op: 'create', bytes: 3 }]);
  });

  test('a limit discards earlier writes when a later redirect fails', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command:
        "echo hi > a.md; awk 'BEGIN { for (i=0;i<10001;i++) x++ }' 2>/dev/null || true; { rm -f b.md; mkdir b.md; echo x; } > b.md",
    });

    expect(result.stderr).toContain('EISDIR');
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.exitCode).toBe(1);
    expect(result.changes).toBeUndefined();
  });

  test.each([
    ['jq', `jq -n -r '"x" * 9000000' > out.txt`],
    [
      'awk',
      `awk 'BEGIN { s = sprintf("%1000s", ""); while (n < 9000) { print s; n++ } }' > out.txt`,
    ],
    [
      'awk printf',
      `awk 'BEGIN { s = sprintf("%10000s", ""); for (i = 0; i < 7; i++) s = s s; while (n < 9) { printf "%s", s; n++ } }' > out.txt`,
    ],
    ['printf', `s=x; for i in {1..23}; do s="$s$s"; done; printf '%s' "\${s}y" > out.txt`],
  ])('%s output past the pipe limit is refused as too large', async (_, command) => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo hi > a.md; ${command}`,
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  test('sed building more than 10 MiB in place is refused as a work budget limit, not as output', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': `${'x'.repeat(999)}\n`.repeat(7 * 1024) }),
      command: "echo hi > a.md; sed -i 's/x/xx/g' big.txt",
    });

    expect(result.refusal).toMatchObject({
      code: 'exec-budget-exceeded',
      detail: expect.stringContaining('text or working memory'),
    });
    expect(result.changes).toBeUndefined();
  });

  test('a command that exits 126 on its own is not an output or budget refusal', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: 'echo "total output size exceeded" >&2; exit 126',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(126);
  });

  test('printing a limit diagnostic to stderr does not discard a write', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: 'echo hi > a.md; echo "grep: output size limit exceeded (8388608 bytes)" >&2',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.changes?.wrote).toEqual([{ path: 'a.md', op: 'create', bytes: 3 }]);
  });

  test('a shell loop past the operation limit fails as exec-budget-exceeded', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'alpha\n' }),
      command: 'echo x >> a.md; while true; do true; done',
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  test('a scan that reads past the read budget fails as exec-budget-exceeded', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`notes/n${index}.md`, `note ${index}\n`]),
    );
    const result = await runBrainCommand({
      store: memoryStore(files),
      command: 'grep -rl note .',
      readBudget: { files: 30, bytes: 1024 * 1024 },
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
  });

  test('a scan inside the read budget runs', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`notes/n${index}.md`, `note ${index}\n`]),
    );
    const result = await runBrainCommand({
      store: memoryStore(files),
      command: 'grep -rl note . | wc -l',
      readBudget: { files: 40, bytes: 1024 * 1024 },
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.trim()).toBe('40');
  });

  test('bytes read count against the read budget', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'a'.repeat(600), 'b.md': 'b'.repeat(600) }),
      command: 'wc -c a.md b.md',
      readBudget: { files: 100, bytes: 1000 },
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
  });

  test('moving more files than one call may search links for refuses before any search', async () => {
    const images = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`img/i${index}.png`, { byteLength: 3 }]),
      );
    const page = { 'a.md': '![First](img/i0.png)\n' };

    const within = await runBrainCommand({
      store: memoryStore(page, [], { assets: images(10) }),
      command: 'mkdir media && mv img/*.png media/',
    });
    expect(within.refusal).toBeUndefined();
    expect(within.changes?.documents.map((document) => document.path)).toEqual(['a.md']);

    const past = memoryStore(page, [], { assets: images(11) });
    const refused = await runBrainCommand({
      store: past,
      command: 'mkdir media && mv img/*.png media/',
    });
    expect(refused.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(refused.changes).toBeUndefined();
    expect(past.calls.mentionReads).toBe(0);

    const folder = await runBrainCommand({ store: past, command: 'mv img media' });
    expect(folder.refusal).toBeUndefined();
    expect(folder.changes?.documents.map((document) => document.path)).toEqual(['a.md']);
    expect(past.calls.mentionReads).toBe(1);
  });

  test('a moved folder counts once toward the same budget as the files moved on their own', async () => {
    const assets = (count: number) =>
      Object.fromEntries([
        ...Array.from({ length: count }, (_, index) => [`img/i${index}.png`, { byteLength: 3 }]),
        ['docs/chart.png', { byteLength: 3 }],
      ]);
    const page = { 'a.md': '![First](img/i0.png) ![Chart](docs/chart.png)\n' };
    const command = 'mkdir media && mv img/*.png media/ && mv docs archive';

    const within = await runBrainCommand({
      store: memoryStore(page, [], { assets: assets(9) }),
      command,
    });
    expect(within.refusal).toBeUndefined();
    expect(within.changes?.documents.map((document) => document.path)).toEqual(['a.md']);

    const past = memoryStore(page, [], { assets: assets(10) });
    const refused = await runBrainCommand({ store: past, command });
    expect(refused.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(refused.changes).toBeUndefined();
    expect(past.calls.mentionReads).toBe(0);
  });

  test('a name with a space searches two needles, so five such files move and six refuse', async () => {
    const shots = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`img/Shot ${index}.png`, { byteLength: 3 }]),
      );
    const page = { 'a.md': '![First](img/Shot%200.png)\n' };

    const within = await runBrainCommand({
      store: memoryStore(page, [], { assets: shots(5) }),
      command: 'mkdir media && mv img/Shot*.png media/',
    });
    expect(within.refusal).toBeUndefined();
    expect(within.changes?.documents.map((document) => document.path)).toEqual(['a.md']);

    const past = memoryStore(page, [], { assets: shots(6) });
    const refused = await runBrainCommand({
      store: past,
      command: 'mkdir media && mv img/Shot*.png media/',
    });
    expect(refused.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(refused.changes).toBeUndefined();
    expect(past.calls.mentionReads).toBe(0);
  });

  test('plain and spaced names share one budget, so eight plain and one spaced move and eight plain and two spaced refuse', async () => {
    const mixed = (spaced: number) =>
      Object.fromEntries([
        ...Array.from({ length: 8 }, (_, index) => [`img/i${index}.png`, { byteLength: 3 }]),
        ...Array.from({ length: spaced }, (_, index) => [
          `img/Shot ${index}.png`,
          { byteLength: 3 },
        ]),
      ]);
    const page = { 'a.md': '![First](img/i0.png)\n' };

    const within = await runBrainCommand({
      store: memoryStore(page, [], { assets: mixed(1) }),
      command: 'mkdir media && mv img/*.png media/',
    });
    expect(within.refusal).toBeUndefined();
    expect(within.changes?.documents.map((document) => document.path)).toEqual(['a.md']);

    const past = memoryStore(page, [], { assets: mixed(2) });
    const refused = await runBrainCommand({
      store: past,
      command: 'mkdir media && mv img/*.png media/',
    });
    expect(refused.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(refused.changes).toBeUndefined();
    expect(past.calls.mentionReads).toBe(0);
  });

  const WAITS = [
    'echo x > a.md && sleep 3600 && echo y > b.md',
    'echo x > a.md && timeout 3600 sleep 3600',
    "echo x > a.md && timeout 1d bash -c 'sleep 3600; sleep 3600'",
  ];

  test.each(WAITS)(
    '%s fails as exec-budget-exceeded at the wall-clock deadline',
    async (command) => {
      const started = Date.now();
      const result = await runBrainCommand({ store: memoryStore({}), command, deadlineMs: 50 });

      expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
      expect(result.changes).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(5_000);
    },
  );

  function heldProcessor() {
    const realNow = performance.now.bind(performance);
    let heldMs = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + heldMs);
    onTestFinished(() => clock.mockRestore());
    return () => {
      heldMs += EXEC_DEADLINE_MS;
    };
  }

  test('a command that holds the processor past the deadline, so no timer runs, is stopped before the next one', async () => {
    const hold = heldProcessor();
    const files = memoryStore({ 'a.md': 'one\n', 'b.md': 'two\n' });
    const read: string[] = [];
    const store = {
      ...files,
      corpus: {
        ...files.corpus,
        readMirroredHead: (name: string) => {
          read.push(name);
          hold();
          return files.corpus.readMirroredHead(name);
        },
      },
    };
    const result = await runBrainCommand({ store, command: 'echo x > c.md; cat a.md; cat b.md' });

    expect(read).toEqual(['a.md']);
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  test.each([
    {
      label: 'a loop of commands',
      command: 'for i in 1 2 3; do echo $i; done',
      operation: 'exists',
    },
    { label: 'a search that skips the pages', command: 'grep -rn zebra .', operation: 'readFile' },
    { label: 'a listing with sizes and dates', command: 'ls -lR .', operation: 'stat' },
    { label: 'a directory listing', command: 'ls .', operation: 'readdir' },
    {
      label: 'a walk through the folders',
      command: 'find . -name "*.txt"',
      operation: 'readdirWithFileTypes',
    },
  ] as const)(
    '$label that holds the processor lets others in before it ends',
    async ({ command, operation }) => {
      const store = memoryStore({ 'a/one.md': 'one\n', 'b/two.md': 'two\n' });
      const project = new CrdtFileSystem(store);
      const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
      const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now());
      onTestFinished(() => clock.mockRestore());
      const fs: Partial<Record<typeof operation, (path: string) => Promise<unknown>>> = bash.fs;
      const read = fs[operation]?.bind(fs);
      if (!read) throw new Error(`The shell does not support ${operation}`);
      const turns: boolean[] = [];
      vi.spyOn(fs, operation).mockImplementation(async (path) => {
        clock.mockReturnValue(performance.now() + 60);
        let served = false;
        setImmediate(() => {
          served = true;
        });
        const result = await read(path);
        turns.push(served);
        return result;
      });

      const result = await execSettled(bash, command);
      expect(result.stderr).toBe('');
      expect(turns).toContain(true);
    },
  );

  test('a move whose link rewriting holds the processor past the deadline is refused', async () => {
    const hold = heldProcessor();
    const files = memoryStore({ 'a.md': '![Logo](img/logo.png)\n' }, [], {
      assets: { 'img/logo.png': { byteLength: 3 } },
    });
    const store = {
      ...files,
      rewriteAssetLinks: (...rewrite: Parameters<typeof files.rewriteAssetLinks>) => {
        hold();
        return files.rewriteAssetLinks(...rewrite);
      },
    };
    const result = await runBrainCommand({ store, command: 'mv img/logo.png img/new.png' });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  test('a command whose staged changes are read past the deadline is refused', async () => {
    const hold = heldProcessor();
    const { stagedChanges } = CrdtFileSystem.prototype;
    const reading = vi
      .spyOn(CrdtFileSystem.prototype, 'stagedChanges')
      .mockImplementation(function (this: CrdtFileSystem) {
        hold();
        return stagedChanges.call(this);
      });
    onTestFinished(() => reading.mockRestore());

    const result = await runBrainCommand({ store: memoryStore({}), command: 'echo x > a.md' });

    expect(reading).toHaveBeenCalledOnce();
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  test('a cancel that lands while the last linking page is rewritten refuses the move with nothing staged', async () => {
    const cancel = new AbortController();
    let rewritten = 0;
    const files = memoryStore({ 'a.md': '![Logo](img/logo.png)\n' }, [], {
      assets: { 'img/logo.png': { byteLength: 3 } },
    });
    const store = {
      ...files,
      rewriteAssetLinks: (...rewrite: Parameters<typeof files.rewriteAssetLinks>) => {
        rewritten += 1;
        cancel.abort();
        return files.rewriteAssetLinks(...rewrite);
      },
    };

    const result = await runBrainCommand({
      store,
      command: 'mv img/logo.png logo.png',
      signal: cancel.signal,
    });

    expect(rewritten).toBe(1);
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  const quote = (script: string) => `'${script.replaceAll("'", `'\\''`)}'`;
  const NEST = `bash -c ${quote(
    `for i in $(seq 20); do bash -c ${quote(
      `for j in $(seq 20); do bash -c ${quote('for k in $(seq 3000); do true; done')}; done`,
    )}; done`,
  )}`;

  test.each([
    ['a three-level bash -c nest', `echo x > a.md; ${NEST}`],
    ['the same nest under timeout', `echo x > a.md; timeout 1d ${NEST}`],
    [
      'a nested loop past its own limit',
      "echo x > a.md; bash -c 'for i in $(seq 20000); do true; done'; true",
    ],
  ])('%s shares one work budget and refuses the whole exec', async (_name, command) => {
    const started = Date.now();
    const result = await runBrainCommand({ store: memoryStore({}), command });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test.each(WAITS)('%s stops when its request aborts and commits nothing', async (command) => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    const started = Date.now();
    const result = await runBrainCommand({
      store: memoryStore({}),
      command,
      signal: abort.signal,
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('what a connection saw in an earlier call', () => {
  const rewrite = "cat > plan.md <<'EOF'\nONE\ntwo\nEOF";

  test('a rewrite in a later call merges with an edit made after this connection read the file', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    const connection = { id: 'conn-a', views: new ConnectionViews() };
    await runBrainCommand({ store, command: 'cat plan.md', connection });
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three from a human\n'));

    const result = await runBrainCommand({ store, command: rewrite, connection });

    const [document] = result.changes?.documents ?? [];
    expect(document?.baseVersion).toEqual({ epoch: 'e1', seq: 1 });
    expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe(
      'ONE\ntwo\nthree from a human\n',
    );
  });

  test('a rewrite given the version it read merges after that read was forgotten', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    const [read] = (await runBrainCommand({ store, command: 'cat plan.md' })).reads;
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three from a human\n'));

    const result = await runBrainCommand({
      store,
      command: rewrite,
      base: new Map([['plan.md', read?.version ?? { epoch: '', seq: 0 }]]),
    });

    const [document] = result.changes?.documents ?? [];
    expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe(
      'ONE\ntwo\nthree from a human\n',
    );
  });

  test('a connection that never read the file cannot overwrite it', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    await runBrainCommand({
      store,
      command: 'cat plan.md',
      connection: { id: 'conn-a', views: new ConnectionViews() },
    });
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three from a human\n'));

    const result = await runBrainCommand({
      store,
      command: rewrite,
      connection: { id: 'conn-a', views: new ConnectionViews() },
      refuseUnreadOverwrites: true,
    });

    expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
    expect(result.changes).toBeUndefined();
  });
});

describe('replacing a page this command never read', () => {
  test('a read earlier in the same command cannot authorize an appended newer head', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    const readMirroredHead = store.corpus.readMirroredHead;
    let edited = false;
    const result = await runBrainCommand({
      store: {
        ...store,
        corpus: {
          ...store.corpus,
          readMirroredHead: async (...args) => {
            const read = await readMirroredHead(...args);
            if (!edited) {
              edited = true;
              store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'human\n'));
            }
            return read;
          },
        },
      },
      command: 'cat plan.md > /dev/null && echo x >> plan.md && echo new > plan.md',
      refuseUnreadOverwrites: true,
    });
    expect(edited).toBe(true);
    expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
    expect(result.changes).toBeUndefined();
  });

  test.each(['connection', 'explicit-base'] as const)(
    'an append before replacement cannot authorize a newer unread head via %s',
    async (source) => {
      const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
      const connection = { id: 'append-then-replace', views: new ConnectionViews() };
      const read = await runBrainCommand({ store, command: 'cat plan.md', connection });
      const version = read.reads?.find((entry) => entry.documentPath === 'plan.md')?.version;
      expect(version).toBeDefined();
      if (!version) throw new Error('the initial read has no version');
      store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'human\n'));
      const result = await runBrainCommand({
        store,
        command: 'echo x >> plan.md && echo new > plan.md',
        ...(source === 'connection' ? { connection } : { base: new Map([['plan.md', version]]) }),
        refuseUnreadOverwrites: true,
      });
      expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
      expect(result.changes).toBeUndefined();
      const retried = await runBrainCommand({
        store,
        command: 'echo x >> plan.md && cat plan.md && echo new > plan.md',
        ...(source === 'connection' ? { connection } : { base: new Map([['plan.md', version]]) }),
        refuseUnreadOverwrites: true,
      });
      expect(retried.refusal).toBeUndefined();
      expect(retried.stdout).toBe('one\ntwo\nhuman\nx\n');
      const [document] = retried.changes?.documents ?? [];
      expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe('new\n');
    },
  );

  test.each([
    'echo new > plan.md',
    "cat > plan.md <<'EOF'\nnew\nEOF",
    'echo new > other.md && cp other.md plan.md',
    'echo new > other.md && mv other.md plan.md',
    'echo more >> plan.md && echo new > plan.md',
    'rm plan.md && echo new > plan.md',
    'echo new > plan.md && cat plan.md > /dev/null && echo newer > plan.md',
  ])('%s is refused', async (command) => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });

    const result = await runBrainCommand({ store, command, refuseUnreadOverwrites: true });

    expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test.each([
    ['a read earlier in the command', 'cat plan.md > /dev/null && echo new > plan.md', 'new\n'],
    ['an edit of what it reads', "sed -i 's/one/ONE/' plan.md", 'ONE\ntwo\n'],
    ['an append', 'echo three >> plan.md', 'one\ntwo\nthree\n'],
    [
      'a write that keeps every character',
      'printf "zero\\none\\ntwo\\n" > plan.md',
      'zero\none\ntwo\n',
    ],
    [
      'an edit after an append',
      "echo x >> plan.md && sed -i 's/one/ONE/' plan.md",
      'ONE\ntwo\nx\n',
    ],
    [
      'a replace after reading an appended page',
      'echo x >> plan.md && cat plan.md > /dev/null && echo new > plan.md',
      'new\n',
    ],
  ])('%s is allowed', async (_name, command, expected) => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });

    const result = await runBrainCommand({ store, command, refuseUnreadOverwrites: true });

    expect(result.refusal).toBeUndefined();
    const [document] = result.changes?.documents ?? [];
    expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe(expected);
  });

  test('reading one page does not permit replacing another', async () => {
    const store = memoryStore({ 'other.md': 'other\n', 'plan.md': 'one\ntwo\n' });

    const result = await runBrainCommand({
      store,
      command: 'cat other.md > /dev/null && echo new > plan.md',
      refuseUnreadOverwrites: true,
    });

    expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
    expect(result.changes).toBeUndefined();
  });

  test('a new page and an empty page need no read', async () => {
    const store = memoryStore({ 'empty.md': '' });

    const result = await runBrainCommand({
      store,
      command: 'echo new > fresh.md && echo new > empty.md',
      refuseUnreadOverwrites: true,
    });

    expect(result.refusal).toBeUndefined();
    expect(result.changes?.documents).toHaveLength(2);
  });

  test('a refused command leaves no view behind', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    const views = new ConnectionViews();

    const refused = await runBrainCommand({
      store,
      command: 'cat plan.md && echo x > /outside',
      connection: { id: 'conn-a', views },
    });

    expect(refused.refusal).toMatchObject({ code: 'outside-brain' });
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toBeUndefined();
  });
});

describe('names the brain routes refuse', () => {
  test.each([
    'echo x > ok.md && echo x > notes..v2.md',
    'mkdir -p v1..v2/deep',
    'echo x > a.md && mv a.md a..b.md',
    'mkdir src && cp -r src v1..v2',
    "echo x > 'planning .md'",
    'echo x > .private.md',
  ])('%s accepts ordinary dots and spaces', async (command) => {
    const result = await runBrainCommand({ store: memoryStore({}), command });
    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
  });
  test.each([
    'echo x > ok.md && echo x > CON.md',
    "touch 'a\\b.md'",
    'mkdir -p aux/deep',
    "echo x > a.md && mv a.md 'what?.md'",
    'mkdir src && cp -r src bad.',
    "echo x > 'meeting:notes.md'",
  ])('%s fails the whole command as invalid-name', async (command) => {
    const result = await runBrainCommand({ store: memoryStore({}), command });

    expect(result.refusal).toMatchObject({ code: 'invalid-name' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test.each([
    "mkdir -p 'a\nb'",
    "echo x > 'tab\there.md'",
    "echo x > a.md && mv a.md 'del\u007f.md'",
    "mkdir src && cp -r src 'src\rcopy'",
  ])(
    '%j, naming a page or folder with a control character, fails as invalid-name',
    async (command) => {
      const result = await runBrainCommand({ store: memoryStore({}), command });

      expect(result.refusal).toMatchObject({ code: 'invalid-name' });
      expect(result.exitCode).not.toBe(0);
      expect(result.changes).toBeUndefined();
    },
  );

  test.each([
    "echo x > a.md && ln -s a.md 'link\nname.md'",
    "echo x > a.md && ln -s a.md l.md && mv l.md 'l\tm.md'",
  ])('%j, naming a symlink with a control character, fails as invalid-name', async (command) => {
    const result = await runBrainCommand({ store: memoryStore({}), command });

    expect(result.refusal).toMatchObject({ code: 'invalid-name' });
    expect(result.changes).toBeUndefined();
  });

  test.each([
    "sed -i 's/old/new/' 'legacy\nname.md'",
    "echo more >> 'legacy\nname.md'",
    "mv 'legacy\ndir' renamed",
    'mv holder moved',
  ])('%j, on names that already hold a control character, runs', async (command) => {
    const result = await runBrainCommand({
      store: memoryStore(
        {
          'legacy\nname.md': 'old\n',
          'legacy\ndir/a.md': 'a\n',
          'holder/in\tside.md': 'b\n',
        },
        ['', 'legacy\ndir', 'holder'],
      ),
      command,
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.changes).toBeDefined();
  });

  test.each([
    "echo y > 'legacy\ndir/fresh.md'",
    'cp -r holder copy',
    "cp 'legacy\nname.md' holder/",
  ])('%j cannot introduce a new incompatible destination', async (command) => {
    const result = await runBrainCommand({
      store: memoryStore(
        { 'legacy\nname.md': 'old', 'legacy\ndir/a.md': 'a', 'holder/in\tside.md': 'b' },
        ['', 'legacy\ndir', 'holder'],
      ),
      command,
    });
    expect(result.refusal).toMatchObject({ code: 'invalid-name' });
    expect(result.changes).toBeUndefined();
  });

  test.each(["printf x > 'new\nline.txt'", "cp img/x.png 'img/x\ny.png'"])(
    '%j, naming a stored file with a control character, fails as invalid-name',
    async (command) => {
      const base = memoryStore({}, ['', 'img'], {
        assets: { 'img/x.png': { byteLength: 10, contentType: 'image/png' } },
      });
      const result = await runBrainCommand({
        store: { ...base, storesFiles: storedFilesOf(base) },
        command,
      });

      expect(result.refusal).toMatchObject({ code: 'invalid-name' });
      expect(result.changes).toBeUndefined();
    },
  );
});

describe('glob expansion', () => {
  test('unquoted patterns expand, quoted patterns stay literal, and an unmatched pattern stays literal', async () => {
    const store = memoryStore({ 'café/one.md': 'x\n', 'café/two.md': 'y\n', 'plain.md': 'z\n' });

    const expanded = await runBrainCommand({ store, command: 'echo café/*.md' });
    const quoted = await runBrainCommand({ store, command: "echo 'café/*.md'" });
    const unmatched = await runBrainCommand({ store, command: 'ls café/*.txt' });

    const listed = await runBrainCommand({ store, command: "ls 'café/*.md'" });

    expect(expanded.stdout).toBe('café/one.md café/two.md\n');
    expect(listed.stdout).toBe('');
    expect(listed.exitCode).not.toBe(0);
    expect(listed.stderr).toContain('café/*.md');
    expect(quoted.stdout).toBe('café/*.md\n');
    expect(unmatched.exitCode).not.toBe(0);
    expect(unmatched.stderr).toContain('café/*.txt');
  });
});

describe('a rewrite guarded by the digest of the read', () => {
  const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  const guarded = (read: string) =>
    `[ "$(sha256sum a.md | cut -d' ' -f1)" = "${sha(read)}" ] || exit 3\ncat > a.md <<'EOF'\nagent rewrite\nEOF`;

  test('refuses when another writer changed the file after the read', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'peer edit\n' }),
      command: guarded('as read\n'),
    });

    expect(result.exitCode).toBe(3);
    expect(result.changes?.wrote).toEqual([]);
  });

  test('lands when the file is unchanged since the read', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'as read\n' }),
      command: guarded('as read\n'),
    });

    expect(result.exitCode).toBe(0);
    expect(result.changes?.wrote).toHaveLength(1);
  });
});
