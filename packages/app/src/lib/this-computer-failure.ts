const failures = new WeakSet<Error>();

export function markThisComputerFailure(error: unknown): unknown {
  if (error instanceof Error) failures.add(error);
  return error;
}

export function isThisComputerFailure(error: unknown): boolean {
  return error instanceof Error && failures.has(error);
}
