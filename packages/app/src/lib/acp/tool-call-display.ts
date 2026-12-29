import {
  type AcpToolIdentity,
  asRecord,
  identifyOpenKnowledgeToolCall,
  stringField,
  unwrapMcpInput,
} from '@inkeep/openknowledge-core/acp/tool-call-input';
import { fileNameTitle } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { graphemePrefix } from '@inkeep/openknowledge-core/utils/grapheme-clip';
import { plural, t } from '@lingui/core/macro';
import type { RenderedToolCall } from './thread-event-model';

export type ToolCallGlyph =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'link'
  | 'history'
  | 'install'
  | 'restore'
  | 'other';

export interface ToolCallDisplay {
  text: string;
  glyph: ToolCallGlyph;
  preview?: string;
  verbatim?: true;
}

const PREVIEW_KEYS = [
  'command',
  'path',
  'file_path',
  'filePath',
  'query',
  'pattern',
  'url',
  'prompt',
];

const PREVIEW_LIMIT = 60;

function argumentValue(rawInput: unknown): string | undefined {
  const record = asRecord(unwrapMcpInput(rawInput)?.args ?? rawInput);
  const value = PREVIEW_KEYS.map((key) => stringField(record, key)).find(
    (candidate): candidate is string => candidate !== null,
  );
  const line = value?.trim().split('\n')[0]?.trim();
  return line === undefined || line === '' ? undefined : line;
}

function ellipsize(line: string): string {
  return line.length > PREVIEW_LIMIT ? `${graphemePrefix(line, PREVIEW_LIMIT).trimEnd()}…` : line;
}

interface ToolCallFacts {
  title: string;
  toolKind: string;
  rawInput: unknown;
  identity: AcpToolIdentity | null;
}

function mcpServerTool(identity: AcpToolIdentity | null): { server: string; tool: string } | null {
  return identity?.server == null ? null : { server: identity.server, tool: identity.tool };
}

function mcpServerAndTool(identity: AcpToolIdentity | null): string | null {
  const mcp = mcpServerTool(identity);
  return mcp === null ? null : `${mcp.server} · ${mcp.tool}`;
}

function pathsOf(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() === '' ? [] : [value.trim()];
  if (Array.isArray(value)) return value.flatMap(pathsOf);
  if (typeof value === 'object' && value !== null) {
    return pathsOf((value as { path?: unknown }).path);
  }
  return [];
}

const TARGET_KEYS = ['document', 'documents', 'folder', 'file', 'asset', 'path', 'from', 'name'];

export function targetPaths(args: Record<string, unknown>): string[] {
  for (const key of TARGET_KEYS) {
    const found = pathsOf(args[key]);
    if (found.length > 0) return found;
  }
  return [];
}

const INLINE_MAX = 120;

function inlineText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return null;
  return collapsed.length > INLINE_MAX
    ? `${graphemePrefix(collapsed, INLINE_MAX - 1)}…`
    : collapsed;
}

function linkedPageLabel(name: unknown): string | null {
  const text = inlineText(name);
  return text === null ? null : escapeNameForDisplay(fileNameTitle(text));
}

function deadLinkSources(op: Record<string, unknown>): readonly unknown[] | undefined {
  return Array.isArray(op.sourcePaths) ? op.sourcePaths : undefined;
}

function linkSubject(op: Record<string, unknown>): string | null {
  if (op.kind !== 'list_dead') return linkedPageLabel(op.path);
  const sources = deadLinkSources(op);
  return sources?.length === 1 ? linkedPageLabel(sources[0]) : null;
}

function deadLinksText(op: Record<string, unknown>, page: string | null): string | null {
  const sources = deadLinkSources(op);
  if (sources === undefined) return t`OpenKnowledge looked for broken links in the brain`;
  return page === null ? null : t`OpenKnowledge looked for broken links in ${page}`;
}

function brainLinksText(op: Record<string, unknown>, page: string | null): string | null {
  switch (stringField(op, 'kind')) {
    case 'list_backlinks':
      return page === null ? null : t`OpenKnowledge looked up backlinks to ${page}`;
    case 'list_forward':
      return page === null ? null : t`OpenKnowledge looked up the links in ${page}`;
    case 'list_dead':
      return deadLinksText(op, page);
    case 'list_orphans':
      return t`OpenKnowledge looked for orphan pages`;
    case 'list_hubs':
      return t`OpenKnowledge looked up the most-linked pages`;
    default:
      return null;
  }
}

