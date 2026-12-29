export interface Stage {
  command: string;
  args: string[];
}

const FIND_PATTERN_FLAGS: ReadonlySet<string> = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-regex',
  '-iregex',
  '-lname',
  '-ilname',
]);

const GREP_PATTERN_FILE_FLAGS = new Set(['-f', '--file']);

const PATH_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['find', new Set(['-newer', '-anewer', '-cnewer'])],
  ['grep', GREP_PATTERN_FILE_FLAGS],
  ['sort', new Set(['-o', '-T', '--output', '--temporary-directory'])],
]);

export function grepValueFlags(): ReadonlySet<string> {
  return VALUE_FLAGS.get('grep') ?? new Set();
}

const GREP_SHORT_VALUE_FLAGS = 'mABCefdD';
const GREP_SHORT_VALUE_FLAG_RE = new RegExp(`[${GREP_SHORT_VALUE_FLAGS}]`);

const VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'grep',
    new Set([
      ...Array.from(GREP_SHORT_VALUE_FLAGS, (letter) => `-${letter}`),
      '--binary-files',
      '--regexp',
      '--file',
      '--max-count',
      '--after-context',
      '--before-context',
      '--context',
      '--include',
      '--exclude',
      '--exclude-dir',
    ]),
  ],
  ['uniq', new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars'])],
  ['sort', new Set(['-k', '-t', '-o', '-S', '-T', '--key', '--field-separator', '--output'])],
  ['cut', new Set(['-d', '-f', '-b', '-c', '--delimiter', '--fields', '--bytes', '--characters'])],
  ['head', new Set(['-n', '-c', '--lines', '--bytes'])],
  ['tail', new Set(['-n', '-c', '--lines', '--bytes'])],
  ['wc', new Set()],
  [
    'find',
    new Set([
      ...FIND_PATTERN_FLAGS,
      '-newer',
      '-anewer',
      '-cnewer',
      '-type',
      '-maxdepth',
      '-mindepth',
      '-size',
      '-mtime',
      '-mmin',
      '-atime',
      '-amin',
      '-ctime',
      '-cmin',
      '-perm',
      '-links',
      '-inum',
      '-user',
      '-group',
    ]),
  ],
]);

const LONGEST_VALUE_FLAG = Math.max(
  ...[...VALUE_FLAGS.values()].flatMap((flags) => [...flags].map((flag) => flag.length)),
);

type ArgRole = 'command' | 'flag' | 'flag-value' | 'attached-value' | 'pattern' | 'path';

export interface ClassifiedArg {
  index: number;
  value: string;
  role: ArgRole;
  flag?: string;
}

function attachedValueOf(command: string, arg: string): { flag: string; value: string } | null {
  if (!arg.startsWith('-')) return null;
  const takesValue = VALUE_FLAGS.get(command) ?? new Set<string>();
  const eq = arg.indexOf('=');
  if (eq > 0 && (command !== 'grep' || arg.startsWith('--')))
    return { flag: arg.slice(0, eq), value: arg.slice(eq + 1) };
  if (arg.startsWith('--')) return null;
  for (let cut = Math.min(arg.length - 1, LONGEST_VALUE_FLAG); cut >= 2; cut--) {
    const flag = arg.slice(0, cut);
    if (takesValue.has(flag)) return { flag, value: arg.slice(cut) };
  }
  return null;
}

function suppliesPattern(command: string, flag: string): boolean {
  if (command === 'grep') return GREP_PATTERN_SUPPLIED_BY_FLAGS.has(flag);
  return false;
}

export function classifyArgs(stage: Stage): ClassifiedArg[] {
  const takesValue = VALUE_FLAGS.get(stage.command) ?? new Set<string>();
  const patternFlags =
    stage.command === 'find'
      ? FIND_PATTERN_FLAGS
      : stage.command === 'grep'
        ? GREP_PATTERN_FLAGS
        : new Set<string>();
  const out: ClassifiedArg[] = [{ index: 0, value: stage.args[0], role: 'command' }];
  let sawExplicitPattern = false;

  for (let i = 1; i < stage.args.length; i++) {
    let value = stage.args[i];
    if (stage.command === 'grep' && value.startsWith('-') && !value.startsWith('--')) {
      const at = value.search(GREP_SHORT_VALUE_FLAG_RE);
      if (at > 1) {
        out.push({ index: i, value: value.slice(0, at), role: 'flag' });
        value = `-${value.slice(at)}`;
      }
    }
    if (value === '--') {
      out.push({ index: i, value, role: 'flag' });
      for (let j = i + 1; j < stage.args.length; j++) {
        out.push({ index: j, value: stage.args[j], role: 'path' });
      }
      break;
    }
    if (takesValue.has(value)) {
      out.push({ index: i, value, role: 'flag' });
      if (i + 1 < stage.args.length) {
        const isPattern = patternFlags.has(value);
        if (suppliesPattern(stage.command, value)) sawExplicitPattern = true;
        const namesPath = PATH_VALUE_FLAGS.get(stage.command)?.has(value) === true;
        out.push({
          index: i + 1,
          value: stage.args[i + 1],
          role: isPattern ? 'pattern' : namesPath ? 'path' : 'flag-value',
          flag: value,
        });
        i += 1;
      }
      continue;
    }
    const attached = attachedValueOf(stage.command, value);
    if (attached !== null) {
      if (suppliesPattern(stage.command, attached.flag)) sawExplicitPattern = true;
      const patternFile = stage.command === 'grep' && GREP_PATTERN_FILE_FLAGS.has(attached.flag);
      out.push({
        index: i,
        value: attached.value,
        role: patternFile ? 'path' : 'attached-value',
        flag: attached.flag,
      });
      continue;
    }
    if (value.startsWith('-') && value !== '-') {
      out.push({ index: i, value, role: 'flag' });
      continue;
    }
    out.push({ index: i, value, role: 'path' });
  }

  if (stage.command === 'grep' && !sawExplicitPattern) {
    const first = out.find((a) => a.role === 'path');
    if (first !== undefined) first.role = 'pattern';
  }
  return out;
}

const GREP_PATTERN_FLAGS: ReadonlySet<string> = new Set(['-e', '--regexp']);
const GREP_PATTERN_SUPPLIED_BY_FLAGS: ReadonlySet<string> = new Set([
  ...GREP_PATTERN_FLAGS,
  ...GREP_PATTERN_FILE_FLAGS,
]);

export function pathArgs(stage: Stage): string[] {
  return classifyArgs(stage)
    .filter((a) => a.role === 'path')
    .map((a) => a.value);
}
