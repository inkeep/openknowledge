import { Banner } from 'fumadocs-ui/components/banner';
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import {
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from 'fumadocs-ui/layouts/docs/slots/sidebar';
import { Inter, JetBrains_Mono } from 'next/font/google';
import { DocsSidebar } from '@/components/docs-sidebar';
import { DocsSidebarCta } from '@/components/docs-sidebar-cta';
import { DocsSidebarItem } from '@/components/docs-sidebar-item';
import { DocsSidebarSeparator } from '@/components/docs-sidebar-separator';
import { RootFont } from '@/components/root-font';
import { getDocsBuildGitHubStars } from '@/lib/github-stars';
import { baseOptions } from '@/lib/layout.shared';
import { ISOLATED } from '@/lib/site';
import { source } from '@/lib/source';
import { DocsProvider } from './provider';

const inter = Inter({ subsets: ['latin'], display: 'swap' });
const jetbrainsMono = JetBrains_Mono({ subsets: ['latin'], display: 'swap' });

export default async function Layout({ children }: LayoutProps<'/docs'>) {
  const stars = ISOLATED ? null : (await getDocsBuildGitHubStars()).stars;
  const { DocsAnalytics } =
    !process.env.OK_DOCS_BUILD_PROFILE && process.env.NEXT_PUBLIC_POSTHOG_KEY
      ? await import('@/components/docs-analytics')
      : { DocsAnalytics: null };
  return (
    <DocsProvider>
      <RootFont variable="--font-inter" font={inter} />
      <RootFont variable="--font-jetbrains-mono" font={jetbrainsMono} />
      <DocsLayout
        containerProps={{ className: 'mt-(--fd-banner-height) overflow-x-visible' }}
        tree={source.pageTree}
        slots={{
          sidebar: {
            provider: SidebarProvider,
            root: DocsSidebar,
            trigger: SidebarTrigger,
            useSidebar,
          },
        }}
        sidebar={{
          banner: ISOLATED ? (
            <a className="underline underline-offset-4 hover:text-fd-primary" href={ISOLATED.cloud}>
              Open the web app
            </a>
          ) : (
            <DocsSidebarCta stars={stars} />
          ),
          components: { Item: DocsSidebarItem, Separator: DocsSidebarSeparator },
        }}
        {...baseOptions({ wordmarkClassName: 'h-7 w-auto text-(--slide-text)' })}
      >
        <Banner
          role="region"
          aria-label="Site notice"
          changeLayout={false}
          height="var(--fd-banner-height)"
          className="fixed left-0 right-(--removed-body-scroll-bar-size,0) z-30 border-b text-fd-foreground"
        >
          {ISOLATED ? (
            <p>Internal documentation. No downloads are available for this environment.</p>
          ) : (
            <span className="text-balance">
              This is OpenKnowledge v1 Beta. Try it out and let us know what you think. Have fun!
            </span>
          )}
        </Banner>
        {children}
        {DocsAnalytics ? <DocsAnalytics /> : null}
      </DocsLayout>
    </DocsProvider>
  );
}
