import { pageEvent } from './page-event';

export interface CreateFileRequest {
  initialDir?: string;
  kind?: 'file' | 'folder';
}

const createTopLevelFile = pageEvent<CreateFileRequest>('openknowledge:create-top-level-file');

export function emitCreateTopLevelFile(request: CreateFileRequest = {}): void {
  createTopLevelFile.emit(request);
}

export const subscribeToCreateTopLevelFile = createTopLevelFile.subscribe;

export interface CreateUntitledFileRequest {
  readonly paneId: string;
}

export const { emit: emitCreateUntitledFile, subscribe: subscribeToCreateUntitledFile } =
  pageEvent<CreateUntitledFileRequest>('openknowledge:create-untitled-file');
