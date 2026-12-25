import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { cloudTokenKeyPath } from './cloud-state-paths.ts';
import { recordOf } from './cloud-token-protocol.ts';
import { cloudStateDirectoryMode } from './constants/openknowledge-user-home.ts';
import { shellSingleQuote } from './handoff/terminal-launch.ts';

const ENDPOINT_KEY = /^[A-Za-z0-9_-]{43}$/;
const HEX_32_BYTES = /^[0-9a-f]{64}$/;
const TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);
const KEY_RENAME_ATTEMPTS = 8;
const KEY_RENAME_DELAY_MS = 25;
const keyRenameWait = new Int32Array(new SharedArrayBuffer(4));

export type EndpointVerdict = 'trusted' | 'permission-denied' | 'unavailable';

type EndpointKeyRead =
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: Exclude<EndpointVerdict, 'trusted'> };

export interface ServedTokenEndpoint {
  claim(): void;
  seal(reply: object, request: unknown): object;
}

export interface CheckedTokenEndpoint {
  ask(request: object): object;
  judge(reply: unknown): EndpointVerdict;
}

export class CloudTokenEndpointError extends Error {
  readonly code: 'EACCES' | 'EADDRINUSE';
  readonly refusal: string | undefined;

  constructor(code: 'EACCES' | 'EADDRINUSE', refusal?: string) {
    super(
      code === 'EADDRINUSE'
        ? 'Cloud token endpoint is already in use.'
        : `Cloud token endpoint ownership is unsafe${refusal === undefined ? '' : `: ${refusal}`}.`,
    );
    this.code = code;
    this.refusal = refusal;
  }
}

export function endpointErrorCode(error: unknown): string | undefined {
  return recordOf(error) && typeof error.code === 'string' ? error.code : undefined;
}

function owned(path: string, stat: Stats): void {
  if (stat.isSymbolicLink()) throw new CloudTokenEndpointError('EACCES', `${path} is a link`);
  if (stat.uid !== process.geteuid?.())
    throw new CloudTokenEndpointError('EACCES', `another account owns ${path}`);
}

function wrongPermissions(path: string, stat: Stats, wanted: number): CloudTokenEndpointError {
  const permissions = (stat.mode & 0o777).toString(8);
  return new CloudTokenEndpointError(
    'EACCES',
    `the permissions of ${path} are ${permissions}, not ${wanted.toString(8)}`,
  );
}

function sharedParent(dir: string, create: boolean): void {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.())
    throw new Error(`Cloud token socket directory ${dir} is not a directory owned by this user`);
  if (create) chmodSync(dir, 0o700);
  else if ((stat.mode & 0o077) !== 0) throw wrongPermissions(dir, stat, 0o700);
}

function writableByOthers(stat: Stats): boolean {
  return (stat.mode & 0o022) !== 0;
}

function isStateFolderInUserHome(dir: string): boolean {
  return dirname(dir) === realpathSync(homedir()) && cloudStateDirectoryMode(dir) === 0o700;
}

function accountRecords(path: '/etc/group' | '/etc/passwd'): string[][] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.split(':'));
}

function writableOnlyByOwnGroup(stat: Stats): boolean {
  if ((stat.mode & 0o022) !== 0o020) return false;
  const gid = String(stat.gid);
  try {
    const { username } = userInfo();
    const groups = accountRecords('/etc/group').filter((group) => group[2] === gid);
    return (
      groups.length > 0 &&
      groups.every(
        ([name, , , members = '']) =>
          name === username &&
          members.split(',').every((member) => member === '' || member === username),
      ) &&
      accountRecords('/etc/passwd').every((user) => user[3] !== gid || user[0] === username)
    );
  } catch {
    return false;
  }
}

export function privateParent(home: string, path: string, create: boolean): void {
  const subpath = relative(resolve(home), dirname(path));
  if (isAbsolute(subpath) || subpath.split(sep).some((part) => !part || part === '..')) {
    sharedParent(dirname(path), create);
    return;
  }
  let current = realpathSync(home);
  const anchor = lstatSync(current);
  owned(current, anchor);
  if (!anchor.isDirectory())
    throw new CloudTokenEndpointError('EACCES', `${current} is not a folder`);
  const parts = subpath.split(sep);
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    if (create) {
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if (endpointErrorCode(error) !== 'EEXIST') throw error;
      }
    }
    let stat = lstatSync(current);
    owned(current, stat);
    if (
      create &&
      index === 0 &&
      stat.isDirectory() &&
      isStateFolderInUserHome(current) &&
      writableOnlyByOwnGroup(stat)
    ) {
      chmodSync(current, 0o700);
      stat = lstatSync(current);
    }
    if (!stat.isDirectory())
      throw new CloudTokenEndpointError('EACCES', `${current} is not a folder`);
    if (writableByOthers(stat)) {
      const repair = `. Check what is in it, then run: \`chmod 700 ${shellSingleQuote(current)}\``;
      throw new CloudTokenEndpointError(
        'EACCES',
        `other accounts can change ${current}${index === 0 ? repair : ''}`,
      );
    }
    if (index === parts.length - 1 && (stat.mode & 0o777) !== 0o700)
      throw wrongPermissions(current, stat, 0o700);
  }
}

