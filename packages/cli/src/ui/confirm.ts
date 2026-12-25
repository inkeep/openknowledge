import { createInterface } from 'node:readline';

export function confirmDestructive(
  prompt: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<boolean | undefined> {
  const rl = createInterface({ input, output, prompt });
  return new Promise((resolve) => {
    const closedUnanswered = () => {
      output.write('\n');
      resolve(undefined);
    };
    rl.once('close', closedUnanswered);
    rl.once('line', (typed) => {
      rl.off('close', closedUnanswered);
      rl.close();
      resolve(['y', 'yes'].includes(typed.trim().toLowerCase()));
    });
    rl.prompt();
  });
}
