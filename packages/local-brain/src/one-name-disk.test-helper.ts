import { basename, dirname, join, relative, sep } from 'node:path';

type FileSystem = typeof import('node:fs/promises');

const foldOf = (name: string): string => name.normalize('NFC').toLowerCase();

export const ONE_NAME_DISK: { folder: string | undefined; keepsFirstName: boolean } = {
  folder: undefined,
  keepsFirstName: false,
};

export function onOneNameDisk(fs: FileSystem): FileSystem {
  const onDisk = async (path: string): Promise<string> => {
    const { folder } = ONE_NAME_DISK;
    if (folder === undefined || !path.startsWith(`${folder}${sep}`)) return path;
    let found = folder;
    for (const segment of relative(folder, path).split(sep)) {
      const names = await fs.readdir(found).catch((): string[] => []);
      const same = names.includes(segment)
        ? segment
        : names.find((name) => foldOf(name) === foldOf(segment));
      found = join(found, same ?? segment);
    }
    return found;
  };
  const at =
    (act: (path: string, ...rest: never[]) => Promise<unknown>) =>
    async (path: unknown, ...rest: never[]) =>
      act(typeof path === 'string' ? await onDisk(path) : (path as string), ...rest);
  return {
    ...fs,
    lstat: at(fs.lstat as never),
    stat: at(fs.stat as never),
    open: at(fs.open as never),
    readFile: at(fs.readFile as never),
    readdir: at(fs.readdir as never),
    realpath: at(fs.realpath as never),
    rm: at(fs.rm as never),
    unlink: at(fs.unlink as never),
    link: async (from: string, to: string) => fs.link(await onDisk(from), await onDisk(to)),
    rename: async (from: string, to: string) => {
      const [source, target] = [await onDisk(from), await onDisk(to)];
      if (source !== target) await fs.rename(source, target);
      else if (!ONE_NAME_DISK.keepsFirstName)
        await fs.rename(source, join(dirname(source), basename(to)));
    },
  } as unknown as FileSystem;
}
