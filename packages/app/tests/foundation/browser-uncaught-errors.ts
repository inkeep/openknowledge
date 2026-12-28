import { aroundAll, aroundEach } from 'vitest';

const events: (ErrorEvent | PromiseRejectionEvent)[] = [];

function capture(event: Event) {
  if (!event.isTrusted) return;
  if (event instanceof PromiseRejectionEvent) events.push(event);
  if (event instanceof ErrorEvent && (event.error !== null || event.lineno > 0)) events.push(event);
}

// UPSTREAM(@vitest/browser@5.1.2): window.addEventListener would disable Vitest's own uncaught error report.
EventTarget.prototype.addEventListener.call(window, 'error', capture);
EventTarget.prototype.addEventListener.call(window, 'unhandledrejection', capture);

function toError(event: ErrorEvent | PromiseRejectionEvent): Error {
  const reason: unknown = event instanceof ErrorEvent ? event.error : event.reason;
  if (reason instanceof Error) return reason;
  return new Error(
    event instanceof ErrorEvent ? event.message : `Unhandled rejection: ${String(reason)}`,
  );
}

function failOnUncaughtErrors(start: number) {
  const uncaught = events.splice(start).filter((event) => !event.defaultPrevented);
  if (uncaught.length > 0) throw new AggregateError(uncaught.map(toError));
}

aroundEach(async (runTest) => {
  const start = events.length;
  await runTest();
  failOnUncaughtErrors(start);
});

aroundAll(async (runFile) => {
  await runFile();
  failOnUncaughtErrors(0);
});
