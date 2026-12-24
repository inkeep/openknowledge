import { answerBrainQuestion, runBrainCheckHelper } from './answer.ts';
import { meetStandInFaults } from './stand-in-faults.test-helper.ts';

export { STAND_IN_ENV } from './stand-in-faults.test-helper.ts';

runBrainCheckHelper((question) => {
  meetStandInFaults(question);
  return answerBrainQuestion(question);
});
