import type rangeParserTypes from 'range-parser';
import rangeParser from 'range-parser';

export const RANGE_UNSATISFIABLE = -1;
export const RANGE_MALFORMED = -2;

const DIGITS_ONLY = /^\d+$/;

function clampOversizedSuffixRanges(size: number, header: string): string {
  const unitEnd = header.indexOf('=');
  if (unitEnd === -1) return header;
  const specs = header.slice(unitEnd + 1).split(',');
  let changed = false;
  const normalized = specs.map((spec) => {
    const dash = spec.indexOf('-');
    if (dash === -1) return spec;
    const startStr = spec.slice(0, dash).trim();
    const endStr = spec.slice(dash + 1).trim();
    if (startStr.length === 0 && DIGITS_ONLY.test(endStr) && Number(endStr) >= size) {
      changed = true;
      return `-${size}`;
    }
    return spec;
  });
  return changed ? `${header.slice(0, unitEnd + 1)}${normalized.join(',')}` : header;
}

export function parseByteRangeHeader(
  size: number,
  header: string,
  options?: rangeParserTypes.Options,
): rangeParserTypes.Result | rangeParserTypes.Ranges {
  const normalized =
    Number.isSafeInteger(size) && size > 0 ? clampOversizedSuffixRanges(size, header) : header;
  return rangeParser(size, normalized, options);
}
