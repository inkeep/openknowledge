import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  BrainActionPermission,
  DocumentPermission,
} from '@inkeep/openknowledge-core/public-api';
import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api/brain-action-denied';

export class MissingBrainActionAuthorityError extends Error {
  constructor() {
    super('Bound project mutation is missing action authority');
    this.name = 'MissingProjectActionAuthorityError';
  }
}

export interface BrainActionAuthority {
  assertCurrent(): void;
  readonly renew?: () => Promise<void>;
}

export interface BrainPermissionAccess {
  readonly permission?: never;
  require(permission: BrainActionPermission): Promise<BrainActionAuthority>;
  readonly confirm?: () => Promise<void>;
}

export interface BrainActionAccess {
  readonly permission: BrainActionPermission;
  require(): Promise<BrainActionAuthority>;
  requireView(): Promise<BrainActionAuthority>;
  readonly confirm?: () => Promise<void>;
}

export interface DocumentActionAuthority extends BrainActionAuthority {
  readonly documentId: string;
}

export interface DocumentActionAccess {
  assertAvailable?(): void;
  assertRequestCurrent(): void | Promise<void>;
  requireDocument(
    documentId: string,
    permission: DocumentPermission,
  ): Promise<DocumentActionAuthority>;
}

export type DocumentRequestAccess =
  | { readonly scope: 'project'; readonly documentAccess?: DocumentActionAccess }
  | {
      readonly scope: 'documents';
      readonly documentAccess: DocumentActionAccess;
      readonly grantedDocumentIds: ReadonlySet<string>;
    };

const boundActionRequests = new AsyncLocalStorage<boolean>();

export function recordBrainActionAuthority(acquired: BrainActionAuthority | undefined): {
  readonly authority: BrainActionAuthority | undefined;
  isRefusal(error: unknown): boolean;
} {
  let refusal: { readonly error: unknown } | undefined;
  const refused = (error: unknown): never => {
    refusal = { error };
    throw error;
  };
  const renew = acquired?.renew;
  return {
    authority: acquired && {
      assertCurrent() {
        try {
          acquired.assertCurrent();
        } catch (error) {
          refused(error);
        }
      },
      ...(renew && { renew: () => renew().catch(refused) }),
    },
    isRefusal: (error) => refusal !== undefined && refusal.error === error,
  };
}

export async function holdBrainAction(
  access: BrainActionAccess | undefined,
): Promise<BrainActionAuthority | undefined> {
  if (access === undefined) return undefined;
  let held = await access.require();
  return {
    assertCurrent: () => held.assertCurrent(),
    renew: async () => {
      held = await access.require();
    },
  };
}

function lapsed(error: unknown): boolean {
  if (error instanceof BrainActionDeniedError)
    return error.reason === 'stale' || error.reason === 'superseded';
  return error instanceof Error && lapsed(error.cause);
}

export async function withActionRenewal<T>(
  authority: BrainActionAuthority | undefined,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (authority?.renew === undefined || !lapsed(error)) throw error;
    await authority.renew();
    return write();
  }
}

export function withBrainActionScope<T>(
  access: BrainPermissionAccess | BrainActionAccess | DocumentActionAccess | undefined,
  run: () => T,
): T {
  return access ? boundActionRequests.run(true, run) : run();
}

export function withAssetRenameCompensation<T>(run: () => T): T {
  return boundActionRequests.run(false, run);
}

export function withSkillCopySync<T>(run: () => T): T {
  return boundActionRequests.run(false, run);
}

export function withFolderSyncOperationBookkeeping<T>(run: () => T): T {
  return boundActionRequests.run(false, run);
}

export function withFileSystemIntake<T>(run: () => T): T {
  return boundActionRequests.run(false, run);
}

export function assertBrainMutationAuthority(authority: BrainActionAuthority | undefined): void {
  if (boundActionRequests.getStore() && !authority) {
    throw new MissingBrainActionAuthorityError();
  }
  authority?.assertCurrent();
}

export function bindBrainActionMethods<T extends object>(access: BrainActionAccess, methods: T): T {
  return new Proxy(methods, {
    get(target, key, receiver) {
      const method: unknown = Reflect.get(target, key, receiver);
      return typeof method === 'function'
        ? (...args: unknown[]) =>
            withBrainActionScope(access, () => Reflect.apply(method, target, args))
        : method;
    },
  });
}
