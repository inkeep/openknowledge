import { CLOUD_DOWNLOAD_PAGE_PATH } from '@/lib/download-links';
import { resolveTargetFromParams } from '@/lib/download-targets';
import { ISOLATED } from '@/lib/site';
import { attribution, captureServerEvent, isPrefetchRequest, resolveDistinctId } from '@/lib/track';

export const dynamic = 'force-dynamic';

const SAFE_UTM_CONTENT = /^[a-z0-9-]{1,64}$/;

function downloadPageLocation(params: URLSearchParams): string {
  const utmContent = params.get('utm_content');
  if (utmContent && SAFE_UTM_CONTENT.test(utmContent)) {
    return `${CLOUD_DOWNLOAD_PAGE_PATH}?utm_content=${utmContent}`;
  }
  return CLOUD_DOWNLOAD_PAGE_PATH;
}

export function GET(request: Request): Response {
  if (ISOLATED) return new Response(null, { status: 404 });
  const params = new URL(request.url).searchParams;
  const target = params.has('os') ? resolveTargetFromParams(params) : null;

  if (target && !isPrefetchRequest(request)) {
    captureServerEvent({
      event: 'dmg_downloaded',
      distinctId: resolveDistinctId(request),
      properties: {
        channel: 'stable',
        os: target.os,
        arch: target.arch,
        format: target.format,
        ...attribution(request),
      },
    });
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: target ? (target.newPersonUrl ?? target.assetUrl) : downloadPageLocation(params),
      'cache-control': 'no-store',
    },
  });
}
