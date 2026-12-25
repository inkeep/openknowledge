import { ArrowDown, ArrowLeft, Bot, User } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';

interface Labelled {
  title: string;
  detail: string;
}

export interface FlowStep extends Labelled {
  loop?: { hops: number; note: string };
}

export const EDITING_SURFACES: Labelled[] = [
  { title: 'The editor', detail: 'WYSIWYG markdown, in the app' },
  { title: 'The knowledge engine', detail: 'any AI agent, over MCP' },
  { title: 'Any text editor', detail: 'in a linked folder' },
];

export const BRAIN_FILES: Labelled = {
  title: 'your-brain/ · *.md',
  detail: 'Markdown and MDX',
};

export const LINK_PAIR = [
  {
    file: 'login.md',
    relation: 'link →',
    target: '[Sessions](./sessions.md)',
    note: 'you write one link',
  },
  {
    file: 'sessions.md',
    relation: 'backlink ←',
    target: 'login.md',
    note: 'inverse recorded',
  },
];

export const LINK_GRAPH_VIEWS = [
  {
    name: 'dead',
    file: 'auth.md',
    finding: '→ missing.md ✗',
    meaning: "links pointing at documents that don't exist.",
  },
  {
    name: 'orphans',
    file: 'draft.md',
    finding: 'nothing links here',
    meaning: 'documents nothing links to.',
  },
  {
    name: 'hubs',
    file: 'README.md',
    finding: 'most linked-to',
    meaning: 'the natural centers of gravity.',
  },
];

export const EDIT_LOG = [
  { who: 'agent:claude', agent: true, time: '09:00', change: 'Drafted the overview' },
  { who: 'you', agent: false, time: '09:15', change: 'Fixed the token-refresh race' },
  { who: 'agent:cursor', agent: true, time: '09:30', change: 'Linked auth.md → tokens.md' },
  { who: 'you', agent: false, time: '09:45', change: 'Promoted to canonical' },
];

export const RETRIEVAL_STEPS: FlowStep[] = [
  { title: 'Ask', detail: 'your question' },
  { title: 'search / grep / ls', detail: 'over live files' },
  { title: 'Read a file', detail: 'with graph context' },
  {
    title: 'Decide',
    detail: 'enough to answer?',
    loop: { hops: 2, note: 'If not, back to step 2.' },
  },
  { title: 'Answer', detail: 'with citations' },
];

export const WIKI_STEPS: FlowStep[] = [
  { title: 'You', detail: 'drop a source' },
  { title: 'Agent', detail: 'files · links · cites' },
  { title: 'Your wiki', detail: 'markdown + backlinks' },
  { title: 'You ask', detail: 'agent reads it back' },
];

export const DOSSIER = {
  name: 'Jane Founder',
  kind: 'person',
  truth:
    'Co-founder and CEO of Jane Co. Ex-profiler; sharp on cost-per-token economics. Go-to-market still forming.',
  timeline: [
    '2026-05-12 · coffee — described the observability wedge',
    '2026-05-13 · agent enrichment — prior OSS profiler work',
    '2026-05-20 · intro from Alex — GTM still developing',
  ],
};

const BOX = 'rounded-xl border border-fd-border bg-fd-background px-3 py-2.5';

interface FigureProps {
  children?: ReactNode;
}

function Figure({ caption, children }: FigureProps & { caption?: ReactNode }) {
  return (
    <figure className="not-prose @container my-5 rounded-2xl border border-fd-border bg-fd-card p-4 text-sm wrap-anywhere text-fd-foreground shadow-sm forced-colors:[&_svg]:text-[CanvasText]">
      {children}
      {caption ? (
        <figcaption className="mt-3 text-1sm text-fd-muted-foreground">{caption}</figcaption>
      ) : null}
    </figure>
  );
}

function Label({ title, detail }: Labelled) {
  return (
    <>
      <p className="font-semibold">{title}</p>
      <p className="text-1sm text-fd-muted-foreground">{detail}</p>
    </>
  );
}

function StepFlow({ steps, caption }: { steps: readonly FlowStep[]; caption: ReactNode }) {
  const loops = steps.some((step) => step.loop);
  return (
    <Figure caption={caption}>
      <ol
        className={`grid auto-rows-fr gap-6 @xl:auto-cols-fr @xl:auto-rows-auto @xl:grid-flow-col ${loops ? 'pe-5 @xl:pe-0 @xl:pb-4' : ''}`}
      >
        {steps.map((step, index) => (
          <li key={step.title} className={`relative ${BOX}`}>
            <Label title={step.title} detail={step.detail} />
            {step.loop ? <LoopBack {...step.loop} /> : null}
            {index < steps.length - 1 ? (
              <ArrowDown
                aria-hidden="true"
                className="absolute top-full left-1/2 mt-1 size-4 -translate-x-1/2 text-fd-muted-foreground @xl:top-1/2 @xl:left-full @xl:ms-1 @xl:mt-0 @xl:translate-x-0 @xl:-translate-y-1/2 @xl:-rotate-90"
              />
            ) : null}
          </li>
        ))}
      </ol>
    </Figure>
  );
}

