import type { CloudConvertProblem } from '@inkeep/openknowledge-core/desktop-bridge';
import type {
  ConvertHostError,
  ConvertHostRequest,
} from '../../../shared/convert-host-protocol.ts';

export class ConvertProblemError extends Error {
  override readonly name = 'ConvertProblemError';
  readonly problem: CloudConvertProblem;
  constructor(problem: CloudConvertProblem, message: string, options?: ErrorOptions) {
    super(message, options);
    this.problem = problem;
  }
}

export class ConvertStoppedError extends Error {
  override readonly name = 'ConvertStoppedError';
}

export class ConvertHostRequestError extends Error {
  readonly code: string | null;
  readonly gitFolder: string | undefined;
  readonly step: ConvertHostRequest['kind'];
  constructor(error: ConvertHostError, step: ConvertHostRequest['kind']) {
    super(error.message);
    this.name = error.name;
    this.code = error.code;
    this.gitFolder = error.gitFolder;
    this.step = step;
  }
}

export function isConvertSignal(err: unknown): boolean {
  return err instanceof ConvertProblemError || err instanceof ConvertStoppedError;
}
