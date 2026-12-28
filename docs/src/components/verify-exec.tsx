import { CopyPrompt } from '@/components/copy-prompt';
import { CLI_COMMAND } from '@/lib/site';

const VERIFY_PROMPT =
  "Use OpenKnowledge to list the first 5 documents in this brain. If you can't reach OpenKnowledge, say so and don't read the folder instead.";

function verifyExpectation(subject: string): string {
  return `${subject} should call the OpenKnowledge \`exec\` tool over MCP or run \`${CLI_COMMAND} exec\` through the skill. Either way, expect a list of documents. If it can't reach OpenKnowledge, check the setup steps above.`;
}

export function verifyExecMarkdown(subject: string): string {
  return `> ${VERIFY_PROMPT}\n\n${verifyExpectation(subject)}`;
}

export function VerifyExec({ subject = 'The agent' }: { subject?: string }) {
  return (
    <>
      <CopyPrompt>{VERIFY_PROMPT}</CopyPrompt>
      <p>
        {subject} should call the OpenKnowledge <code>exec</code> tool over MCP or run{' '}
        <code>{CLI_COMMAND} exec</code> through the skill. Either way, expect a list of documents.
        If it can't reach OpenKnowledge, check the setup steps above.
      </p>
    </>
  );
}
