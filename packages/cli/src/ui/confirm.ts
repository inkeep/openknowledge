import { createInterface } from 'node:readline';

export function confirmDestructive(
  prompt: string,
  input: NodeJS.ReadableStream = process.stdin,
): Promise<boolean | undefined> {
  const rl = createInterface({ input, output: process.stderr });
  return new Promise((resolve) => {
    const closedUnanswered = () => {
      process.stderr.write('\n');
      resolve(undefined);
    };
    rl.once('close', closedUnanswered);
    rl.question(prompt, (typed) => {
      rl.off('close', closedUnanswered);
      rl.close();
      resolve(['y', 'yes'].includes(typed.trim().toLowerCase()));
    });
  });
}
