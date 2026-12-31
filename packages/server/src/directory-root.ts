import { realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { errnoCode } from './http/handler-utils.ts';

export function resolveExistingNativeAncestor(path: string): {
  ancestor: string;
  missingSegments: string[];
} {
  let cursor = resolve(path);
  const missingSegments: string[] = [];
  for (;;) {
    try {
      return { ancestor: realpathSync.native(cursor), missingSegments };
    } catch (error) {
      const code = errnoCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missingSegments.unshift(basename(cursor));
      cursor = parent;
    }
  }
}
