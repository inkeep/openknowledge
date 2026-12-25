import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import type { SkillPreview } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { onTestFinished, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  type AnswerAt,
  type CloudOperation,
  routeFor,
  type StandInHandler,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { type DeviceSkill, deviceSkill } from '@/lib/device-skills.test-helper';

export const STAND_IN_BRAIN_ID = '0195ca00-0000-7000-8000-000000000009';
export const STAND_IN_FOLDER_ID = generateResourceId('folder');

type PageOperation = Extract<CloudOperation, `brains.${string}` | `skillRegistry.${string}`>;

interface BrainStandInRequest {
  readonly operation: string;
  readonly url: URL;
  readonly body: unknown;
}

export interface BrainStandIn {
  readonly requests: readonly BrainStandInRequest[];
  sent(operation: PageOperation): readonly BrainStandInRequest[];
  answer<Operation extends PageOperation>(
    operation: Operation,
    handler: StandInHandler<AnswerAt<PublicApiClient, Operation>>,
  ): void;
  answerSkills(skills: readonly DeviceSkill[], etag?: string): void;
  serveFile(path: string, bytes: BodyInit): void;
}

export function refuse(...refusal: Parameters<typeof publicApiErrorEnvelope>): Response {
  const { body, status, headers } = publicApiErrorEnvelope(...refusal);
  return new Response(body, { status, headers });
}

export { deviceSkill as brainSkill };

export function skillRecord(row: SkillsListEntry): DeviceSkill {
  const { name, description, path, hosts, symlinkedHosts, filePaths, origin, plugin } = row;
  return deviceSkill(name, {
    description: description ?? null,
    path,
    hosts,
    symlinkedHosts: symlinkedHosts ?? [],
    filePaths: filePaths ?? [],
    managed: row.managed === true,
    modified: row.modified === true,
    revertable: row.revertable === true,
    unservableReason: (row.unservableReason?.replaceAll('-', '_') ??
      null) as DeviceSkill['unservableReason'],
    origin: origin === undefined ? null : { ...origin, marketplaceUrl: null },
    plugin: plugin ?? null,
  });
}

export function folderRecord(path: string): AnswerAt<PublicApiClient, 'brains.folders.lookup'> {
  return {
    kind: 'folder',
    id: STAND_IN_FOLDER_ID,
    brainId: STAND_IN_BRAIN_ID,
    path,
    hasChildren: true,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  };
}

export function skillsPage(
  items: readonly DeviceSkill[],
  etag: string | null = null,
): AnswerAt<PublicApiClient, 'brains.skills.list'> {
  return { items: [...items], nextCursor: null, etag, hostAliases: {} };
}

export function registryListing({
  name,
  description,
  skillMd,
  files,
}: Pick<SkillPreview, 'name' | 'description' | 'skillMd' | 'files'>): AnswerAt<
  PublicApiClient,
  'skillRegistry.get'
> {
  return {
    title: name,
    description,
    image: null,
    listingUrl: null,
    files: [
      { path: 'SKILL.md', text: skillMd },
      ...files.map(({ relPath, content }) => ({ path: relPath, text: content })),
    ],
  };
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

export async function settleRequests(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await nextTask();
}

const PAGE = 'http://localhost';

function untilAborted<T>(signal: AbortSignal | null | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return Promise.race([work, promise]);
}

export function serveBrain(skills: readonly DeviceSkill[] = []): BrainStandIn {
  const handlers = new Map<string, StandInHandler<unknown>>();
  const requests: BrainStandInRequest[] = [];
  if (typeof window === 'undefined')
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), {
        location: { origin: PAGE, protocol: 'http:', pathname: '/' },
      }),
    );
  setBrowserBrainId(STAND_IN_BRAIN_ID);
  onTestFinished(async () => {
    await vi.dynamicImportSettled();
    await settleRequests();
    setBrowserBrainId(null);
    queryClient.clear();
    vi.unstubAllGlobals();
  });
  const respond = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const target = input instanceof Request ? input : new URL(String(input), PAGE);
    const request = new Request(target, { ...init, signal: null });
    const url = new URL(request.url);
    const route = routeFor(request.method, url.pathname.replace(/^.*?(?=\/v1\/)/u, ''));
    const operation = route?.key.replace(/^cloud:/u, '') ?? `${request.method} ${url.pathname}`;
    const text = await request.clone().text();
    requests.push({ operation, url, body: text === '' ? undefined : JSON.parse(text) });
    const handler = handlers.get(operation);
    if (handler === undefined) return refuse('NOT_FOUND', `${operation} is not in this fixture`);
    const answer = await handler(request);
    return answer instanceof Response
      ? answer
      : Response.json(answer, { status: route?.successStatus });
  };
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    untilAborted(init?.signal, respond(input, init)),
  );
  const standIn: BrainStandIn = {
    requests,
    sent: (operation) => requests.filter((request) => request.operation === operation),
    answer: (operation, handler) => {
      handlers.set(operation, handler);
    },
    serveFile: (path, bytes) => {
      const pathname = new URL(path.split('/').map(encodeURIComponent).join('/'), `${PAGE}/`)
        .pathname;
      handlers.set(`GET ${pathname}`, () => new Response(bytes));
    },
    answerSkills: (listed, etag) => {
      standIn.answer('brains.skills.list', () => skillsPage(listed, etag));
      standIn.answer('brains.skills.get', (request) => {
        const name = decodeURIComponent(new URL(request.url).pathname.split('/').at(-1) ?? '');
        return (
          listed.find((skill) => skill.name === name) ?? refuse('NOT_FOUND', 'Skill not found.')
        );
      });
    },
  };
  standIn.answerSkills(skills);
  standIn.answer('brains.folders.lookup', (request) =>
    folderRecord(new URL(request.url).searchParams.get('path') ?? ''),
  );
  return standIn;
}
