import { knownLogLevel } from '@inkeep/openknowledge-server/runtime-logger';

interface MainRootOption {
  readonly flags: string;
  readonly description: string;
  readonly defaultValue?: string;
}

const DEFAULT_LOG_LEVEL = 'info';

export function chosenLogLevel(word: string): string | undefined {
  return knownLogLevel(word || DEFAULT_LOG_LEVEL);
}

export function unsupportedLogLevelMessage(level: string): string {
  return `Unsupported --log-level value: ${level}. Use one of: silent, error, warn, info, debug, trace.`;
}

export const MAIN_ROOT_OPTIONS: readonly MainRootOption[] = [
  { flags: '--cwd <path>', description: 'Working directory' },
  {
    flags: '--log-level <level>',
    description: 'Log level: silent, error, warn, info (default), debug, trace',
    defaultValue: DEFAULT_LOG_LEVEL,
  },
  { flags: '--no-color', description: 'Disable color output' },
  { flags: '--color', description: 'Force color output' },
];

export function applyColorFlags(argv: readonly string[], env: NodeJS.ProcessEnv): void {
  if (argv.includes('--no-color')) {
    env.NO_COLOR = '1';
    delete env.FORCE_COLOR;
  } else if (argv.includes('--color')) {
    env.FORCE_COLOR = '1';
    delete env.NO_COLOR;
  }
}

const longName = (option: MainRootOption) => option.flags.split(' ')[0] ?? option.flags;
const takesValue = (option: MainRootOption) => option.flags.includes(' <');

export const MAIN_ROOT_FLAGS: ReadonlySet<string> = new Set(
  MAIN_ROOT_OPTIONS.filter((option) => !takesValue(option)).map(longName),
);
export const MAIN_ROOT_VALUE_OPTIONS: readonly string[] =
  MAIN_ROOT_OPTIONS.filter(takesValue).map(longName);

export function optionLength(
  argv: readonly string[],
  index: number,
  flags: ReadonlySet<string>,
  values: readonly string[],
): number {
  const token = argv[index];
  if (token === undefined) return 0;
  if (flags.has(token)) return 1;
  if (values.includes(token)) return index + 1 < argv.length ? 2 : 0;
  return values.some((name) => token.startsWith(`${name}=`)) ? 1 : 0;
}

export function mainRootOptionLength(argv: readonly string[], index: number): number {
  return optionLength(argv, index, MAIN_ROOT_FLAGS, MAIN_ROOT_VALUE_OPTIONS);
}