function openKnowledgeDisplay(
  tool: string,
  args: Record<string, unknown>,
  finished: boolean,
): ToolCallDisplay {
  const found = targetPaths(args);
  const first = found[0];
  const subject: string | null =
    found.length > 1
      ? t`${plural(found.length, { one: '# document', other: '# documents' })}`
      : first === undefined
        ? null
        : escapeNameForDisplay(fileNameTitle(first));

  function display(glyph: ToolCallGlyph, text: string, preview = subject): ToolCallDisplay {
    if (finished) return { glyph, text };
    return {
      glyph,
      text: `OpenKnowledge · ${tool}`,
      verbatim: true,
      ...(preview === null ? {} : { preview }),
    };
  }

  switch (tool) {
    case 'write':
      return display(
        'edit',
        subject === null ? t`OpenKnowledge wrote a document` : t`OpenKnowledge wrote to ${subject}`,
      );
    case 'edit':
      return display(
        'edit',
        subject === null ? t`OpenKnowledge edited a document` : t`OpenKnowledge edited ${subject}`,
      );
    case 'delete':
      return display(
        'delete',
        subject === null
          ? t`OpenKnowledge deleted a document`
          : t`OpenKnowledge deleted ${subject}`,
      );
    case 'move': {
      const to = pathsOf(args.to)[0];
      if (subject === null || to === undefined) {
        return display('move', t`OpenKnowledge moved a document`);
      }
      const destination = escapeNameForDisplay(fileNameTitle(to));
      return display(
        'move',
        t`OpenKnowledge moved ${subject} to ${destination}`,
        `${subject} → ${destination}`,
      );
    }
    case 'search': {
      const query = inlineText(args.query);
      return display(
        'search',
        query === null
          ? t`OpenKnowledge searched the knowledge base`
          : t`OpenKnowledge searched for ${query}`,
        query,
      );
    }
    case 'exec': {
      const command = inlineText(args.command);
      return display(
        'execute',
        command === null ? t`OpenKnowledge ran a command` : t`OpenKnowledge ran ${command}`,
        command,
      );
    }
    case 'links': {
      const op = asRecord(args.op);
      const page = linkSubject(op);
      return display(
        'link',
        brainLinksText(op, page) ??
          (subject === null
            ? t`OpenKnowledge looked at the link graph`
            : t`OpenKnowledge looked up links for ${subject}`),
        page ?? subject,
      );
    }
    case 'history':
      return display(
        'history',
        subject === null
          ? t`OpenKnowledge read the edit history`
          : t`OpenKnowledge read the history of ${subject}`,
      );
    case 'skills':
      return display('read', t`OpenKnowledge listed the installed skills`);
    case 'install':
      return display(
        'install',
        subject === null
          ? t`OpenKnowledge installed a skill`
          : t`OpenKnowledge installed ${subject}`,
      );
    case 'import': {
      const source = inlineText(args.skill) ?? inlineText(args.source);
      return display(
        'install',
        source === null ? t`OpenKnowledge imported a skill` : t`OpenKnowledge imported ${source}`,
        source,
      );
    }
    case 'palette':
      return display('read', t`OpenKnowledge looked up the authoring palette`);
    case 'preview_url':
      return display('fetch', t`OpenKnowledge opened the live preview`);
    case 'restore_version':
      return display(
        'restore',
        subject === null
          ? t`OpenKnowledge restored an earlier version`
          : t`OpenKnowledge restored an earlier version of ${subject}`,
      );
    default:
      return display('other', t`OpenKnowledge ran ${tool}`);
  }
}

const KIND_GLYPHS: Record<string, ToolCallGlyph> = {
  read: 'read',
  edit: 'edit',
  delete: 'delete',
  move: 'move',
  search: 'search',
  execute: 'execute',
  think: 'think',
  fetch: 'fetch',
  switch_mode: 'switch_mode',
};

function openKnowledgePurpose(tool: string): string | null {
  switch (tool) {
    case 'exec':
      return t`Reads documents and folders in this brain with read-only shell commands`;
    case 'search':
      return t`Finds documents and files in this brain by title, content, or path`;
    case 'history':
      return t`Reads the version history of a document or skill`;
    case 'links':
      return t`Reads the link graph: what links to what`;
    case 'skills':
      return t`Finds skills and reads what's installed`;
    case 'palette':
      return t`Reads the authoring palette so new documents match the brain's style`;
    case 'preview_url':
      return t`Gets the link that opens this brain or a document in the app`;
    case 'write':
      return t`Creates or replaces a document, folder, skill, or asset`;
    case 'edit':
      return t`Edits a document or skill in place`;
    case 'delete':
      return t`Deletes a document, folder, skill, or asset`;
    case 'move':
      return t`Moves or renames a document, folder, asset, or skill`;
    case 'install':
      return t`Makes a skill available in more places, or removes it from one`;
    case 'import':
      return t`Imports a skill into this brain`;
    case 'restore_version':
      return t`Restores a document or skill to an earlier version`;
    default:
      return null;
  }
}

