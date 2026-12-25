import {
  correctionPickerHref,
  type DownloadTarget,
  resolveTargetFromParams,
} from '@/lib/download-targets';
import { ISOLATED } from '@/lib/site';
import { attribution, captureServerEvent, isPrefetchRequest, resolveDistinctId } from '@/lib/track';

export const dynamic = 'force-dynamic';

const DOWNLOAD_PAGE_BUTTON = 'landing-download-page';

function installerUrl({ assetUrl, newPersonUrl }: DownloadTarget, button: string | null): string {
  const mayBeUpdatingByHand = button === null || button === DOWNLOAD_PAGE_BUTTON;
  return mayBeUpdatingByHand ? assetUrl : (newPersonUrl ?? assetUrl);
}

export function GET(request: Request): Response {
  if (ISOLATED) return new Response(null, { status: 404 });
  const params = new URL(request.url).searchParams;
  const target = resolveTargetFromParams(params);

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
      location: target
        ? installerUrl(target, params.get('utm_content'))
        : correctionPickerHref(params),
      'cache-control': 'no-store',
    },
  });
}
