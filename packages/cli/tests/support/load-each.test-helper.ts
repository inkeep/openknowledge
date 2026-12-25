import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const loads = async (path: string): Promise<string[]> => {
  try {
    await import(pathToFileURL(path).href);
    return [];
  } catch (error) {
    return [`${path}\n${error instanceof Error ? error.stack : error}`];
  }
};

if (isMainThread) {
  const [folder, ...names] = process.argv.slice(2);
  const paths = names.map((name) => join(folder, name));
  const worker = new Worker(import.meta.filename, { workerData: paths, stdout: true });
  worker.once('message', (refusals) => {
    process.stdout.write(JSON.stringify(refusals));
    void worker.terminate();
  });
} else {
  const refusals = await Promise.all(workerData.map(loads));
  parentPort?.postMessage(refusals.flat());
}
