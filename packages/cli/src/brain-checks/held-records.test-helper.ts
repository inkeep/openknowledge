import assert from 'node:assert/strict';
import { once } from 'node:events';
import { answerBrainQuestion, runBrainCheckHelper } from './answer.ts';

export const recordsHelper = import.meta.filename;

if (import.meta.main) {
  runBrainCheckHelper(async (question) => {
    const answer = await answerBrainQuestion(question);
    if (question.kind === 'records') {
      assert(process.send);
      const release = once(process, 'message');
      process.send({ held: answer });
      await release;
    }
    return answer;
  });
}
