import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { PinoLogger } from '../logger.ts';
import { acpNpxIsolatedCwd, askNpm, type ResolvedLaunch } from './launch.ts';

export type NpmReleaseWait = { readonly days: number | null };

export type NpmWaitReading = {
  readonly wait: NpmReleaseWait | null;
  readonly settingsUnchanged: () => boolean;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const PRINTED_DATE_PRECISION_MS = 1000;

type NpmSetting = 'min-release-age' | 'before' | 'userconfig' | 'globalconfig';

function printedSetting(printed: string, name: NpmSetting): string {
  return new RegExp(`^${name}=(.*)$`, 'm').exec(printed)?.[1] ?? '';
}

/* UPSTREAM(npm@11.14.1): npm 11.10 to 11.14 replace min-release-age with a before date counted back
   from now, and only 11.14 still prints the days beside it. */
export function parseNpmReleaseWait(
  printed: string,
  asked: { readonly from: number; readonly to: number },
): NpmReleaseWait | null {
  const age = printedSetting(printed, 'min-release-age');
  const ageInDays = /^\d+(?:\.\d+)?$/.test(age) ? Number(age) : null;
  const before = Date.parse(printedSetting(printed, 'before'));
  if (Number.isNaN(before)) return ageInDays ? { days: ageInDays } : null;
  const days = ageInDays ?? Math.round((asked.from - before) / DAY_MS);
  const countedBackFrom = before + days * DAY_MS;
  const countedBackWhenAsked =
    countedBackFrom > asked.from - PRINTED_DATE_PRECISION_MS && countedBackFrom <= asked.to;
  if (!countedBackWhenAsked) return { days: null };
  return days > 0 ? { days } : null;
}

function fileState(path: string): string | null {
  try {
    const { mtimeMs, size } = statSync(path);
    return `${mtimeMs}:${size}`;
  } catch {
    return null;
  }
}

async function npmAnswer(
  launch: ResolvedLaunch,
  question: readonly string[],
  spec: string,
  log: PinoLogger,
): Promise<string | null> {
  const answer = await askNpm(launch, question);
  if (answer.answered) return answer.stdout;
  log.info(
    { package: spec, reason: answer.reason, npmOutput: answer.npmOutput },
    '[acp-launch] npm did not answer a question about an agent update',
  );
  return null;
}

export async function readNpmWait(
  launch: ResolvedLaunch,
  spec: string,
  log: PinoLogger,
): Promise<NpmWaitReading | null> {
  const settings: NpmSetting[] = ['min-release-age', 'before', 'userconfig', 'globalconfig'];
  const from = Date.now();
  const printed = await npmAnswer(launch, ['config', 'get', ...settings], spec, log);
  if (printed === null) return null;
  const files = [
    join(acpNpxIsolatedCwd(), '.npmrc'),
    printedSetting(printed, 'userconfig'),
    printedSetting(printed, 'globalconfig'),
  ];
  const filesState = () => files.map(fileState).join();
  const stateWhenRead = filesState();
  return {
    wait: parseNpmReleaseWait(printed, { from, to: Date.now() }),
    settingsUnchanged: () => filesState() === stateWhenRead,
  };
}

export async function npmLists(
  launch: ResolvedLaunch,
  spec: string,
  version: string,
  log: PinoLogger,
): Promise<boolean> {
  const listed = await npmAnswer(launch, ['view', spec, 'version'], spec, log);
  return listed?.includes(version) === true;
}
