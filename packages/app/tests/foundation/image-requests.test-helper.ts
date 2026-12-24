import { onTestFinished } from 'vitest';
import { commands } from 'vitest/browser';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>';
const REQUESTED_LAST = '/requested-last.svg';

function pathnameOf(address: string): string {
  return new URL(address, document.baseURI).pathname;
}

export async function imageRequestsDuring(
  { written, shown }: { written: string; shown: string },
  draw: () => unknown,
): Promise<string[]> {
  const [writtenBytes, ...otherBytes] = [written, shown, REQUESTED_LAST].map((address) => ({
    pathname: pathnameOf(address),
    contentType: 'image/svg+xml',
    body: SVG,
  }));
  if (writtenBytes === undefined) throw new Error('expected an image to serve');
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes(writtenBytes, ...otherBytes);

  await draw();

  const last = new Image();
  last.src = REQUESTED_LAST;
  await last.decode();
  const requested = await commands.servedPathsRequested();
  return [pathnameOf(written), pathnameOf(shown)].filter((address) => requested.includes(address));
}
