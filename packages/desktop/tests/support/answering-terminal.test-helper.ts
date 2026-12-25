import type { SpawnPty } from '../../src/utility/pty-host.ts';

const CONPTY_ASKS_WHICH_TERMINAL = '\u001b[c';
const XTERM_ANSWER = '\u001b[?1;2c';

export function spawnInAnsweringTerminal(spawn: SpawnPty): SpawnPty {
  if (process.platform !== 'win32') return spawn;
  return (file, args, options) => {
    const pty = spawn(file, args, options);
    let received = '';
    let answered = false;
    pty.onData((data) => {
      if (answered) return;
      received += data;
      if (!received.includes(CONPTY_ASKS_WHICH_TERMINAL)) return;
      answered = true;
      pty.write(XTERM_ANSWER);
    });
    return pty;
  };
}
