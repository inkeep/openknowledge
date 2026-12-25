import { fmRegionSizeError } from '../bridge/frontmatter-region.ts';
import { stripFrontmatter, unwrapFrontmatterFences } from '../extensions/frontmatter.ts';
import { parseYamlWithUniqueKeys } from './unique-keys.ts';

export function parseYamlRecord(yaml: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    const doc = parseYamlWithUniqueKeys(yaml);
    if (doc.errors.length > 0) return null;
    parsed = doc.toJS();
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

export function parseFrontmatterRecord(markdown: string): Record<string, unknown> | null {
  const { frontmatter } = stripFrontmatter(markdown);
  if (frontmatter === '' || fmRegionSizeError(frontmatter) !== null) return null;
  return parseYamlRecord(`${unwrapFrontmatterFences(frontmatter)}\n`);
}
