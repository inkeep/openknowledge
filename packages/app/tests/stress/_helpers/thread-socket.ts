import { BRAIN_ID_QUERY_PARAM } from '@inkeep/openknowledge-core/public-api';

export const NAMED_THREAD_SOCKET_URL = new RegExp(
  String.raw`/collab/thread\?${RegExp.escape(BRAIN_ID_QUERY_PARAM)}=[^&#]+$`,
);
