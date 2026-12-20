import { fileURLToPath } from 'node:url';

const [home, launchRequestId] = process.argv.slice(2);
const release = Promise.withResolvers();
const stop = Promise.withResolvers();
const close = () => {
  release.resolve(false);
  stop.resolve();
};
process.on('message', (message) => {
  if (message === 'start') release.resolve(true);
  if (message === 'stop') close();
});
process.once('disconnect', close);
process.send('held');

if (await release.promise) {
  const { runBackgroundHost } = await import('../host/run-host.ts');
  const host = await runBackgroundHost({
    kind: 'app',
    trigger: 'app',
    channel: 'cloud',
    port: 0,
    home,
    bundlePath: null,
    exitProcess: true,
    cliEntry: fileURLToPath(new URL('../../../dist/cli.mjs', import.meta.url)),
    launchRequestId,
  });
  if (process.connected) process.send(typeof host === 'string' ? host : 'serving');
  if (typeof host !== 'string') {
    await stop.promise;
    await host.stop('stop');
  }
}
if (process.connected) process.disconnect();
