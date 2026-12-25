import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, expect, test } from 'vitest';

export interface CloudStateProducer {
  readonly name: string;
  readonly source: string;
  readonly initialize: string;
  readonly directories: readonly string[];
}

const sharedFolderProducers = new Set([
  'project state folder record',
  'Cloud external project initialization',
  'principal cache',
  'process diagnostics',
  'bundle diagnostics',
  'skill placement ledger',
  'installed skills marker',
  'retained skill move ledger',
  'plugin skill baselines',
  'project skills lock',
  'project skill staging wrapper',
  'removed-document journal',
]);

const tokenModule = new URL('../../../core/src/background-host/gateway/token.ts', import.meta.url)
  .href;

function resultReceipt(stdout: string) {
  if (!stdout) return 'none';
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return 'unknown';
  }
  return value !== null &&
    typeof value === 'object' &&
    [
      'umask',
      'createdRootMode',
      'stateFoldersOpenToOthers',
      'createdModes',
      'runMode',
      'endpointError',
    ].every((key) => Object.hasOwn(value, key))
    ? 'received'
    : 'unknown';
}

export function defineCloudStateDirectoryTests(producers: readonly CloudStateProducer[]): void {
  let compileCache = '';
  beforeAll(() => {
    compileCache = mkdtempSync(join(tmpdir(), 'ok-cloud-state-compile-cache-'));
  });
  afterAll(() => {
    rmSync(compileCache, { recursive: true, force: true });
  });
  test.skipIf(process.platform === 'win32').for(producers)(
    '$name permits Cloud startup under umask 0002',
    async ({ name, source, initialize, directories }, { signal, onTestFinished, onTestFailed }) => {
      let stdout = '';
      let phase = 'unknown';
      let exit = 'unobserved';
      let failure = 'unknown';
      let stdoutClosed = false;
      let stderrClosed = false;
      const snapshot = () =>
        `phase=${phase} error=${failure} result=${resultReceipt(stdout)} exit=${exit} stdoutClosed=${stdoutClosed} stderrClosed=${stderrClosed}`;
      let atAbort: string | undefined;
      signal.addEventListener(
        'abort',
        () => {
          atAbort = snapshot();
        },
        { once: true },
      );
      onTestFailed(({ task }) => {
        const error = task.result?.errors?.at(-1);
        if (error?.stack === undefined) return;
        const diagnostic = `Cloud directory child: ${atAbort ?? snapshot()}`;
        error.stack = `${error.stack}\n${diagnostic}`;
        error.cause ??= { message: diagnostic };
      });
      const shared = sharedFolderProducers.has(name);
      const checkedDirectories = shared
        ? [name === 'installed skills marker' ? 'local' : 'folders']
        : directories;
      const home = mkdtempSync(join(tmpdir(), 'ok-cloud-state-mode-'));
      const lifetime = new AbortController();
      let joined: Promise<unknown> = Promise.resolve();
      onTestFinished(async () => {
        lifetime.abort();
        await joined;
        rmSync(home, { recursive: true, force: true });
      });
      const program = `
      const phase = (name) => process.stderr.write('\\n[cloud-state] ' + name + '\\n');
      const filesystemCalls = new Set(['access', 'chmod', 'copyfile', 'fsync', 'lstat', 'mkdir', 'mkdtemp', 'open', 'opendir', 'readlink', 'realpath', 'rename', 'rm', 'rmdir', 'scandir', 'stat', 'symlink', 'unlink', 'utime']);
      process.on('uncaughtExceptionMonitor', (error) => {
        const failure =
          error?.code === 'ERR_ASSERTION'
            ? 'assertion'
            : error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND'
              ? 'module'
              : typeof error?.errno === 'number' && filesystemCalls.has(error.syscall)
                ? 'filesystem'
                : null;
        if (failure !== null) phase('error ' + failure);
      });
      process.stdin.on('end', () => process.exit(1));
      process.stdin.resume();
      process.umask(0o002);
      const { lstatSync, readdirSync } = await import('node:fs');
      const { flushCompileCache } = await import('node:module');
      const { join } = await import('node:path');
      const home = process.env.HOME;
      const root = join(home, ${JSON.stringify(shared ? '.openknowledge' : '.openknowledge-cloud')});
      phase('import');
      const producer = await import(${JSON.stringify(source)});
      phase('initialize');
      ${initialize};
      phase('modes');
      const createdRoot = lstatSync(root, { throwIfNoEntry: false });
      const createdRootMode = createdRoot === undefined ? null : createdRoot.mode & 0o777;
      const stateFoldersOpenToOthers = readdirSync(home).filter(
        (name) =>
          name.startsWith('.openknowledge') && (lstatSync(join(home, name)).mode & 0o077) !== 0,
      );
      const createdModes = ${JSON.stringify(checkedDirectories)}.map(
        (directory) => lstatSync(join(root, directory)).mode & 0o777,
      );
      phase('endpoint');
      const { ensurePrivateRunDir } = await import(${JSON.stringify(tokenModule)});
      let runMode = null;
      let endpointError = null;
      try {
        ensurePrivateRunDir({ home, runDir: join(root, 'run') });
        runMode = lstatSync(join(root, 'run')).mode & 0o777;
      } catch (error) {
        endpointError = { name: error.name, code: error.code, message: error.message };
      }
      flushCompileCache();
      phase('write');
      process.stdout.write(
        JSON.stringify({ umask: process.umask(), createdRootMode, stateFoldersOpenToOthers, createdModes, runMode, endpointError }) + '\\n',
      );
    `;
      const child = spawn(
        process.execPath,
        ['--conditions=development', '--input-type=module', '-e', program],
        {
          cwd: home,
          env: {
            HOME: home,
            USERPROFILE: home,
            NODE_ENV: 'production',
            OPENKNOWLEDGE_CHANNEL: 'cloud',
            OPENKNOWLEDGE_LOG_LEVEL: 'error',
            NODE_COMPILE_CACHE: compileCache,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          signal: AbortSignal.any([signal, lifetime.signal]),
          killSignal: 'SIGKILL',
        },
      );
      let spawnError: Error | null = null;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.endsWith('\n')) child.kill('SIGKILL');
      });
      createInterface({ input: child.stderr }).on('line', (line) => {
        const marker = /^\[cloud-state\] (import|initialize|modes|endpoint|write)$/.exec(line);
        if (marker) phase = marker[1];
        const error = /^\[cloud-state\] error (assertion|filesystem|module)$/.exec(line);
        if (error) failure = error[1];
      });
      child.once('exit', (code, terminationSignal) => {
        exit = String(terminationSignal ?? code);
      });
      child.stdout.once('close', () => {
        stdoutClosed = true;
      });
      child.stderr.once('close', () => {
        stderrClosed = true;
      });
      child.on('error', (error) => {
        spawnError = error;
      });
      joined = new Promise((resolve) => {
        child.once('close', (code, terminationSignal) => {
          resolve({ code, terminationSignal, spawnError });
        });
      });
      expect(await joined).toEqual({
        code: null,
        terminationSignal: 'SIGKILL',
        spawnError: null,
      });
      const observation: unknown = JSON.parse(stdout);
      expect(observation).toEqual({
        umask: 0o002,
        createdRootMode: 0o700,
        stateFoldersOpenToOthers: [],
        createdModes: checkedDirectories.map(() => 0o700),
        runMode: 0o700,
        endpointError: null,
      });
    },
  );
}
