import { TERMINAL_RENDER_CHAR_CAP } from '@inkeep/openknowledge-core/acp/thread-protocol';

export { TERMINAL_RENDER_CHAR_CAP };

// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC/BEL bytes are exactly what this strips
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

export function terminalTail(text: string): string {
  return text.slice(-TERMINAL_RENDER_CHAR_CAP).replace(/^[\uDC00-\uDFFF]/, '');
}

export function renderTerminalText(text: string): string {
  const stripped = stripAnsi(text);
  return stripped
    .split('\n')
    .map((line) => {
      let end = line.length;
      while (line[end - 1] === '\r') end--;
      return line.slice(line.lastIndexOf('\r', end - 1) + 1, end);
    })
    .join('\n');
}
