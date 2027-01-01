import { type ErrorName, isPublicApiAnswerObject } from '@inkeep/openknowledge-core/public-api';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { brainToolDefinitions } from '../definitions.ts';
import type { HandWrittenRunner } from '../generated/extras/types.ts';
import { chosenExtra, type FederatedApiTool, generatedTool } from '../generated/tools/assemble.ts';
import { chosenApiOperation } from '../generated/tools/operations.ts';
import { qualifiedName } from '../shared/brain.ts';
import { toolErrorSchema } from '../shared/schemas.ts';
import type { SkillsHintRequest } from '../shared/skills-hint.ts';
import { toolResult } from '../shared/tool-result.ts';
import { fillRelayedBrainAnswer } from './answers.ts';
import { runBrainsDelete } from './brain-delete.ts';
import { FederatedBrainError } from './errors.ts';
import { runBrainsFolderSync } from './folder-sync-ops.ts';
import { cancelledBeforeSending, nothingRan } from './forward.ts';
import { runBrainsCreateLocal } from './local-brain-create.ts';
import { projectCallFailed, brainsUnavailable as relayedBrainsUnavailable } from './relay.ts';
import type { RememberedVersions } from './remembered-versions.ts';
import { resolveFederated } from './resolve.ts';
import type {
  FederatedBrain,
  FederatedBrainPage,
  FederatedBrains,
  FederatedRelay,
  ForwardedToolCall,
} from './types.ts';

const CATALOG_PAGE_SIZE = 500;

function brainsUnavailable(error: unknown) {
  if (error instanceof FederatedBrainError) return toolResult({ error: error.detail });
  return relayedBrainsUnavailable(error);
}

export function isReadOnlyTool(tool: string, args: Record<string, unknown>): boolean {
  const generated = generatedTool(tool);
  const operation = generated === undefined ? undefined : chosenApiOperation(generated, args);
  if (operation !== undefined) return operation.read;
  return (
    brainToolDefinitions().find((definition) => definition.name === tool)?.config.annotations
      .readOnlyHint === true
  );
}

export async function listBrainsCall(
  projects: FederatedBrains,
  args: Record<string, unknown>,
  relayed?: () => Promise<CallToolResult | undefined>,
  relay?: FederatedRelay,
): Promise<CallToolResult> {
  const relayedList = await relayed?.();
  if (relayedList) return relayedList;
  if (relay?.withFallback) return relay.withFallback((owned) => listBrainsCall(owned, args));
  const op = args.op;
  const cursor =
    typeof op === 'object' && op !== null && 'cursor' in op && typeof op.cursor === 'string'
      ? op.cursor
      : undefined;
  if (typeof args.brain !== 'string') return listFederatedBrains(projects, cursor);
  let resolved: Awaited<ReturnType<typeof resolveFederated>>;
  try {
    resolved = await resolveFederated(projects, args.brain, { fresh: false });
  } catch (error) {
    return brainsUnavailable(error);
  }
  if (!resolved.ok) return toolResult({ error: resolved.error });
  const pinned = resolved.project;
  return listFederatedBrains({ ...projects, current: async () => pinned }, cursor);
}

type CatalogPart = 'local' | 'cloud' | 'all';
type CatalogPosition = readonly [qualifiedName: string, id: string];

const catalogPosition = (brain: FederatedBrain): CatalogPosition => [
  qualifiedName(brain),
  brain.projectId ?? brain.id,
];

const compareCatalogPositions = (a: CatalogPosition, b: CatalogPosition) =>
  a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]);

function positionOfCursor(part: CatalogPart, cursor: string): CatalogPosition {
  const [cursorPart, name, ...id] = cursor.split(':');
  if (cursorPart !== part || !name || id.length === 0)
    throw new FederatedBrainError({
      code: 'invalid-request',
      message: 'The cursor is invalid. List again without a cursor.',
      retryable: false,
    });
  return [name, id.join(':')];
}

export function localCatalogPage(
  brains: readonly FederatedBrain[],
  cursor?: string,
  part: CatalogPart = 'all',
) {
  const sorted = brains.toSorted((a, b) =>
    compareCatalogPositions(catalogPosition(a), catalogPosition(b)),
  );
  const after =
    cursor === undefined || cursor === 'cloud' ? undefined : positionOfCursor(part, cursor);
  const rest =
    after === undefined
      ? sorted
      : sorted.filter((brain) => compareCatalogPositions(catalogPosition(brain), after) > 0);
  const projects = rest.slice(0, CATALOG_PAGE_SIZE);
  const nextCursor =
    projects.length < rest.length
      ? [part, ...catalogPosition(projects[projects.length - 1])].join(':')
      : part === 'local'
        ? 'cloud'
        : null;
  return { projects, nextCursor };
}

