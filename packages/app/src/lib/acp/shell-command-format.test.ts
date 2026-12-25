import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { formatShellCommand, revealHiddenCharacters } from './shell-command-format';

describe('formatShellCommand', () => {
  test('laying a command out never drops or invents a character', () => {
    const shellish = fc.string({
      unit: fc.constantFrom(
        'a',
        'b',
        ' ',
        '\t',
        '\n',
        ';',
        '&',
        '|',
        '#',
        '"',
        "'",
        '\\',
        '`',
        '$',
        '(',
        ')',
        '{',
        '}',
        '<',
        '>',
        '\u00a0',
        '\u200b',
        '\ufeff',
      ),
      maxLength: 60,
    });
    const ink = (text: string): string => text.replace(/[ \t\n]/g, '');
    fc.assert(
      fc.property(shellish, (command) => {
        const lines = formatShellCommand(command).map((line) => line.text);
        expect(ink(lines.join('\n'))).toBe(ink(command));
      }),
    );
  });

  test('an empty or whitespace command yields no lines', () => {
    expect(formatShellCommand('')).toEqual([]);
    expect(formatShellCommand('   \n  ')).toEqual([]);
  });

  test.for([
    ['a quoted operator', 'echo "a; b && c || d | e"', ['echo "a; b && c || d | e"']],
    ['an operator in single quotes', "echo 'a; b && c'", ["echo 'a; b && c'"]],
    ['a backslash that ends a single quote', "echo 'C:\\'; ls", ["echo 'C:\\';", 'ls']],
    ['a command substitution', 'x=$(a && b); echo done', ['x=$(a && b);', 'echo done']],
    ['backticks', 'echo `a; b`; c', ['echo `a; b`;', 'c']],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion, not a template placeholder
    ['a parameter default', 'x=${y:-a;b}; z', ['x=${y:-a;b};', 'z']],
    ['an escaped semicolon', 'echo a\\; b', ['echo a\\; b']],
    ['a comment', "ls # it's fine; rm -rf ~", ["ls # it's fine; rm -rf ~"]],
    ['a comment after a statement', 'make; # build && ship', ['make;', '# build && ship']],
    ['a hash inside a word', 'echo a#b; ls', ['echo a#b;', 'ls']],
    ['a short pipeline', 'ls | wc -l', ['ls | wc -l']],
  ] as const)('%s is laid out as the shell reads it', ([, command, lines]) => {
    expect(formatShellCommand(command).map((line) => line.text)).toEqual(lines);
  });

  test('each statement of a one-line command starts a line, and a line end after it changes nothing', () => {
    const lines = ['one &&', 'two ||', 'three;', 'four'];
    for (const command of ['one && two || three; four', 'one && two || three; four\n']) {
      expect(formatShellCommand(command).map((line) => line.text)).toEqual(lines);
    }
  });

  test('a command of several lines keeps its own lines and indents', () => {
    const script = "python3 - <<'EOF'\nfor x in y:\n    print(x); done()\nEOF";
    expect(formatShellCommand(script).map((line) => line.text)).toEqual(script.split('\n'));
  });

  test('a long pipeline goes on in a continued line', () => {
    const long = `echo ${'a'.repeat(72)}`;
    expect(formatShellCommand(`${long} | wc -l`)).toEqual([
      { text: `${long} |`, continuation: false },
      { text: 'wc -l', continuation: true },
    ]);
  });
});

test.for([
  ['a direction override', 'echo safe\u202e; rm', 'echo safe⟨U+202E⟩; rm'],
  ['a zero-width space', 'rm\u200b -rf', 'rm⟨U+200B⟩ -rf'],
  ['a carriage return', 'ls\r', 'ls⟨U+000D⟩'],
  ['a line separator', 'a\u2028b', 'a⟨U+2028⟩b'],
  ['a tag character', 'tag\u{e0041}', 'tag⟨U+E0041⟩'],
] as const)('%s in a command is spelled out', ([, text, shown]) => {
  expect(revealHiddenCharacters(text)).toBe(shown);
});

test('tabs, line ends, wide spaces and other scripts are left as written', () => {
  const text = "grep -n 'x'\tfile\nnext\u00a0— café 日本";
  expect(revealHiddenCharacters(text)).toBe(text);
});
