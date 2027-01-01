import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { BrainQuestion } from './questions.ts';

export const STAND_IN_ENV = {
  start: 'BRAIN_CHECK_STAND_IN_START',
  name: 'BRAIN_CHECK_STAND_IN_NAME',
  kind: 'BRAIN_CHECK_STAND_IN_KIND',
  hold: 'BRAIN_CHECK_STAND_IN_HOLD',
  die: 'BRAIN_CHECK_STAND_IN_DIE',
  diedOnce: 'BRAIN_CHECK_STAND_IN_DIED_ONCE',
  listings: 'BRAIN_CHECK_STAND_IN_LISTINGS',
} as const;

const env = process.env;

function asksAbout(question: BrainQuestion): boolean {
  if (question.kind !== (env[STAND_IN_ENV.kind] ?? 'entry')) return false;
  const about =
    'name' in question
      ? [question.name]
      : 'brainId' in question
        ? [question.brainId]
        : question.kind === 'folder-answer' || question.kind === 'git-operation'
          ? [question.folder]
          : 'path' in question
            ? [question.path]
            : 'checked' in question
              ? question.checked.map(({ binding }) => binding.projectId)
              : [''];
  return about.some((named) => named === env[STAND_IN_ENV.name]);
}

function meetStandInFaults(question: BrainQuestion): void {
  const listings = env[STAND_IN_ENV.listings];
  if (listings !== undefined && question.kind === 'records') appendFileSync(listings, 'records\n');
  const hold = env[STAND_IN_ENV.hold];
  if (hold !== undefined && asksAbout(question)) readFileSync(hold);
  if (env[STAND_IN_ENV.die] === 'entry' && asksAbout(question)) process.exit(3);
  const once = env[STAND_IN_ENV.diedOnce];
  if (env[STAND_IN_ENV.die] === 'records-once' && question.kind === 'records' && once !== undefined)
    if (!existsSync(once)) {
      writeFileSync(once, '');
      process.exit(3);
    }
}

if (import.meta.main) {
  const start = env[STAND_IN_ENV.start];
  if (start !== undefined) readFileSync(start);
  process.emit = new Proxy(process.emit, {
    apply(emit, self, args: [string, { readonly question: BrainQuestion }]) {
      const [event, message] = args;
      if (event === 'message') meetStandInFaults(message.question);
      return Reflect.apply(emit, self, args);
    },
  });
  await import(new URL('../../dist/cli.mjs', import.meta.url).href);
}
