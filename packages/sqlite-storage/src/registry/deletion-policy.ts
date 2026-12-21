import { AsyncLocalStorage } from 'node:async_hooks';

type CheckDeletion = (documentId: string) => void;
type PrepareDeletion = () => Promise<CheckDeletion>;

const policies = new AsyncLocalStorage<PrepareDeletion>();
const checks = new AsyncLocalStorage<CheckDeletion>();

export function withDocumentDeletionPolicy<T>(prepare: PrepareDeletion, run: () => T): T {
  return policies.run(prepare, run);
}

export async function withDeletionCheck<T>(run: () => Promise<T>): Promise<T> {
  const prepare = policies.getStore();
  return prepare ? checks.run(await prepare(), run) : run();
}

export function assertDeletionAllowed(id: string) {
  const check = checks.getStore();
  if (check) check(id);
  else if (policies.getStore()) throw new Error('Missing document deletion check');
}
