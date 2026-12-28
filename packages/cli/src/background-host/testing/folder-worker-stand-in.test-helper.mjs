import { appendFileSync, existsSync, rmSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const saveDir = process.env.OK_TEST_FOLDER_EDIT_SAVE_DIR;
if (saveDir === undefined) throw new Error('OK_TEST_FOLDER_EDIT_SAVE_DIR is not set');
const saved = join(saveDir, 'saved');
const crashed = join(saveDir, 'crashed');
const exitAtStart = join(saveDir, 'exit-at-start');
const stopping = new Set();

process.on('disconnect', () => process.exit(0));
process.on('message', (message) => {
  const { channel } = message;
  const send = (type) => process.send({ type, channel });
  if (message?.type === 'init') {
    if (existsSync(exitAtStart)) {
      rmSync(exitAtStart);
      process.exit(1);
    }
    writeFileSync(join(saveDir, `ready-${process.pid}`), '');
    send('ready');
    return;
  }
  if (message?.type === 'command' && message.command.kind === 'synced-location') {
    const { id, command } = message;
    if (stopping.has(channel)) {
      process.send({ type: 'command-result', channel, id, ok: false, error: 'not-ready' });
      return;
    }
    const result = { kind: 'located', relPath: command.item.docName, entry: 'file' };
    process.send({ type: 'command-result', channel, id, ok: true, result });
    return;
  }
  if (message?.type !== 'shutdown') return;
  appendFileSync(join(saveDir, 'stops-asked'), '.');
  if (stopping.has(channel)) return;
  stopping.add(channel);
  const unsaved = existsSync(join(saveDir, 'unsaved'));
  const stop = () => {
    if (unsaved) send('shutdown-settled');
    writeFileSync(join(saveDir, 'stopped'), '');
    send('stopped');
    process.send({ channel, type: 'folder-exit', code: 0 });
  };
  const watcher = watch(saveDir, () => {
    if (existsSync(crashed)) process.exit(1);
    if (!existsSync(saved)) return;
    watcher.close();
    stop();
  });
  if (unsaved) send('shutdown-pending');
  if (existsSync(saved)) {
    watcher.close();
    stop();
  }
});
