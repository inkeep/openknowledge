import type { OutputFormat } from '../output-format.ts';
import { EXIT } from './generator/exit.ts';
import { object } from './object.ts';
import { quantity } from './quantity.ts';

export interface BrainIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly outIsTty?: boolean;
  readonly errIsTty?: boolean;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function execChangeSummary(entries: readonly unknown[]): string {
  const changes = entries.flatMap((entry) =>
    object(entry) && typeof entry.path === 'string'
      ? [{ path: entry.path, op: String(entry.op) }]
      : [],
  );
  const counted = (verb: string, noun: string, matches: (op: string) => boolean) => {
    const total = changes.filter((change) => matches(change.op)).length;
    return total === 0 ? [] : [`${verb} ${quantity(total, noun)}`];
  };
  const parts = [
    ...counted('wrote', 'path', (op) => !['delete', 'rename', 'mkdir'].includes(op)),
    ...counted('deleted', 'path', (op) => op === 'delete'),
    ...counted('moved', 'path', (op) => op === 'rename'),
    ...counted('created', 'folder', (op) => op === 'mkdir'),
  ].join(', ');
  const paths = changes.map((change) => change.path);
  return `${parts.charAt(0).toUpperCase()}${parts.slice(1)}: ${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', …' : ''}.`;
}

const WRITE_TIME_ADVISORIES = new Set(['content_divergence', 'disk_edit_reconciled']);

function advisoryEntries(body: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(body.advisories) ? body.advisories.filter(object) : [];
}

export function mergedWrites(
  body: Record<string, unknown>,
): { readonly path: string; readonly code: string }[] {
  return advisoryEntries(body).flatMap((entry) =>
    (Array.isArray(entry.warnings) ? entry.warnings : []).flatMap((warning) =>
      object(warning) && WRITE_TIME_ADVISORIES.has(String(warning.code))
        ? [{ path: String(entry.path), code: String(warning.code) }]
        : [],
    ),
  );
}

function execAdvisoryLines(body: Record<string, unknown>): string[] {
  const entries = advisoryEntries(body);
  const notices = mergedWrites(body).map(
    ({ path, code }) => `${path}: ${code}; read it again before editing.`,
  );
  const findings =
    entries
      .flatMap((entry) => [entry.warnings, entry.brokenLinks])
      .flatMap((list) => (Array.isArray(list) ? list : [])).length - notices.length;
  const unchanged = Array.isArray(body.unchanged)
    ? body.unchanged.flatMap((entry) =>
        object(entry) && typeof entry.path === 'string'
          ? [`${entry.path} (${String(entry.op)})`]
          : [],
      )
    : [];
  const warnings = (Array.isArray(body.warnings) ? body.warnings : []).flatMap((warning) =>
    object(warning) ? [`${String(warning.code)}: ${String(warning.detail)}`] : [],
  );
  const lines = [
    ...notices,
    ...(unchanged.length === 0
      ? []
      : [
          `Unchanged ${unchanged.length} ${unchanged.length === 1 ? 'path' : 'paths'}: ${unchanged.slice(0, 5).join(', ')}${unchanged.length > 5 ? ', …' : ''}.`,
        ]),
    ...warnings,
  ];
  if (findings === 0) return lines;
  const hint =
    Array.isArray(body.wrote) && body.wrote.length > 0
      ? 'read the changed files with --advise --json'
      : 'rerun with --json';
  return [...lines, `${findings} ${findings === 1 ? 'advisory' : 'advisories'}; ${hint}`];
}

function emptyWritePath(body: unknown): string | undefined {
  if (!object(body) || !Array.isArray(body.wrote)) return undefined;
  const merged = new Set(mergedWrites(body).map(({ path }) => path));
  for (const entry of body.wrote) {
    if (
      object(entry) &&
      (entry.op === 'create' || entry.op === 'update') &&
      entry.bytes === 0 &&
      typeof entry.path === 'string' &&
      !merged.has(entry.path)
    )
      return entry.path;
  }
  return undefined;
}

export function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, '');
}

export function emptyWriteNotice(body: unknown): string | undefined {
  const path = emptyWritePath(body);
  return path === undefined
    ? undefined
    : `${printable(path)} is empty. Use exec -i to read piped text.\n`;
}

interface ExecRefusal {
  readonly code: number;
  readonly message: string;
  readonly hint: string | undefined;
}

export function execText(text: string, isTty: boolean | undefined): string {
  if (!isTty) return text;
  return text.replace(
    /(?![\t\n]|\r\n)\p{Cc}/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function printExecAnswer(
  body: Record<string, unknown>,
  format: OutputFormat,
  io: BrainIo,
  { isError = false, refusal }: { readonly isError?: boolean; readonly refusal?: ExecRefusal } = {},
): number {
  const json = format === 'json';
  const errorText = (text: string) => execText(text, io.errIsTty);
  const filesRead = Array.isArray(body.filesRead) ? body.filesRead.filter(object) : [];
  const failedDownloads = filesRead.filter((file) => typeof file.downloadError === 'string');
  if (json) io.out(`${JSON.stringify(body, null, 2)}\n`);
  else {
    const outputText = (text: string) => execText(text, io.outIsTty);
    if (typeof body.stdout === 'string') io.out(outputText(body.stdout));
    const saved = filesRead
      .filter((file) => typeof file.localPath === 'string')
      .map((file) => outputText(`Saved ${String(file.path)} to ${String(file.localPath)}`))
      .join('\n');
    if (saved)
      io.out(
        `${typeof body.stdout === 'string' && body.stdout && !body.stdout.endsWith('\n') ? '\n' : ''}${saved}\n`,
      );
    if (typeof body.stderr === 'string' && body.stderr) io.err(errorText(body.stderr));
  }
  let unterminated =
    !json && typeof body.stderr === 'string' && body.stderr !== '' && !body.stderr.endsWith('\n');
  const summary = (text: string) => {
    io.err(`${unterminated ? '\n' : ''}${errorText(text)}\n`);
    unterminated = false;
  };
  const duplicate = object(body.duplicateOf) ? body.duplicateOf : undefined;
  if (refusal !== undefined) {
    summary(refusal.message);
    if (refusal.hint !== undefined) summary(refusal.hint);
  } else if (duplicate !== undefined)
    summary(
      `Already applied at ${String(duplicate.committedAt)} (${quantity(count(duplicate.files), 'file')}; ${count(duplicate.changedSince)} changed since). Nothing ran. Use --rerun only to execute this command again explicitly.`,
    );
  else if (Array.isArray(body.wrote) && body.wrote.length > 0)
    summary(execChangeSummary(body.wrote));
  if (!json) for (const line of execAdvisoryLines(body)) summary(line);
  for (const file of failedDownloads)
    summary(`Could not download ${String(file.path)}: ${String(file.downloadError)}`);
  if (refusal?.code === EXIT.outdated) return refusal.code;
  if (failedDownloads.length > 0) return EXIT.service;
  if (refusal !== undefined) return refusal.code;
  if (isError) return EXIT.failed;
  if (duplicate !== undefined) return count(duplicate.changedSince) > 0 ? EXIT.refused : EXIT.ok;
  return count(body.exitCode);
}
