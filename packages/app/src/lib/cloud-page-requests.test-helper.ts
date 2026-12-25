import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { assert, onTestFinished, vi } from 'vitest';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { connectPublicApi } from '@/lib/public-api-client';

interface SentRequest {
  readonly request: string;
  readonly account: string | null;
}

export async function openCloudPage(path: string, answer: (request: string) => unknown) {
  startPageSessionAfresh();
  onTestFinished(() => {
    vi.unstubAllGlobals();
    startPageSessionAfresh();
  });
  const sent: SentRequest[] = [];
  const network: typeof fetch = async (input, init) => {
    const { method, url, headers } = new Request(input, init);
    const request = `${method} ${new URL(url).pathname}`;
    sent.push({ request, account: headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId) });
    return Response.json(answer(request));
  };
  const location = new URL(path, 'https://cloud.example.test');
  vi.stubGlobal('window', Object.assign(new EventTarget(), { Event, location, fetch: network }));
  installClientFetchWrapper();
  const api = await connectPublicApi({ validation: 'except-outputs' });
  assert(api !== undefined);
  return { api, sent };
}
