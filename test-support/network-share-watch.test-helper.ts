import { join, parse, resolve, sep } from 'node:path';

type FileSystem = typeof import('node:fs');
type AsyncFileSystem = typeof import('node:fs/promises');
type LinkReader = Pick<FileSystem, 'lstatSync' | 'readlinkSync'>;

const SHARE_HOST = 'server.invalid';
const MAX_HOPS = 100;

export class NetworkShareWatch {
  readonly paths: string[] = [];
  readonly reachedShare: string[] = [];

  clear(): void {
    this.paths.length = 0;
    this.reachedShare.length = 0;
  }

  files(actual: FileSystem) {
    const follows = this.#recorder(actual, true);
    const inspects = this.#recorder(actual, false);
    return {
      accessSync: follows(actual.accessSync),
      existsSync: follows(actual.existsSync),
      lstatSync: inspects(actual.lstatSync),
      openSync: follows(actual.openSync),
      readFileSync: follows(actual.readFileSync),
      readdirSync: follows(actual.readdirSync),
      readlinkSync: inspects(actual.readlinkSync),
      realpathSync: Object.assign(follows(actual.realpathSync), {
        native: follows(actual.realpathSync.native),
      }),
      statSync: follows(actual.statSync),
    };
  }

  asyncFiles(actual: AsyncFileSystem, links: LinkReader) {
    const follows = this.#recorder(links, true);
    const inspects = this.#recorder(links, false);
    return {
      lstat: inspects(actual.lstat),
      open: follows(actual.open),
      readFile: follows(actual.readFile),
      readdir: follows(actual.readdir),
      realpath: follows(actual.realpath),
      stat: follows(actual.stat),
    };
  }

  #recorder(links: LinkReader, followsLast: boolean) {
    return <T extends (...args: never[]) => unknown>(access: T): T =>
      ((...args: Parameters<T>) => {
        const path: unknown = args[0];
        if (typeof path === 'string') {
          this.paths.push(path);
          if (reachesShare(links, path, followsLast)) this.reachedShare.push(path);
        }
        return access(...args);
      }) as T;
  }
}

function reachesShare(links: LinkReader, path: string, followsLast: boolean): boolean {
  if (path.includes(SHARE_HOST)) return true;
  let at = parse(resolve(path)).root;
  const pending = namesIn(resolve(path));
  for (let hops = 0; hops < MAX_HOPS; ) {
    const name = pending.pop();
    if (name === undefined) return false;
    const next = join(at, name);
    const target = linkTarget(links, next);
    if (target === undefined) return false;
    if (target === null) {
      at = next;
      continue;
    }
    if (pending.length === 0 && !followsLast) return false;
    if (target.includes(SHARE_HOST)) return true;
    hops += 1;
    const real = resolve(at, target);
    at = parse(real).root;
    pending.push(...namesIn(real));
  }
  return false;
}

function namesIn(path: string): string[] {
  return path.slice(parse(path).root.length).split(sep).filter(Boolean).reverse();
}

function linkTarget(links: LinkReader, path: string): string | null | undefined {
  try {
    return links.lstatSync(path).isSymbolicLink() ? links.readlinkSync(path) : null;
  } catch {
    return undefined;
  }
}
