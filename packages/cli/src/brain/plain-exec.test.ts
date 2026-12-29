import { expect, test } from 'vitest';
import { readPlainExec } from './plain-exec.ts';

const text = { stdin: false, format: 'text' } as const;

test.for([
  [['exec', 'ls -la | head'], { ...text, command: 'ls -la | head' }],
  [['exec', 'cat', 'notes.md'], { ...text, command: 'cat notes.md' }],
  [['--brain', 'team/notes', 'exec', 'ls'], { ...text, brain: 'team/notes', command: 'ls' }],
  [['exec', '--brain', 'notes', 'ls'], { ...text, brain: 'notes', command: 'ls' }],
  [
    ['--cwd', '/tmp', 'exec', '--json', 'ls'],
    { stdin: false, format: 'json', cwd: '/tmp', command: 'ls' },
  ],
  [
    ['exec', '-i', '--summary', 'Add a page', '-w', 'notes', 'cat > page.md'],
    {
      stdin: true,
      format: 'text',
      summary: 'Add a page',
      workdir: 'notes',
      command: 'cat > page.md',
    },
  ],
] as const)('reads %j as a plain exec', ([argv, plain]) => {
  expect(readPlainExec(argv)).toEqual(plain);
});

test.for([
  [['search', 'exec']],
  [['--no-color', 'exec', 'ls']],
  [['--brain=notes', 'exec', 'ls']],
  [['--brain', 'notes', 'exec', '--brain', 'other', 'ls']],
  [['--brain', '../notes', 'exec', 'ls']],
  [['--brain', '', 'exec', 'ls']],
  [['exec']],
  [['exec', '']],
  [['exec', '--help']],
  [['exec', '--schema', 'ls']],
  [['exec', '--format', 'json', 'ls']],
  [['exec', '--args', '{"command":"ls"}']],
  [['exec', '--summary', '--json', 'ls']],
  [['exec', '-ij', 'ls']],
  [['exec', '--', 'ls']],
  [['exec', 'ls', '-la']],
  [['exec', 'echo', 'two words']],
] as const)('leaves %j to the full program', ([argv]) => {
  expect(readPlainExec(argv)).toBeUndefined();
});
