import { SAFE_URL_SCHEMES } from '@inkeep/openknowledge-core/markdown/safe-url';

export type GfmLinkToken = {
  href: string;
  text: string;
};

const URL_HEAD = /^(https?:\/\/|www(?=\.))((?:[-.\w]|[^\s\p{P}\p{S}\p{Cc}])+)([^ \t\r\n]*)/iu;
const EMAIL_HEAD = /^([-.\w+]+)@([-\w]+(?:\.[-\w]+)+)/;
const EMAIL_LABEL_BAD_TAIL = /[-\d_]$/;
const DOMAIN_LABEL_ALNUM = /[\p{L}\p{N}]/u;

const ALLOWED_SCHEME_PREFIXES = SAFE_URL_SCHEMES.map((scheme) => `${scheme}:`);

function schemeAllowed(href: string): boolean {
  const lower = href.toLowerCase();
  return ALLOWED_SCHEME_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function countChar(haystack: string, char: string): number {
  let n = 0;
  for (const c of haystack) {
    if (c === char) n++;
  }
  return n;
}

function hasCorrectDomainLabels(domain: string): boolean {
  const parts = domain.split('.');
  const last = parts[parts.length - 1];
  const penultimate = parts[parts.length - 2];
  if (last && (/_/.test(last) || !DOMAIN_LABEL_ALNUM.test(last))) return false;
  if (penultimate && (/_/.test(penultimate) || !DOMAIN_LABEL_ALNUM.test(penultimate))) return false;
  return true;
}

function isCorrectSchemelessDomain(domain: string): boolean {
  return domain.split('.').length >= 2 && hasCorrectDomainLabels(domain);
}

export function splitUrl(url: string): [string, string] {
  const trailMatch = /[!"&'),.:;<>?\]}]+$/.exec(url);
  if (!trailMatch) return [url, ''];

  let head = url.slice(0, trailMatch.index);
  let trail = trailMatch[0];
  let closingParenIndex = trail.indexOf(')');
  const openingParens = countChar(head, '(');
  let closingParens = countChar(head, ')');

  while (closingParenIndex !== -1 && openingParens > closingParens) {
    head += trail.slice(0, closingParenIndex + 1);
    trail = trail.slice(closingParenIndex + 1);
    closingParenIndex = trail.indexOf(')');
    closingParens++;
  }

  return [head, trail];
}

function detectUrl(token: string): GfmLinkToken | null {
  const match = URL_HEAD.exec(token);
  if (!match) return null;

  let protocol = match[1];
  let domain = match[2];
  const path = match[3];
  let prefix = '';

  const schemeless = /^w/i.test(protocol);
  if (schemeless) {
    domain = protocol + domain;
    protocol = '';
    prefix = 'http://';
  }

  if (schemeless ? !isCorrectSchemelessDomain(domain) : !hasCorrectDomainLabels(domain)) {
    return null;
  }

  const [core] = splitUrl(domain + path);
  if (!core) return null;

  const text = protocol + core;
  const href = prefix + protocol + core;
  if (!schemeAllowed(href)) return null;
  return { href, text };
}

function detectEmail(token: string): GfmLinkToken | null {
  const match = EMAIL_HEAD.exec(token);
  if (!match) return null;

  const local = match[1];
  const label = match[2];
  if (EMAIL_LABEL_BAD_TAIL.test(label)) return null;

  const text = `${local}@${label}`;
  const href = `mailto:${text}`;
  if (!schemeAllowed(href)) return null;
  return { href, text };
}

export function detectGfmLinkToken(token: string): GfmLinkToken | null {
  if (!token) return null;
  return detectUrl(token) ?? detectEmail(token);
}

const OPENING_SIGNS = '（「『【《〈［〔〖｛';
const CLOSING_SIGNS = '）」』】》〉］〕〗｝';
const PROSE_SIGN = new RegExp(`[${OPENING_SIGNS}${CLOSING_SIGNS}、。｡，；：！？]`, 'g');
const HOST = new RegExp(`^(?:https?://)?[^/?#${OPENING_SIGNS}${CLOSING_SIGNS}、，；：！？]*`, 'i');
const DOT = '[.。｡．]';
const LABEL = '[\\p{L}\\p{M}\\p{N}-]';
const LATIN = '[a-zａ-ｚ\\d-]';
const LATIN_NAME = `(?=[\\d-]*[a-zａ-ｚ])${LATIN}+`;
const LAST_NAME = `(?:${LATIN_NAME}|中国|中國|香港|台湾|台灣|公司|网络|한국)`;
const NAME_BEFORE_A_PATH_OR_PORT = '\\p{L}[\\p{L}\\p{M}-]*(?=/|:\\d)';
const PORT_OR_NUMBERED_HOST = /(?::\d+|(?:\d+\.){3}\d+)$/;
const WHOLE_HOST = new RegExp(`${DOT}${LAST_NAME}$`, 'i');
const REST_OF_A_HOST = new RegExp(
  `^(?:(?:${LATIN}+${DOT}|${LABEL}+[.．])*${LAST_NAME}(?!${LABEL}|://)|(?:${LABEL}+${DOT})*${NAME_BEFORE_A_PATH_OR_PORT})`,
  'iu',
);

export function endOfTypedAddress(word: string): number {
  const behindHost = word.replace(HOST, '');
  const host = word.length - behindHost.length;
  for (const { index } of word.slice(0, host).matchAll(/[。｡]/g)) {
    const before = word.slice(0, index);
    if (PORT_OR_NUMBERED_HOST.test(before)) return index;
    if (WHOLE_HOST.test(before) && !REST_OF_A_HOST.test(word.slice(index + 1))) return index;
  }
  let depth = 0;
  for (const { 0: sign, index } of behindHost.matchAll(PROSE_SIGN)) {
    if (OPENING_SIGNS.includes(sign) && index > 0) depth++;
    else if (depth === 0) return host + index;
    else if (CLOSING_SIGNS.includes(sign)) depth--;
  }
  return word.length;
}
