import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';

export interface WorkerSandbox {
  readonly root: string;
  readonly contentDir: string;
  readonly stateRoot: string;
}

export function testRegistryFile(contentDir: string): string {
  return join(contentDir, '.openknowledge', 'local', 'acp-registry.json');
}

export function createWorkerSandbox(prefix: string): WorkerSandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  try {
    const sandbox: WorkerSandbox = {
      root,
      contentDir: join(root, 'content'),
      stateRoot: join(root, 'state'),
    };
    writeFileSync(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
    mkdirSync(sandbox.contentDir);
    mkdirSync(sandbox.stateRoot);
    const registry = testRegistryFile(sandbox.contentDir);
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, JSON.stringify({ agents: [] }));
    return sandbox;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