function kindPurpose(toolKind: string): string | null {
  switch (toolKind) {
    case 'read':
      return t`Reads a file`;
    case 'edit':
      return t`Edits a file`;
    case 'delete':
      return t`Deletes a file`;
    case 'move':
      return t`Moves or renames a file`;
    case 'search':
      return t`Searches files`;
    case 'execute':
      return t`Runs a shell command`;
    case 'fetch':
      return t`Fetches a web page`;
    case 'think':
      return t`Reasons before acting`;
    case 'switch_mode':
      return t`Switches the agent's mode`;
    default:
      return null;
  }
}

function openKnowledgeCall({
  identity,
  rawInput,
}: ToolCallFacts): ReturnType<typeof identifyOpenKnowledgeToolCall> {
  const call = identifyOpenKnowledgeToolCall(identity, rawInput);
  const op = asRecord(call?.args.op);
  return call?.tool === 'skills' && op.kind === 'import' ? { tool: 'import', args: op } : call;
}

export function describeToolPurpose(call: ToolCallFacts): string | null {
  const openKnowledge = openKnowledgeCall(call);
  if (openKnowledge !== null) return openKnowledgePurpose(openKnowledge.tool);
  const mcp = mcpServerTool(call.identity);
  if (mcp !== null) {
    const { server, tool: mcpTool } = mcp;
    return t`${mcpTool} from the ${server} MCP server`;
  }
  return kindPurpose(call.toolKind);
}

const SHELL_PREFIX = /^(?:\/(?:[\w@%+=:,./-]*\/)?)?(?:ba|z)?sh[ \t]+-l?c[ \t]+/;
const SHELL_WORD = /^(?:'[^']*'|"(?:[^"\\$`]|\\.)*"|[\w@%+=:,./\]-])+$/;

function unquoteShellWord(word: string): string {
  return word.replace(
    /'([^']*)'|"((?:[^"\\]|\\.)*)"/g,
    (_quoted, single?: string, double = '') => single ?? double.replace(/\\(["\\$`])/g, '$1'),
  );
}

function shellRepeatsTitle({ toolKind, identity, title, rawInput }: ToolCallFacts): boolean {
  if (toolKind !== 'execute' || identity !== null || title.trim() === '') return false;
  const input = asRecord(rawInput);
  if (input.arguments !== undefined) return false;
  const command = stringField(input, 'command');
  if (command === null) return false;
  const prefix = SHELL_PREFIX.exec(command);
  if (prefix === null) return false;

  const word = command.slice(prefix[0].length);
  return SHELL_WORD.test(word) && (word === title || unquoteShellWord(word) === title);
}

export function reportedPaths({
  locations,
  diffs,
}: Pick<RenderedToolCall, 'locations' | 'diffs'>): string[] {
  const paths = diffs.flatMap((diff) => ('path' in diff ? [diff.path] : []));
  return paths.length ? paths : locations.map(({ path }) => path);
}

function editedFilesText(paths: readonly string[]): string {
  const [first, ...others] = new Set(paths);
  if (first === undefined) return t`Edited files`;
  if (others.length > 0) {
    const count = others.length + 1;
    return plural(count, { one: 'Edited # file', other: 'Edited # files' });
  }
  const fileName = escapeNameForDisplay(first.replace(/^.*[\\/]/s, ''));
  return t`Edited ${fileName}`;
}

export function describeToolCall(
  call: ToolCallFacts & Pick<RenderedToolCall, 'status' | 'locations' | 'diffs'>,
): ToolCallDisplay {
  const openKnowledge = openKnowledgeCall(call);
  if (openKnowledge !== null) {
    const finished = call.status === 'completed' || call.status === 'failed';
    return openKnowledgeDisplay(openKnowledge.tool, openKnowledge.args, finished);
  }
  const isCompletedGenericEdit =
    call.status === 'completed' &&
    call.toolKind === 'edit' &&
    call.identity === null &&
    call.title === 'Editing files';
  const text = isCompletedGenericEdit
    ? editedFilesText(reportedPaths(call))
    : (mcpServerAndTool(call.identity) ?? call.title);
  const value = shellRepeatsTitle(call) ? undefined : argumentValue(call.rawInput);
  const redundant = value !== undefined && text.includes(value);
  return {
    text,
    ...(isCompletedGenericEdit ? {} : { verbatim: true }),
    glyph: KIND_GLYPHS[call.toolKind] ?? 'other',
    ...(value === undefined || redundant ? {} : { preview: ellipsize(value) }),
  };
}
