import { expect, test } from 'vitest';
import { settleMathFences } from './math-fences';

const PID_LINE = '$$ is the shell PID.';
const PID_TEXT = '\\$\\$ is the shell PID.';

test.for([
  {
    what: 'both fences glued to the first and last line of an equation move to their own lines',
    text: '$$\\begin{aligned}\na &= 1\n\\end{aligned}$$\n\n**after**',
    settled: '$$\n\\begin{aligned}\na &= 1\n\\end{aligned}\n$$\n\n**after**',
  },
  {
    what: 'an indented equation keeps its indent on the fence it gains',
    text: '  $$\n  x^2 $$',
    settled: '  $$\n  x^2 \n  $$',
  },
  {
    what: 'an equation with a blank line inside stays one equation',
    text: '$$\n\\begin{aligned}\na &= 1\n\nb &= 2\n\\end{aligned}\n$$\n\nafter',
    settled: '$$\n\\begin{aligned}\na &= 1\n\nb &= 2\n\\end{aligned}\n$$\n\nafter',
  },
  {
    what: 'a line that opens with $$ and closes past a blank line is text, and so is the late $$',
    text: `${PID_LINE}\n\n**after**\n$$`,
    settled: `${PID_TEXT}\n\n**after**\n\\$\\$`,
  },
  { what: 'an opening fence nothing closes is text', text: '$$\n\nx', settled: '\\$\\$\n\nx' },
  {
    what: 'Windows line ends read like any other',
    text: `${PID_LINE}\r\n\r\n**after**`,
    settled: `${PID_TEXT}\n\n**after**`,
  },
  {
    what: 'a $$ inside a code block closes nothing and is left as written',
    text: `${PID_LINE}\n\`\`\`sh\necho $$\n$$\n\`\`\``,
    settled: `${PID_TEXT}\n\`\`\`sh\necho $$\n$$\n\`\`\``,
  },
  {
    what: 'a fence with a language inside a code block does not close that block',
    text: `\`\`\`\n\`\`\`ts\n$$\n\`\`\`\n${PID_LINE}`,
    settled: `\`\`\`\n\`\`\`ts\n$$\n\`\`\`\n${PID_TEXT}`,
  },
  {
    what: 'a $$ in a code block that shows an indented block is left as written, and one after it is text',
    text: '```md\n1. Step\n\n    ```sh\n    run\n    ```\n\n$$\n```\n\n$$',
    settled: '```md\n1. Step\n\n    ```sh\n    run\n    ```\n\n$$\n```\n\n\\$\\$',
  },
  {
    what: 'inline math and a $$ in the middle of a line are left as written',
    text: '$$x$$ is inline\n\nIn bash, $$ is the PID.',
    settled: '$$x$$ is inline\n\nIn bash, $$ is the PID.',
  },
])('$what', ({ text, settled }) => {
  expect(settleMathFences(text)).toBe(settled);
});
