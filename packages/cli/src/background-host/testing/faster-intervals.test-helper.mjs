import { appendFileSync } from 'node:fs';

const wanted = new URL(import.meta.url).searchParams;
const every = Number(wanted.get('every'));
const speed = Number(wanted.get('speed'));
const answeredAt = wanted.get('answeredAt');
const tally = wanted.get('tally');

const schedule = globalThis.setInterval;
globalThis.setInterval = (callback, delay, ...args) =>
  schedule(callback, delay === every ? delay / speed : delay, ...args);

const send = globalThis.fetch;
globalThis.fetch = async (target, init) => {
  const response = await send(target, init);
  if (response.ok && URL.parse(String(target))?.pathname === answeredAt) appendFileSync(tally, '.');
  return response;
};