export async function listFederatedBrains(projects: FederatedBrains, cursor?: string) {
  try {
    const pinned = await projects.current?.().catch(() => undefined);
    const page: FederatedBrainPage = projects.page
      ? await projects.page(true, cursor)
      : {
          ...localCatalogPage(await projects.list({ fresh: true }), cursor),
          unread: projects.complete?.() === false,
        };
    const { projects: entries, nextCursor } = page;
    const brains = entries
      .map((project) => ({
        id: project.projectId ?? project.id,
        name: project.name,
        ...(project.workspaceStanding === undefined
          ? {}
          : { workspaceStanding: project.workspaceStanding }),
        displayName: project.displayName ?? project.name,
        ...(project.description ? { description: project.description } : {}),
        qualifiedName: qualifiedName(project),
        ...(project.url === undefined ? {} : { url: project.url }),
        ...(project.id === pinned?.id ? { pinned: true as const } : {}),
        ...(project.id === pinned?.id && pinned.folder ? { folder: pinned.folder } : {}),
      }))
      .sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));
    const notices = projects.notices?.() ?? [];
    return toolResult({
      brains,
      complete: nextCursor === null && page.unread !== true,
      nextCursor,
      ...(notices.length > 0 ? { notices: [...notices] } : {}),
    });
  } catch (error) {
    return brainsUnavailable(error);
  }
}

const runBrainsList: HandWrittenRunner = (args, { projects, signal, relay, client }) =>
  listBrainsCall(
    projects,
    args,
    async () =>
      relay?.call({
        tool: 'brains',
        arguments: args,
        client,
        readOnly: true,
        signal,
      }),
    relay,
  );

const runners = {
  list: runBrainsList,
  createLocal: runBrainsCreateLocal,
  folderSync: runBrainsFolderSync,
  delete: runBrainsDelete,
};

export function boundExtraRunner(tool: FederatedApiTool, args: Record<string, unknown>) {
  return chosenExtra(tool, args)?.bind?.(runners);
}

export async function dispatchFederatedTool(
  projects: FederatedBrains,
  call: Omit<ForwardedToolCall, 'readOnly' | 'skillsHint'> & { readonly readOnly?: boolean },
  skillsHintFor?: (project: FederatedBrain) => Promise<SkillsHintRequest>,
  rememberedVersions?: RememberedVersions,
  allowRemembered = true,
): Promise<CallToolResult> {
  const tool = generatedTool(call.tool);
  const run = tool && boundExtraRunner(tool, call.arguments);
  if (run) return run(call.arguments, { projects, signal: call.signal });
  const selector = typeof call.arguments.brain === 'string' ? call.arguments.brain : undefined;
  const readOnly = call.readOnly ?? isReadOnlyTool(call.tool, call.arguments);
  let resolved: Awaited<ReturnType<typeof resolveFederated>>;
  try {
    resolved = await resolveFederated(projects, selector, {
      fresh: !readOnly,
      allowRemembered: allowRemembered && (readOnly || call.tool === 'exec'),
    });
  } catch (error) {
    return nothingRan(call.tool, brainsUnavailable(error));
  }
  if (!resolved.ok) {
    const { error } = resolved;
    const about = (projects.notices?.(selector) ?? []).filter(
      (notice) => !error.message.includes(notice),
    );
    const message = [error.message, ...about].join(' ');
    return withNotices(
      nothingRan(call.tool, toolResult({ error: { ...error, message } })),
      projects,
      undefined,
      message,
    );
  }
  const project = resolved.project;
  const session = call.identity?.connectionId;
  const { command } = call.arguments;
  const agent =
    call.tool === 'exec' && session !== undefined
      ? { session, brainId: project.projectId ?? project.id }
      : undefined;
  const shownVersions =
    rememberedVersions === undefined
      ? call.shownVersions
      : agent && typeof command === 'string'
        ? rememberedVersions.toldTo(agent, command)
        : undefined;
  const result = await Promise.resolve(skillsHintFor?.(project))
    .then((skillsHint) =>
      call.signal.aborted
        ? cancelledBeforeSending(call.tool)
        : projects.call(project, {
            tool: call.tool,
            readOnly,
            arguments: { ...call.arguments, brain: qualifiedName(project) },
            client: call.client,
            identity: call.identity,
            ...(skillsHint && { skillsHint }),
            ...(shownVersions && { shownVersions }),
            signal: call.signal,
          }),
    )
    .catch((error: unknown) => projectCallFailed(call.tool, error, readOnly, call.signal));
  if (project.remembered && refusedAsUnknown(result))
    return dispatchFederatedTool(projects, call, skillsHintFor, rememberedVersions, false);
  if (agent) rememberedVersions?.remember(agent, result);
  return withNotices(fillRelayedBrainAnswer(call.tool, result, call.arguments), projects, project);
}

function refusedAsUnknown(result: CallToolResult): boolean {
  const answer = result.structuredContent;
  return (
    isPublicApiAnswerObject(answer) &&
    toolErrorSchema.safeParse(answer.error).data?.code === ('unknown-brain' satisfies ErrorName)
  );
}

function withNotices(
  result: CallToolResult,
  projects: FederatedBrains,
  target: FederatedBrain | undefined,
  said = '',
): CallToolResult {
  const notices = (projects.takeNotices?.(target) ?? []).filter((notice) => !said.includes(notice));
  return notices.length > 0
    ? { ...result, content: [...result.content, { type: 'text', text: notices.join(' ') }] }
    : result;
}