function ownedSocket(path: string): Stats {
  const stat = lstatSync(path);
  owned(path, stat);
  if (!stat.isSocket()) throw new CloudTokenEndpointError('EACCES', `${path} is not a socket`);
  return stat;
}

function ownedTokenSocket(path: string): Stats {
  const stat = ownedSocket(path);
  if ((stat.mode & 0o777) !== 0o600) throw wrongPermissions(path, stat, 0o600);
  return stat;
}

export function checkTokenEndpoint(home: string, path: string): void {
  if (process.platform === 'win32') return;
  privateParent(home, path, false);
  ownedTokenSocket(path);
}

function staleSocket(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    let settled = false;
    const timer = setTimeout(() => done(false), 250);
    const done = (stale: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(stale);
    };
    socket.once('connect', () => done(false));
    socket.on('error', (error: NodeJS.ErrnoException) => done(error.code === 'ECONNREFUSED'));
    socket.once('close', () => done(false));
  });
}

export async function prepareTokenEndpoint(home: string, path: string): Promise<void> {
  if (process.platform === 'win32') return;
  privateParent(home, path, true);
  let before: Stats;
  try {
    before = ownedSocket(path);
  } catch (error) {
    if (endpointErrorCode(error) === 'ENOENT') return;
    throw error;
  }
  if (!(await staleSocket(path))) throw new CloudTokenEndpointError('EADDRINUSE');
  privateParent(home, path, false);
  const after = ownedSocket(path);
  if (before.dev !== after.dev || before.ino !== after.ino)
    throw new CloudTokenEndpointError('EACCES');
  unlinkSync(path);
}

function endpointProof(key: string, nonce: string): Buffer {
  return createHmac('sha256', key).update(`openknowledge-cloud-token-proof/1\n${nonce}`).digest();
}

function replaceEndpointKey(staged: string, path: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(staged, path);
      return;
    } catch (error) {
      const code = endpointErrorCode(error);
      if (attempt >= KEY_RENAME_ATTEMPTS || code === undefined || !TRANSIENT_RENAME_CODES.has(code))
        throw error;
      Atomics.wait(keyRenameWait, 0, 0, KEY_RENAME_DELAY_MS * attempt);
    }
  }
}

function publishEndpointKey(path: string, key: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const staged = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(staged, key, { mode: 0o600, flag: 'wx' });
  try {
    replaceEndpointKey(staged, path);
  } catch (error) {
    try {
      rmSync(staged, { force: true });
    } catch {}
    throw error;
  }
}

function readEndpointKey(path: string): EndpointKeyRead {
  let key: string;
  try {
    key = readFileSync(path, 'utf8');
  } catch (error) {
    return { kind: endpointErrorCode(error) === 'ENOENT' ? 'permission-denied' : 'unavailable' };
  }
  return ENDPOINT_KEY.test(key) ? { kind: 'key', key } : { kind: 'permission-denied' };
}

export async function serveTokenEndpoint(
  home: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ServedTokenEndpoint> {
  if (platform !== 'win32') {
    await prepareTokenEndpoint(home, path);
    return {
      claim() {
        const stat = lstatSync(path);
        if (!stat.isSocket() || stat.uid !== process.geteuid?.())
          throw new CloudTokenEndpointError('EACCES');
        chmodSync(path, 0o600);
      },
      seal: (reply) => reply,
    };
  }
  const key = randomBytes(32).toString('base64url');
  return {
    claim: () => publishEndpointKey(cloudTokenKeyPath(home), key),
    seal(reply, request) {
      const nonce = recordOf(request) ? request.proofNonce : undefined;
      return typeof nonce === 'string' && HEX_32_BYTES.test(nonce)
        ? { ...reply, proof: endpointProof(key, nonce).toString('hex') }
        : reply;
    },
  };
}

export function checkTokenEndpointTrust(
  home: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
): CheckedTokenEndpoint {
  if (platform !== 'win32') {
    checkTokenEndpoint(home, path);
    return { ask: (request) => request, judge: () => 'trusted' };
  }
  const nonce = randomBytes(32).toString('hex');
  return {
    ask: (request) => ({ ...request, proofNonce: nonce }),
    judge(reply) {
      if (!recordOf(reply) || typeof reply.proof !== 'string' || !HEX_32_BYTES.test(reply.proof))
        return 'permission-denied';
      const read = readEndpointKey(cloudTokenKeyPath(home));
      if (read.kind !== 'key') return read.kind;
      return timingSafeEqual(Buffer.from(reply.proof, 'hex'), endpointProof(read.key, nonce))
        ? 'trusted'
        : 'permission-denied';
    },
  };
}
