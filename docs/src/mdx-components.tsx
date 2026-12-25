import { Accordion, Accordions } from 'fumadocs-ui/components/accordion';
import { ImageZoom } from 'fumadocs-ui/components/image-zoom';
import { Step, Steps } from 'fumadocs-ui/components/steps';
import { TypeTable } from 'fumadocs-ui/components/type-table';
import defaultMdxComponents from 'fumadocs-ui/mdx';
import { icons } from 'lucide-react';
import type { MDXComponents } from 'mdx/types';
import { Fragment, type ReactNode } from 'react';
import { AgentIcons } from '@/components/agent-icons';
import { ComponentPreview } from '@/components/component-preview';
import { ComponentTypeTable } from '@/components/component-type-table';
import {
  EditingSurfaces,
  EditLog,
  EntityDossier,
  LinkGraphViews,
  LinkPair,
  RetrievalLoop,
  WikiLoop,
} from '@/components/concept-figures';
import { CopyPrompt } from '@/components/copy-prompt';
import { CtaButton } from '@/components/cta-button';
import { DownloadButton } from '@/components/download-button';
import { McpInstall } from '@/components/mcp-install';
import { Mermaid } from '@/components/mermaid';
import { LayerStack, WhereToStart } from '@/components/overview-blocks';
import { AccordionPreview } from '@/components/previews/accordion-preview';
import { CalloutPreview } from '@/components/previews/callout-preview';
import { FilePreview } from '@/components/previews/file-preview';
import { MathPreview } from '@/components/previews/math-preview';
import {
  AudioPreview,
  EmbedPreview,
  ImgPreview,
  PdfPreview,
  VideoPreview,
} from '@/components/previews/media-previews';
import { MirrorPreview, MirrorSourcePreview } from '@/components/previews/mirror-previews';
import { TabPreview, TabsPreview } from '@/components/previews/tabs-preview';
import { ScrollableCode, ScrollableTable } from '@/components/scrollable-region';
import { Tab, Tabs } from '@/components/tabs';
import { VerifyExec } from '@/components/verify-exec';
import { cn } from '@/lib/utils';

function PublicOnly({ children }: { children: ReactNode }) {
  return children;
}

function InlineIcon({
  name,
  label,
  className,
}: {
  name: keyof typeof icons;
  label?: string;
  className?: string;
}) {
  const Icon = icons[name];
  return (
    <Icon
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn('-mt-0.5 inline size-4 align-middle text-fd-muted-foreground', className)}
    />
  );
}

export function getMDXComponents(components?: MDXComponents): MDXComponents {
  return {
    ...defaultMdxComponents,
    Accordion,
    AccordionPreview,
    Accordions,
    AgentIcons,
    AudioPreview,
    CalloutPreview,
    ComponentPreview,
    ComponentTypeTable,
    CopyPrompt,
    CtaButton,
    DownloadButton,
    EditingSurfaces,
    EditLog,
    EmbedPreview,
    EntityDossier,
    FilePreview,
    Image: ImageZoom,
    ImgPreview,
    InlineIcon,
    LayerStack,
    LinkGraphViews,
    LinkPair,
    MathPreview,
    McpInstall,
    Mermaid,
    MirrorPreview,
    MirrorSourcePreview,
    PdfPreview,
    pre: ScrollableCode,
    PublicInstall: Fragment,
    PublicOnly,
    RetrievalLoop,
    Step,
    Steps,
    WhereToStart,
    Tab,
    TabPreview,
    Tabs,
    TabsPreview,
    table: ScrollableTable,
    VideoPreview,
    TypeTable,
    VerifyExec,
    WikiLoop,
    ...components,
  };
}
