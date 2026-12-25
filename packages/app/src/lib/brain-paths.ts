export interface Brain {
  readonly contentDir: string;
  readonly pathSeparator: '/' | '\\';
}

export function joinBrainPath(contentDir: string, relative: string, sep: '/' | '\\'): string {
  const normalizedRelative = sep === '\\' ? relative.replaceAll('/', '\\') : relative;
  const trimmedDir = contentDir.endsWith(sep) ? contentDir.slice(0, -1) : contentDir;
  return `${trimmedDir}${sep}${normalizedRelative}`;
}

export function relativeToBrain(brainDir: string, picked: string): string | null {
  const normalize = (p: string): string =>
    p.replace(/\\/g, '/').replace(/\/+$/, '') || (p.startsWith('/') ? '/' : '');
  const root = normalize(brainDir);
  const target = normalize(picked);
  if (root === target) return '.';
  const prefix = root.endsWith('/') ? root : `${root}/`;
  if (!target.startsWith(prefix)) return null;
  return target.slice(prefix.length);
}
