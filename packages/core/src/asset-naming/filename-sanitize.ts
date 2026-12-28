import { RGI_SUBDIVISION_FLAG } from '../unsafe-name-characters.ts';
import { graphemePrefix } from '../utils/grapheme-clip.ts';
import { isStorableAssetName } from './stored-asset-path.ts';
import { windowsSegmentHazard } from './windows-names.ts';

const UNSAFE_FILENAME_CHARS = new RegExp(
  `(${RGI_SUBDIVISION_FLAG})|[^\\p{L}\\p{N}\\p{M}\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\p{Regional_Indicator}\\u200C\\u200D.\\-_ ]`,
  'gu',
);
const JOINING_SCRIPT =
  '[\\p{scx=Arab}\\p{scx=Syrc}\\p{scx=Deva}\\p{scx=Beng}\\p{scx=Guru}\\p{scx=Gujr}\\p{scx=Orya}\\p{scx=Taml}\\p{scx=Telu}\\p{scx=Knda}\\p{scx=Mlym}\\p{scx=Sinh}\\p{scx=Khmr}]';
const JOINER = new RegExp(
  `((?<=${JOINING_SCRIPT})[\\u200C\\u200D]|(?<=\\p{Extended_Pictographic}[\\p{Emoji_Modifier}\\uFE0F]?)\\u200D(?=\\p{Extended_Pictographic}))|[\\u200C\\u200D]`,
  'gu',
);
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — sanitize must strip control bytes.
const STRIP_ON_SIGHT = /[/\\\x00-\x1f\x7f]/g;

function keepOrUnderscore(_character: string, kept: string | undefined): string {
  return kept ?? '_';
}

const UNPORTABLE_CHARS = new RegExp(
  `(${RGI_SUBDIVISION_FLAG})|[^\\p{L}\\p{N}\\p{M}\\p{P}\\p{S}\\p{Zs}\\u200C\\u200D]`,
  'gu',
);

export function portableFilename(name: string): string {
  const trimmed = name.trim();
  const hazard = windowsSegmentHazard(trimmed);
  const isPortable =
    isStorableAssetName(trimmed) &&
    !trimmed.startsWith('.') &&
    (hazard === null || hazard === 'device-name') &&
    trimmed.replace(UNPORTABLE_CHARS, keepOrUnderscore).replace(JOINER, keepOrUnderscore) ===
      trimmed;
  return isPortable ? trimmed : sanitizeFilename(name);
}

export function sanitizeFilename(name: string): string {
  let stripped = name.replace(STRIP_ON_SIGHT, '');
  stripped = stripped.replace(UNSAFE_FILENAME_CHARS, keepOrUnderscore);
  stripped = stripped.replace(JOINER, keepOrUnderscore);

  stripped = stripped.replace(/_+/g, '_').replace(/\.{2,}/g, '.');

  stripped = stripped.replace(/^[._]+/, '');
  stripped = stripped.replace(/\.+$/, '');

  if (stripped === '') return 'upload';

  const MAX_BYTES = 255;
  const encoder = new TextEncoder();
  if (encoder.encode(stripped).length > MAX_BYTES) {
    const dotIdx = stripped.lastIndexOf('.');
    const ext = dotIdx >= 0 ? stripped.slice(dotIdx) : '';
    let stem = dotIdx >= 0 ? stripped.slice(0, dotIdx) : stripped;
    while (encoder.encode(stem + ext).length > MAX_BYTES && stem.length > 0) {
      stem = graphemePrefix(stem, stem.length - 1);
    }
    stem = stem.replace(/[\u200C\u200D]+$/, '');
    stripped = (stem || 'upload') + ext;
    if (encoder.encode(stripped).length > MAX_BYTES) stripped = 'upload';
  }

  return stripped;
}
