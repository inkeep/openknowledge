import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';

const LIST_CHANGED_REREADS = 2;

export async function rereadWhenListChanged<T>(read: () => Promise<T>): Promise<T> {
  for (let rereads = 0; ; rereads += 1) {
    try {
      return await read();
    } catch (error) {
      if (classifyPublicApiError(error).status !== 412 || rereads >= LIST_CHANGED_REREADS)
        throw error;
    }
  }
}
