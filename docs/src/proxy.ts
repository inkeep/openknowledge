import { type NextRequest, NextResponse } from 'next/server';
import { markdownRewrite } from './lib/accept-negotiation';
import { markdownHandlerForPage } from './lib/markdown-routes';
import { applyPublicHtmlPolicy, hasMarkdownTwin } from './lib/static-script-policy';

const CANONICAL_HOST = 'openknowledge.com';
const CANONICAL_ORIGIN = `https://${CANONICAL_HOST}`;
const DIRECT_PATH = /^\/(?:api|html-preview|ingest|llms\.mdx|og|updates|_next|_vercel)(?:\/|$)/;
const DIRECT_DOWNLOAD = /^\/download\/(?:stable|beta|cloud)\/?$/;
const STATIC_FILE =
  /\.(?:xml|txt|json|svg|png|jpe?g|gif|webp|avif|ico|pdf|woff2?|css|m?js|map|mp4|webm)\/?$/i;

function isDocumentRequest(request: NextRequest): boolean {
  return (
    (request.method === 'GET' || request.method === 'HEAD') && request.headers.get('rsc') !== '1'
  );
}

export function proxy(request: NextRequest): NextResponse {
  const host = (request.headers.get('host') ?? request.nextUrl.host).split(':')[0].toLowerCase();
  const pathname = request.nextUrl.pathname;

  if (pathname.startsWith('/.well-known/')) {
    return NextResponse.next();
  }

  const legacyHost = host === 'openknowledge.ai' || host === 'www.openknowledge.ai';
  const canonicalizeWww = host === 'www.openknowledge.com';
  if (
    (pathname === '/continue' || pathname === '/continue/') &&
    isDocumentRequest(request) &&
    (legacyHost || request.nextUrl.search || pathname === '/continue/')
  ) {
    const url = new URL('/continue', legacyHost ? CANONICAL_ORIGIN : request.nextUrl.origin);
    if (canonicalizeWww) url.hostname = CANONICAL_HOST;
    return NextResponse.redirect(url, {
      status: 307,
      headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
    });
  }

  const resource = DIRECT_PATH.test(pathname) || STATIC_FILE.test(pathname);
  const keepOnHost =
    resource ||
    DIRECT_DOWNLOAD.test(pathname) ||
    pathname === '/manifest.webmanifest' ||
    pathname === '/opengraph-image';
  if (legacyHost && isDocumentRequest(request) && !keepOnHost) {
    const url = new URL(CANONICAL_ORIGIN);
    url.pathname = pathname;
    url.search = request.nextUrl.search;
    return NextResponse.redirect(url, {
      status: 307,
      headers: { 'Cache-Control': 'public, max-age=0, must-revalidate' },
    });
  }

  if (canonicalizeWww) {
    const url = request.nextUrl.clone();
    url.hostname = CANONICAL_HOST;
    return NextResponse.redirect(url, 308);
  }

  const handler = markdownHandlerForPage(pathname);
  const negotiated = markdownRewrite(request, handler);
  if (negotiated) return negotiated;

  const response = NextResponse.next();
  if (
    !isDocumentRequest(request) ||
    resource ||
    /^\/(?:\.well-known|download|manifest\.webmanifest)(?:\/|$)/.test(pathname) ||
    /\.mdx?\/?$/i.test(pathname)
  )
    return response;

  applyPublicHtmlPolicy(
    response.headers,
    request.headers,
    pathname,
    "connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com",
  );
  if (host === CANONICAL_HOST && handler && hasMarkdownTwin(pathname)) {
    response.headers.append(
      'Link',
      `<${CANONICAL_ORIGIN}${pathname}.md>; rel="alternate"; type="text/markdown"`,
    );
    response.headers.append(
      'Link',
      `<${CANONICAL_ORIGIN}/llms.txt>; rel="describedby"; type="text/markdown"`,
    );
  }
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
