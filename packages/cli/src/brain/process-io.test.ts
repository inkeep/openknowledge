import { expect, onTestFinished, test } from 'vitest';
import { processIo } from './process-io.ts';

function setTty(stream: NodeJS.WriteStream, isTty: boolean): void {
  const original = Object.getOwnPropertyDescriptor(stream, 'isTTY');
  Object.defineProperty(stream, 'isTTY', { value: isTty, configurable: true });
  onTestFinished(() => {
    if (original === undefined) Reflect.deleteProperty(stream, 'isTTY');
    else Object.defineProperty(stream, 'isTTY', original);
  });
}

function removeAddedErrorListeners(stream: NodeJS.WriteStream): void {
  const original = stream.rawListeners('error');
  onTestFinished(() => {
    for (const listener of stream.rawListeners('error'))
      if (!original.includes(listener)) stream.off('error', listener as () => void);
  });
}

test.each([
  { outIsTty: true, errIsTty: false },
  { outIsTty: false, errIsTty: true },
])(
  'each output stream reports its own terminal (stdout $outIsTty, stderr $errIsTty)',
  ({ outIsTty, errIsTty }) => {
    setTty(process.stdout, outIsTty);
    setTty(process.stderr, errIsTty);
    removeAddedErrorListeners(process.stdout);
    expect(processIo()).toMatchObject({ outIsTty, errIsTty });
  },
);
