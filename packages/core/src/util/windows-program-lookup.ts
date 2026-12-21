export const PROGRAM_LOOKUP_SWITCH = 'NoDefaultCurrentDirectoryInExePath';
export const SET_BY_OPEN_KNOWLEDGE = 'openknowledge';
const SET_BY_ANY_OPEN_KNOWLEDGE: ReadonlySet<string | undefined> = new Set([
  SET_BY_OPEN_KNOWLEDGE,
  'open-knowledge',
]);

type Environment = Record<string, string | undefined>;

export function isProgramLookupSwitch(name: string): boolean {
  return name.toLowerCase() === PROGRAM_LOOKUP_SWITCH.toLowerCase();
}

function switchNames(env: Environment): string[] {
  return Object.keys(env).filter((name) => isProgramLookupSwitch(name) && env[name] !== undefined);
}

export function excludeWorkingDirectoryFromProgramLookup(
  env: Environment = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32' || switchNames(env).length > 0) return;
  env[PROGRAM_LOOKUP_SWITCH] = SET_BY_OPEN_KNOWLEDGE;
}

export function withReceivedProgramLookup<Value extends string | undefined>(
  env: Readonly<Record<string, Value>>,
): Record<string, Value> {
  const received = { ...env };
  for (const name of switchNames(received)) {
    if (SET_BY_ANY_OPEN_KNOWLEDGE.has(received[name])) delete received[name];
  }
  return received;
}

const DEFAULT_WINDOWS_ROOT = 'C:\\Windows';
const WINDOWS_POWERSHELL_UNDER_ROOT = ['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'];
const WINDOWS_POWERSHELL_SUFFIX = `\\${WINDOWS_POWERSHELL_UNDER_ROOT.join('\\')}`;
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/u;
const UNUSABLE_SEGMENT = /^\.{1,2}$|[<>:"|?*]|\p{Cc}/u;

export function getWindowsEnvValue(
  env: Readonly<Environment>,
  wantedKey: string,
): string | undefined {
  return Object.entries(env).find(
    ([key, value]) => key.toLowerCase() === wantedKey.toLowerCase() && value !== undefined,
  )?.[1];
}

function driveAbsoluteFolder(value: string | undefined): string | null {
  if (value === undefined || !DRIVE_ABSOLUTE.test(value)) return null;
  const segments = value
    .slice('C:\\'.length)
    .split(/[\\/]+/u)
    .filter((segment) => segment !== '');
  if (segments.length === 0 || segments.some((segment) => UNUSABLE_SEGMENT.test(segment))) {
    return null;
  }
  return [`${value.charAt(0).toUpperCase()}:`, ...segments].join('\\');
}

export function windowsSystemRoot(
  env: Readonly<Environment> = globalThis.process?.env ?? {},
): string {
  return (
    driveAbsoluteFolder(getWindowsEnvValue(env, 'SystemRoot')) ??
    driveAbsoluteFolder(getWindowsEnvValue(env, 'WINDIR')) ??
    DEFAULT_WINDOWS_ROOT
  );
}

function windowsPowerShellUnder(root: string): string {
  return [root, ...WINDOWS_POWERSHELL_UNDER_ROOT].join('\\');
}

export function windowsPowerShellPath(
  env: Readonly<Environment> = globalThis.process?.env ?? {},
): string {
  return windowsPowerShellUnder(windowsSystemRoot(env));
}

export function isWindowsPowerShellPath(command: string): boolean {
  if (!command.toLowerCase().endsWith(WINDOWS_POWERSHELL_SUFFIX.toLowerCase())) return false;
  const root = driveAbsoluteFolder(command.slice(0, -WINDOWS_POWERSHELL_SUFFIX.length));
  return root !== null && windowsPowerShellUnder(root).toLowerCase() === command.toLowerCase();
}
