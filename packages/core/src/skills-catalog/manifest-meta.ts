import { parseFencedFmRegion } from '../bridge/frontmatter-region.ts';
import { stripFrontmatter } from '../extensions/frontmatter.ts';

export function readSkillManifestMeta(
  skillMd: string,
  dirName: string,
): { name: string; description: string } {
  let name = dirName;
  let description = '';
  const { frontmatter: fenced } = stripFrontmatter(skillMd);
  if (fenced !== '') {
    const { map } = parseFencedFmRegion(fenced);
    const fmName = map?.name;
    const fmDesc = map?.description;
    if (typeof fmName === 'string' && fmName.trim() !== '') name = fmName;
    if (typeof fmDesc === 'string') description = fmDesc;
  }
  return { name, description };
}