function LoopBack({ hops, note }: { hops: number; note: string }) {
  return (
    <>
      <span className="sr-only">{note}</span>
      <span
        aria-hidden="true"
        style={{ '--hops': hops } as CSSProperties}
        className="absolute bottom-1/2 left-full h-[calc(var(--hops)*(100%+1.5rem+2px))] w-4 rounded-e-lg border-y border-e border-fd-primary @xl:top-full @xl:right-1/2 @xl:bottom-auto @xl:left-auto @xl:h-4 @xl:w-[calc(var(--hops)*(100%+1.5rem+2px))] @xl:rounded-e-none @xl:rounded-b-lg @xl:border-x @xl:border-t-0 @xl:border-b"
      >
        <ArrowLeft className="absolute -top-2 -left-0.5 size-4 text-fd-primary @xl:-top-0.5 @xl:-left-2 @xl:rotate-90" />
      </span>
    </>
  );
}

export function EditingSurfaces({ children }: FigureProps) {
  return (
    <Figure caption={children}>
      <ul className="grid gap-2 @lg:grid-cols-3">
        {EDITING_SURFACES.map((surface) => (
          <li key={surface.title} className={BOX}>
            <Label {...surface} />
          </li>
        ))}
      </ul>
      <div
        aria-hidden="true"
        className="grid justify-items-center py-2 text-fd-muted-foreground @lg:grid-cols-3"
      >
        {EDITING_SURFACES.map((surface) => (
          <ArrowDown key={surface.title} className="size-4 not-first:hidden @lg:not-first:block" />
        ))}
      </div>
      <div className="rounded-xl border border-dashed border-fd-muted-foreground bg-fd-background px-3 py-2.5 text-center">
        <p className="font-mono font-semibold">{BRAIN_FILES.title}</p>
        <p className="text-1sm text-fd-muted-foreground">{BRAIN_FILES.detail}</p>
      </div>
    </Figure>
  );
}

export function LinkPair({ children }: FigureProps) {
  return (
    <Figure caption={children}>
      <ul className="grid gap-2 @lg:grid-cols-2">
        {LINK_PAIR.map((page) => (
          <li key={page.file} className={BOX}>
            <p className="font-mono font-semibold">{page.file}</p>
            <p className="mt-1.5">
              <span className="font-semibold text-fd-primary">{page.relation}</span>{' '}
              <span className="font-mono text-1sm">{page.target}</span>
            </p>
            <p className="text-1sm text-fd-muted-foreground">{page.note}</p>
          </li>
        ))}
      </ul>
    </Figure>
  );
}

export function LinkGraphViews() {
  return (
    <Figure>
      <dl className="grid gap-2">
        {LINK_GRAPH_VIEWS.map((view) => (
          <div
            key={view.name}
            className={`grid gap-x-4 gap-y-1 @xl:grid-cols-[5rem_15rem_1fr] @xl:items-baseline ${BOX}`}
          >
            <dt className="font-mono font-semibold">{view.name}</dt>
            <dd>
              <span className="font-mono text-1sm">{view.file}</span>{' '}
              <span className="text-1sm font-medium text-fd-primary">{view.finding}</span>
            </dd>
            <dd className="text-1sm text-fd-muted-foreground">{view.meaning}</dd>
          </div>
        ))}
      </dl>
    </Figure>
  );
}

export function EditLog({ children }: FigureProps) {
  return (
    <Figure caption={children}>
      <ol className="grid gap-2">
        {EDIT_LOG.map((entry) => {
          const Icon = entry.agent ? Bot : User;
          return (
            <li
              key={entry.time}
              className={`grid items-center gap-x-4 gap-y-1 @[14rem]:grid-cols-[minmax(0,1fr)_auto] @lg:grid-cols-[9rem_3rem_minmax(0,1fr)] ${BOX}`}
            >
              <span className="flex items-center gap-1.5 font-mono text-1sm font-semibold">
                <Icon aria-hidden="true" className="size-4 shrink-0 text-fd-primary" />
                {entry.who}
              </span>
              <span className="font-mono text-1sm text-fd-muted-foreground">{entry.time}</span>
              <span className="col-span-full @lg:col-span-1">{entry.change}</span>
            </li>
          );
        })}
      </ol>
    </Figure>
  );
}

export function RetrievalLoop({ children }: FigureProps) {
  return <StepFlow steps={RETRIEVAL_STEPS} caption={children} />;
}

export function WikiLoop({ children }: FigureProps) {
  return <StepFlow steps={WIKI_STEPS} caption={children} />;
}

export function EntityDossier({ children }: FigureProps) {
  return (
    <Figure caption={children}>
      <div className="mx-auto max-w-md rounded-xl border border-fd-border bg-fd-background">
        <p className="border-b border-fd-border px-4 py-2.5 font-semibold">
          {DOSSIER.name}{' '}
          <span className="font-normal text-fd-muted-foreground">· {DOSSIER.kind}</span>
        </p>
        <div className="px-4 py-3">
          <p className="text-1sm font-medium text-fd-muted-foreground">Compiled truth</p>
          <p className="mt-1">{DOSSIER.truth}</p>
        </div>
        <div className="border-t border-dashed border-fd-border px-4 py-3">
          <p className="text-1sm font-medium text-fd-muted-foreground">Timeline (append-only)</p>
          <ol className="mt-1.5 grid gap-1.5 text-1sm">
            {DOSSIER.timeline.map((entry) => (
              <li key={entry} className="border-s-2 border-fd-primary ps-2">
                {entry}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </Figure>
  );
}
