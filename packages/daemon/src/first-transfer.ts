import {
  type CloudFolderTransfer,
  type CloudFolderTransferDirection,
  cloudFolderStuckStanding,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { cloudNameFold } from './asset-model.ts';
import type { DaemonEvent } from './events.ts';

export interface TransferFiles {
  readonly documents: Iterable<string>;
  readonly assets: Iterable<string>;
}

type TransferKind = keyof TransferFiles;

interface WaitingFile {
  readonly relPath: string;
  readonly kind: TransferKind;
  readonly side: 'folder' | 'cloud';
}

type ListedFile = Pick<WaitingFile, 'relPath' | 'kind'>;

function filesByName(files: TransferFiles): Map<string, ListedFile> {
  const named = new Map<string, ListedFile>();
  for (const relPath of files.assets)
    named.set(cloudNameFold(relPath), { relPath, kind: 'assets' });
  for (const relPath of files.documents)
    named.set(cloudNameFold(relPath), { relPath, kind: 'documents' });
  return named;
}

function directionOf(waiting: Iterable<WaitingFile>): CloudFolderTransferDirection {
  const sides = new Set([...waiting].map(({ side }) => side));
  if (sides.size !== 1) return 'both';
  return sides.has('folder') ? 'upload' : 'download';
}

export class FirstTransfer {
  readonly #waiting = new Map<string, WaitingFile>();
  readonly #done: Record<TransferKind, number> = { documents: 0, assets: 0 };
  readonly #totals: Record<TransferKind, number> = { documents: 0, assets: 0 };
  readonly #direction: CloudFolderTransferDirection;

  constructor(folder: TransferFiles, cloud: TransferFiles) {
    const inFolder = filesByName(folder);
    const inCloud = filesByName(cloud);
    for (const [name, file] of inFolder) {
      this.#totals[file.kind]++;
      if (inCloud.has(name)) this.#done[file.kind]++;
      else this.#waiting.set(name, { ...file, side: 'folder' });
    }
    for (const [name, file] of inCloud) {
      if (inFolder.has(name)) continue;
      this.#totals[file.kind]++;
      this.#waiting.set(name, { ...file, side: 'cloud' });
    }
    this.#direction = directionOf(this.#waiting.values());
  }

  get counts(): CloudFolderTransfer {
    return {
      direction: this.#direction,
      documents: { done: this.#done.documents, total: this.#totals.documents },
      assets: { done: this.#done.assets, total: this.#totals.assets },
    };
  }

  arrived(relPath: string): boolean {
    return this.#arrive(cloudNameFold(relPath));
  }

  heldBack(relPath: string): boolean {
    return this.#leave(cloudNameFold(relPath));
  }

  listed(cloud: TransferFiles, complete: boolean, inFolder: (relPath: string) => boolean): boolean {
    const inCloud = filesByName(cloud);
    let changed = false;
    for (const [name, { relPath, side }] of this.#waiting) {
      if (side === 'folder') {
        if (inCloud.has(name)) changed = this.#arrive(name);
        else if (!inFolder(relPath)) changed = this.#leave(name);
      } else if (complete && !inCloud.has(name)) changed = this.#leave(name);
    }
    return changed;
  }

  observe(event: DaemonEvent): boolean {
    switch (event.kind) {
      case 'acked':
      case 'materialized':
      case 'upload-settled':
        return this.arrived(event.relPath);
      case 'upload-created':
        return event.deduped && this.arrived(event.relPath);
      case 'upload-status':
        return (
          (event.status.kind === 'held' || event.status.kind === 'gone') &&
          this.heldBack(event.relPath)
        );
      case 'doc-stuck':
        return cloudFolderStuckStanding(event) !== 'retrying' && this.heldBack(event.relPath);
      case 'deleted':
        return this.heldBack(event.relPath);
      case 'renamed':
        this.#move(event.from, event.to);
        return false;
      default:
        return false;
    }
  }

  #arrive(name: string): boolean {
    const file = this.#waiting.get(name);
    if (file === undefined) return false;
    this.#waiting.delete(name);
    this.#done[file.kind]++;
    return true;
  }

  #leave(name: string): boolean {
    const file = this.#waiting.get(name);
    if (file === undefined) return false;
    this.#waiting.delete(name);
    this.#totals[file.kind]--;
    return true;
  }

  #move(from: string, to: string): void {
    const file = this.#waiting.get(cloudNameFold(from));
    if (file === undefined) return;
    this.#waiting.delete(cloudNameFold(from));
    this.#waiting.set(cloudNameFold(to), { ...file, relPath: to });
  }
}
