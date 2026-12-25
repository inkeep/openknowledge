import { isIP } from 'node:net';
import { hostname } from 'node:os';
import {
  SECRET_PATTERN_NAMES as CREDENTIAL_PATTERN_NAMES,
  redactSecrets,
} from '@inkeep/openknowledge-core';
import { escapeRegExp } from '@inkeep/openknowledge-core/util/escape-regexp';

const COMPUTER_NAME = 'computer-name';

export const SECRET_PATTERN_NAMES: readonly string[] = [...CREDENTIAL_PATTERN_NAMES, COMPUTER_NAME];

const REFUSAL_NAME_START = String.raw`\brecords only the host |, not this machine's |\bIf (?=\S+ is another machine)`;
const RECORDED_COMPUTER_NAME = new RegExp(
  String.raw`(?:"pid"\s*:\s*\d+\s*,\s*"hostname"\s*:\s*"|"lockPid":\d+,"host":"|\(pid=\d+, host=|${REFUSAL_NAME_START})([^"\\\s),]*[^"\\\s),.])`,
  'g',
);
const NAME_START = String.raw`(?:(?<![\p{L}\p{N}])|(?<=\\[nrt]))`;
const HOST_VALUE_START = String.raw`(?<=@|\bhost(?:name)?\\*"?\s*[:=]\s*\\*"?|${REFUSAL_NAME_START})`;

function namesNoComputer(name: string): boolean {
  return isIP(name) !== 0 || /^localhost(?:\.|$)/i.test(name);
}

function couldBeOtherText(name: string): boolean {
  return !/\p{L}/u.test(name) || /^\p{L}+$/u.test(name);
}

function computerNamePattern(content: string): RegExp | null {
  const recorded = Array.from(content.matchAll(RECORDED_COMPUTER_NAME), (match) => match[1] ?? '');
  const names = new Set(
    [hostname(), ...recorded].flatMap((name) =>
      namesNoComputer(name) ? [] : [name, name.split('.')[0]],
    ),
  );
  const alternatives = [...names]
    .filter((name) => name !== undefined && name !== '')
    .sort((a, b) => b.length - a.length)
    .map((name) => (couldBeOtherText(name) ? HOST_VALUE_START : NAME_START) + escapeRegExp(name));
  return alternatives.length === 0
    ? null
    : new RegExp(`(?:${alternatives.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
}

export function redactContent(content: string): ReturnType<typeof redactSecrets> {
  const secrets = redactSecrets(content);
  const names = computerNamePattern(content);
  const redacted =
    names === null ? secrets.redacted : secrets.redacted.replace(names, '[redacted]');
  if (redacted === secrets.redacted) return secrets;
  const before = content.split('\n');
  return {
    redacted,
    patterns: [...secrets.patterns, COMPUTER_NAME],
    lineCount: redacted.split('\n').filter((line, index) => line !== before[index]).length,
  };
}
