import { asRecord, stringField } from '@inkeep/openknowledge-core/acp/tool-call-input';
import { t } from '@lingui/core/macro';
import { renderTerminalText, TERMINAL_RENDER_CHAR_CAP } from './terminal-text';

const MIN_RESENT_CHARS = 4_000;

export interface PrintedOutput {
  readonly text: string;
  readonly truncated: boolean;
}

function joined(parts: readonly (string | null)[]): string | null {
  return parts.filter((part) => part !== null).join('\n') || null;
}

function contentText(content: unknown): string | null {
  if (typeof content === 'string') return content || null;
  if (!Array.isArray(content)) return null;
  return joined(
    content
      .map(asRecord)
      .map((block) => (block.type === 'text' ? stringField(block, 'text') : null)),
  );
}

function reportedText(rawOutput: unknown): string | null {
  const report = asRecord(rawOutput);
  return (
    contentText(rawOutput) ??
    stringField(report, 'formatted_output') ??
    stringField(report, 'output') ??
    joined([stringField(report, 'stdout'), stringField(report, 'stderr')]) ??
    contentText(report.content) ??
    contentText(asRecord(report.result).content) ??
    stringField(report, 'error') ??
    stringField(asRecord(report.error), 'message') ??
    stringField(report, 'message')
  );
}

function resentLength(before: string, sent: string): number {
  if (sent.length < MIN_RESENT_CHARS) return 0;
  const text = `${sent}\0${before.slice(-sent.length)}`;
  const matched = new Uint32Array(text.length);
  let length = 0;
  for (let at = 1; at < text.length; at++) {
    while (length > 0 && text[at] !== text[length]) length = matched[length - 1] ?? 0;
    if (text[at] === text[length]) length++;
    matched[at] = length;
  }
  return length < MIN_RESENT_CHARS ? 0 : length;
}

function withStreamedText(before: string, meta: unknown): string | null {
  const { terminal_output_delta: delta, terminal_output: output } = asRecord(meta);
  const added = stringField(asRecord(delta), 'data');
  if (added !== null) return before + added;
  const sent = stringField(asRecord(output), 'data');
  return sent === null ? null : before + sent.slice(resentLength(before, sent));
}

export function printedOutput(
  before: PrintedOutput | undefined,
  update: { readonly rawOutput?: unknown; readonly _meta?: unknown },
): PrintedOutput | undefined {
  const reported = reportedText(update.rawOutput);
  const text = reported ?? withStreamedText(before?.text ?? '', update._meta);
  if (text === null) return before;
  return {
    text: text.slice(-TERMINAL_RENDER_CHAR_CAP),
    truncated:
      text.length > TERMINAL_RENDER_CHAR_CAP || (reported === null && before?.truncated === true),
  };
}

export function shownPrintedOutput(call: {
  readonly content: readonly string[];
  readonly diffs: readonly unknown[];
  readonly printed?: PrintedOutput;
}): string {
  if (call.printed === undefined || call.content.length > 0 || call.diffs.length > 0) return '';
  const text = renderTerminalText(call.printed.text);
  if (text.trim() === '') return '';
  return call.printed.truncated ? `${t`… earlier output trimmed`}\n${text}` : text;
}
