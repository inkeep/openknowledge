import { APP_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import {
  type CloudBrainId,
  type CloudServer,
  parseCloudBrainId,
} from '@inkeep/openknowledge-core/names';
import { z } from 'zod';
import { localItem } from './browser-storage/web-storage';
import type { CloudBrainRef } from './data/clients/clients';
import { type OfflineBootstrapSnapshot, readOfflineBootstrapFor } from './offline-bootstrap';
import { pageAccountId } from './page-account';

const RouteBrainSchema = z.object({
  brainId: z.string(),
  workspaceId: z.string(),
  accountId: z.string(),
});

const StoredRoutesSchema = z.record(z.string(), z.unknown());

type OfflineRoutes = Record<string, z.output<typeof RouteBrainSchema>>;

export interface RouteBrainEntry {
  readonly brainPath: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly brainId: CloudBrainId;
}

export interface OfflineRouteEntry {
  readonly brain: CloudBrainRef;
  readonly name: string;
  readonly bootstrap: OfflineBootstrapSnapshot;
}

function routesItem() {
  return localItem(APP_BASES_REMOVED_AT_SIGN_OUT.offlineRoutes, {
    per: 'app',
    because:
      'a page that shows a saved Cloud brain before Cloud has answered knows only its address or its ID, and finds here which brain, address and account belong together; it holds identifiers only and goes at every sign-out',
  });
}

function storedRoutes(): Record<string, unknown> {
  const raw = routesItem()?.read() ?? null;
  if (raw === null) return {};
  try {
    const stored = StoredRoutesSchema.safeParse(JSON.parse(raw));
    return stored.success ? stored.data : {};
  } catch {
    return {};
  }
}

function readRoutes(): OfflineRoutes {
  return Object.fromEntries(
    Object.entries(storedRoutes()).flatMap(([brainPath, route]) => {
      const readable = RouteBrainSchema.safeParse(route);
      return readable.success ? [[brainPath, readable.data] as const] : [];
    }),
  );
}

function writeRoutes(routes: Record<string, unknown>): boolean {
  return routesItem()?.write(JSON.stringify(routes)) !== false;
}

function leadsTo(route: unknown, brainId: string, accountId: string): boolean {
  const { data } = RouteBrainSchema.safeParse(route);
  return data?.brainId === brainId && data.accountId === accountId;
}

export function rememberRouteBrain(brainPath: string, brain: CloudBrainRef): void {
  const { accountId } = brain.account;
  const others = Object.entries(storedRoutes()).filter(
    ([path, route]) => path === brainPath || !leadsTo(route, brain.brainId, accountId),
  );
  const routes = {
    ...Object.fromEntries(others),
    [brainPath]: { brainId: brain.brainId, workspaceId: brain.workspaceId, accountId },
  };
  if (!writeRoutes(routes))
    console.warn('[offline] could not remember which brain this address opened');
}

export function forgetRouteBrain(brainPath: string): void {
  const routes = storedRoutes();
  if (!Object.hasOwn(routes, brainPath)) return;
  const forgotten = RouteBrainSchema.safeParse(routes[brainPath]).data;
  keepRoutes(
    routes,
    (path, route) =>
      path !== brainPath &&
      (forgotten === undefined || !leadsTo(route, forgotten.brainId, forgotten.accountId)),
  );
}

export function forgetRoutesOfBrain(brainId: CloudBrainId, accountId: string): void {
  keepRoutes(storedRoutes(), (_path, route) => !leadsTo(route, brainId, accountId));
}

function keepRoutes(
  routes: Record<string, unknown>,
  keeps: (brainPath: string, route: unknown) => boolean,
): void {
  const kept = Object.entries(routes).filter(([path, route]) => keeps(path, route));
  if (!writeRoutes(Object.fromEntries(kept)))
    console.warn('[offline] could not forget which brain this address opened');
}

export function readRouteBrains(): readonly RouteBrainEntry[] {
  return Object.entries(readRoutes()).flatMap(([brainPath, route]) => {
    const brainId = parseCloudBrainId(route.brainId);
    return brainId === undefined
      ? []
      : [
          {
            brainPath,
            accountId: route.accountId,
            workspaceId: route.workspaceId,
            brainId,
          },
        ];
  });
}

export function readRouteBrain(brainPath: string, server: CloudServer): CloudBrainRef | null {
  const routes = readRoutes();
  const route = Object.hasOwn(routes, brainPath) ? routes[brainPath] : undefined;
  const brainId = route === undefined ? undefined : parseCloudBrainId(route.brainId);
  if (route === undefined || brainId === undefined) return null;
  const boundAccount = pageAccountId();
  if (boundAccount !== null && boundAccount !== route.accountId) return null;
  return {
    host: 'cloud',
    account: { server, accountId: route.accountId },
    workspaceId: route.workspaceId,
    brainId,
  };
}

export function offlineRouteEntry(
  brainPath: string,
  server: CloudServer,
): OfflineRouteEntry | null {
  const brain = readRouteBrain(brainPath, server);
  if (brain === null) return null;
  const snapshot = readOfflineBootstrapFor(brain);
  if (snapshot === null) return null;
  const { projectName: brainName } = snapshot.config;
  return { brain, name: typeof brainName === 'string' ? brainName : '', bootstrap: snapshot };
}
