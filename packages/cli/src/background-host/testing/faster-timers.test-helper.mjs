import { syncBuiltinESMExports } from 'node:module';
import promised from 'node:timers/promises';

const wanted = new URL(import.meta.url).searchParams;
const speed = Number(wanted.get('speed'));
const from = Number(wanted.get('from'));
const to = Number(wanted.get('to'));
const most = Number(wanted.get('most') ?? Number.POSITIVE_INFINITY);
let ahead = 0;
const chosen = (delay) => delay >= from && delay <= to && ahead + delay <= most;

const schedule = globalThis.setTimeout;
globalThis.setTimeout = new Proxy(schedule, {
  apply(_, self, [callback, delay, ...args]) {
    if (!chosen(delay)) return Reflect.apply(schedule, self, [callback, delay, ...args]);
    const due = (...given) => {
      ahead += Math.round(delay - delay / speed);
      callback(...given);
    };
    return Reflect.apply(schedule, self, [due, delay / speed, ...args]);
  },
});

const sleep = promised.setTimeout;
promised.setTimeout = async (delay, ...rest) => {
  if (!chosen(delay)) return sleep(delay, ...rest);
  const slept = await sleep(delay / speed, ...rest);
  ahead += Math.round(delay - delay / speed);
  return slept;
};
syncBuiltinESMExports();

if (wanted.has('clocks'))
  for (const clock of [Date, performance]) {
    const now = clock.now.bind(clock);
    clock.now = () => now() + ahead;
  }
