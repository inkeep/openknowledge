import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ASSET_AGENT_LINK_TTL_MS } from '@inkeep/openknowledge-core/asset-constants';
import { CLOUD_UPLOAD_AGENT_HOLD_MS } from '@inkeep/openknowledge-core/uploads';
import { assert, describe, expect, test } from 'vitest';
import { z } from 'zod';
import { INLINE_UPLOAD_MAX_BYTES } from './generated/extras/upload.ts';
import { requiredGeneratedTool } from './generated/tools/assemble.ts';
import { READ_FILE_IMAGE_MAX_BYTES } from './generated/tools/registry.ts';

const uploadToolConfig = requiredGeneratedTool('upload').config;

const READ_FILE_IMAGE_LIMIT = `${READ_FILE_IMAGE_MAX_BYTES / 1024} KiB`;

function docsPage(path: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../../../../../docs/content/${path}`, import.meta.url)),
    'utf8',
  );
}

function section(page: string, heading: string): string {
  const start = page.indexOf(`\n## ${heading}\n`);
  if (start === -1) return '';
  const end = page.indexOf('\n## ', start + 1);
  return page.slice(start, end === -1 ? undefined : end);
}

const MCP_REFERENCE = docsPage('reference/mcp.mdx');
const UPLOAD_AND_READ = section(MCP_REFERENCE, 'Upload and read files in cloud brains');
const FILES = section(MCP_REFERENCE, 'Files in cloud brains');

const operation = uploadToolConfig.inputSchema.shape.op;
assert(operation instanceof z.ZodOptional);
const variants = operation.unwrap();
assert(variants instanceof z.ZodDiscriminatedUnion);
const OPS = variants.options.map((option) => {
  assert(option instanceof z.ZodObject);
  const kind = option.shape.kind;
  assert(kind instanceof z.ZodLiteral && typeof kind.value === 'string');
  return {
    kind: kind.value,
    takes: Object.keys(option.shape)
      .filter((field) => field !== 'kind')
      .sort(),
  };
});

const OP_ROWS = UPLOAD_AND_READ.split('\n')
  .filter((line) => /^\| `[a-z_]+` \|/.test(line))
  .map((line) => {
    const cells = line.split('|').map((cell) => cell.trim());
    return {
      kind: /`([^`]+)`/.exec(cells[1] ?? '')?.[1] ?? '',
      takes: [...(cells[2] ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1]).sort(),
    };
  });

const minutes = (ms: number) => `${ms / 60_000} minutes`;

describe('the MCP reference on uploading and reading cloud files', () => {
  test('lists every upload op, and nothing else', () => {
    expect(OP_ROWS.map((row) => row.kind).sort()).toEqual(OPS.map((op) => op.kind).sort());
  });

  test.each(OPS)('names exactly the inputs `$kind` takes', ({ kind, takes }) => {
    expect(OP_ROWS.find((row) => row.kind === kind)?.takes).toEqual(takes);
  });

  test('states the limits the tools enforce', () => {
    expect(UPLOAD_AND_READ).toContain(`up to ${INLINE_UPLOAD_MAX_BYTES / (1024 * 1024)} MiB`);
    expect(UPLOAD_AND_READ).toContain(`once ${minutes(CLOUD_UPLOAD_AGENT_HOLD_MS)} pass`);
    expect(UPLOAD_AND_READ).toContain(`at most ${READ_FILE_IMAGE_LIMIT}`);
    expect(UPLOAD_AND_READ).toContain(`at most ${minutes(ASSET_AGENT_LINK_TTL_MS)} after`);
  });

  test('gives exec download links the agent link life', () => {
    expect(FILES).toContain(`valid for up to ${minutes(ASSET_AGENT_LINK_TTL_MS)}`);
  });
});
