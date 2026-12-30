import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { SHOWN_VERSIONS_META_KEY } from './protocol.ts';

export const ANSWERED_VERSIONS_LIMIT = 2_000;

const shownVersionsSchema = z
  .record(z.string(), z.string())
  .refine((versions) => Object.keys(versions).length <= ANSWERED_VERSIONS_LIMIT);

const metaSchema = z.looseObject({ [SHOWN_VERSIONS_META_KEY]: shownVersionsSchema });

export type ShownVersions = Readonly<z.infer<typeof shownVersionsSchema>>;

export function shownVersionsMeta(versions: ShownVersions) {
  return { [SHOWN_VERSIONS_META_KEY]: versions };
}

export function shownVersionsOf(meta: unknown): ShownVersions | undefined {
  return metaSchema.safeParse(meta).data?.[SHOWN_VERSIONS_META_KEY];
}

export function withoutShownVersions(result: CallToolResult): CallToolResult {
  if (result._meta?.[SHOWN_VERSIONS_META_KEY] === undefined) return result;
  const { [SHOWN_VERSIONS_META_KEY]: _versions, ...meta } = result._meta;
  const { _meta, ...rest } = result;
  return Object.keys(meta).length === 0 ? rest : { ...rest, _meta: meta };
}
