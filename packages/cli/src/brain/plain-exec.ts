import type { OutputFormat } from '../output-format.ts';

const PLAIN_WORD = /^[\w@%+=:,./][\w@%+=:,./-]*$/;

export function plainCommand(words: readonly string[]): string | undefined {
  if (words.length === 1) return words[0];
  return words.every((word) => PLAIN_WORD.test(word)) ? words.join(' ') : undefined;
}

const BRAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const ROOT_OPTIONS = new Map([
  ['--brain', 'brain'],
  ['--cwd', 'cwd'],
] as const);
const EXEC_OPTIONS = new Map([
  ['--brain', 'brain'],
  ['--summary', 'summary'],
  ['--workdir', 'workdir'],
  ['-w', 'workdir'],
] as const);

export interface PlainExec {
  readonly brain?: string;
  readonly cwd?: string;
  readonly summary?: string;
  readonly workdir?: string;
  readonly stdin: boolean;
  readonly format: OutputFormat;
  readonly command: string;
}

export function readPlainExec(argv: readonly string[]): PlainExec | undefined {
  const values: { brain?: string; cwd?: string; summary?: string; workdir?: string } = {};
  let index = 0;
  const takeValue = (options: ReadonlyMap<string, keyof typeof values>): boolean => {
    const name = options.get(argv[index] ?? '');
    const value = argv[index + 1];
    if (name === undefined || values[name] !== undefined) return false;
    if (!value || value.startsWith('-')) return false;
    values[name] = value;
    index += 2;
    return true;
  };
  while (takeValue(ROOT_OPTIONS));
  if (argv[index] !== 'exec') return undefined;
  index += 1;
  let format: OutputFormat = 'text';
  let stdin = false;
  while (argv[index]?.startsWith('-')) {
    if (argv[index] === '--json') format = 'json';
    else if (argv[index] === '-i' || argv[index] === '--stdin') stdin = true;
    else if (takeValue(EXEC_OPTIONS)) continue;
    else return undefined;
    index += 1;
  }
  const words = argv.slice(index);
  const command = words.length === 0 ? undefined : plainCommand(words);
  if (!command || (values.brain !== undefined && !BRAIN_NAME.test(values.brain))) return undefined;
  return { ...values, stdin, format, command };
}
