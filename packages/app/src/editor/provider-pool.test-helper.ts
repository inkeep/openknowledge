import type { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import {
  type CollaborationLifecycle,
  getCollaborationLifecycle,
} from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { ProviderPool as ProductionProviderPool } from './provider-pool';
import {
  cloudBrainScope,
  installWebStorageInNode,
  localBrainScope,
} from './stored-names.test-helper';

export * from './provider-pool';

type Options = Omit<ConstructorParameters<typeof ProductionProviderPool>[1], 'session'> & {
  session?: CollaborationSession;
  lifecycle?: CollaborationLifecycle;
  liveness?: CollaborationLiveness;
};

export class ProviderPool extends ProductionProviderPool {
  private readonly ownsFixtureSession: boolean;
  private openedPages: ReadonlySet<string> | null;

  constructor(maxSize: number, url: string, options: Options = {}) {
    const { lifecycle, liveness, session: fixtureSession, ...poolOptions } = options;
    const storageScope =
      'storageScope' in poolOptions
        ? poolOptions.storageScope
        : poolOptions.accountId === undefined
          ? localBrainScope()
          : cloudBrainScope(poolOptions.accountId);
    if (storageScope !== undefined) installWebStorageInNode();
    const session =
      fixtureSession ??
      new CollaborationSession(url, lifecycle ?? getCollaborationLifecycle(), { liveness });
    super(maxSize, {
      hiddenPagesStayConnected: poolOptions.accountId === undefined,
      ...poolOptions,
      storageScope,
      session,
    });
    this.ownsFixtureSession = fixtureSession === undefined;
    this.openedPages = poolOptions.accountId === undefined ? null : new Set();
  }

  override open(documentPath: string, backgroundOnly = false, listedDocumentId?: string) {
    const entry = super.open(documentPath, backgroundOnly, listedDocumentId);
    if (entry !== null && !backgroundOnly && this.openedPages !== null) {
      this.openedPages = new Set([...this.openedPages, documentPath]);
      super.setActivityPaths(this.openedPages);
    }
    return entry;
  }

  override setActivityPaths(names: ReadonlySet<string>): boolean {
    this.openedPages = null;
    return super.setActivityPaths(names);
  }

  override dispose(): void {
    super.dispose();
    if (this.ownsFixtureSession) this.session.dispose();
  }

  isTakingOver(documentPath: string): boolean {
    return this.isTakingOverInBackground(documentPath);
  }
}
