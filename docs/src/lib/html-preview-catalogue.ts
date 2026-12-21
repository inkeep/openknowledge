import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { renderHtmlPreview } from './html-preview-document';

const retiredSources = new Set([
  'workflows/codebase-wiki.mdx',
  'workflows/plain-notes.mdx',
  'workflows/software-lifecycle.mdx',
  'workflows/worldbuilding.mdx',
  'workflows/writing-pipeline.mdx',
]);

interface ReviewedPreview {
  digest: string;
  reserve: string;
}

const reviewedSources: Readonly<Record<string, readonly ReviewedPreview[]>> = {
  'features/skills/index.mdx': [
    {
      digest: 'bc03662dcbedbac1ec063cf03b13a46a3c7e34f9c1bafc5a5ae3984897a0ded6',
      reserve:
        'h-[636px] @min-[297px]:h-[596px] @min-[317px]:h-[556px] @min-[541px]:h-[433px] @min-[570px]:h-[418px]',
    },
  ],
  'reference/agentic-search.mdx': [
    {
      digest: 'e46e7761d535f2c4280b43b9cd7375dc622d7520fa5e03dceeb4720e24c593cb',
      reserve:
        'h-[450px] @min-[300px]:h-[346px] @min-[359px]:h-[328px] @min-[385px]:h-[290px] @min-[428px]:h-[239px] @min-[715px]:h-[149px]',
    },
    {
      digest: '945149b48880b6b518b8850cac606bf2225e275edd2b81e1236f5531805278ea',
      reserve: 'h-[403px] @min-[317px]:h-[369px] @min-[326px]:h-[341px] @min-[502px]:h-[311px]',
    },
    {
      digest: '2b3c22cc0e31f6550e0a6e2537ba80bcc92f96d989f8f8f5ae08617f86bdc3fc',
      reserve:
        'h-[497px] @min-[347px]:h-[429px] @min-[358px]:h-[401px] @min-[383px]:h-[380px] @min-[448px]:h-[342px] @min-[625px]:h-[321px] @min-[656px]:h-[300px]',
    },
    {
      digest: '7d255243acb84efc260bc3c4c03c1ee050d1193c5228684d9594b34d335f6e02',
      reserve: 'h-[314px] @min-[328px]:h-[280px] @min-[346px]:h-[261px] @min-[376px]:h-[233px]',
    },
  ],
  'reference/core-concepts.md': [
    {
      digest: 'ee9e36bbd42429052ec8d0f043f00099e021e03b7723625bd110493d7bb942f9',
      reserve:
        'h-[391px] @min-[322px]:h-[357px] @min-[369px]:h-[340px] @min-[448px]:h-[287px] @min-[469px]:h-[267px] @min-[540px]:h-[250px] @min-[695px]:h-[231px]',
    },
    {
      digest: 'b9e2f54f38e51a478e265d2eca70de8a055f861b96749f0b41e72cf7850abedd',
      reserve:
        'h-[319px] @min-[312px]:h-[248px] @min-[385px]:h-[230px] @min-[472px]:h-[171px] @min-[533px]:h-[152px] @min-[618px]:h-[134px]',
    },
    {
      digest: '4e5970d3fbb508bc79f553515fe49d7772e486d7f09667d127bc2e88e3c9b9d7',
      reserve:
        'h-[267px] @min-[353px]:h-[248px] @min-[360px]:h-[207px] @min-[491px]:h-[192px] @min-[613px]:h-[151px]',
    },
    {
      digest: '91531c209a0f548c82604305f89ac014ccb57f25fcd83e66c251fece001cc2c4',
      reserve:
        'h-[371px] @min-[296px]:h-[315px] @min-[331px]:h-[278px] @min-[349px]:h-[259px] @min-[398px]:h-[241px]',
    },
  ],
  'workflows/entity-vault.mdx': [
    {
      digest: 'deefb2286c8c94f08fdbf49dd0c5a76107f11f69111726702ac98a1e861f849f',
      reserve: 'h-[438px] @min-[307px]:h-[420px] @min-[407px]:h-[332px] @min-[513px]:h-[313px]',
    },
  ],
  'workflows/karpathy-llm-wiki.mdx': [
    {
      digest: '16795512d01f0737fbe4f9a43d6afef34d01a973725b0721bcb2a9cd345bf828',
      reserve:
        'h-[380px] @min-[318px]:h-[309px] @min-[338px]:h-[255px] @min-[370px]:h-[237px] @min-[600px]:h-[166px] @min-[757px]:h-[130px]',
    },
  ],
};

const markdown = unified().use(remarkParse).use(remarkGfm);
const mdx = unified().use(remarkParse).use(remarkMdx).use(remarkGfm);

export interface PreviewNode {
  type?: string;
  lang?: string | null;
  meta?: string | null;
  value?: string;
  children?: unknown[];
}

interface PreviewDocument {
  html: string;
  policy: string;
  markup: string;
  reserve: string;
}

interface PreviewElement {
  getAttribute(name: string): string | undefined;
  rawText: string;
  querySelectorAll(selector: string): PreviewElement[];
}

const { parse } = createRequire(import.meta.url)(
  'next/dist/compiled/node-html-parser/index.js',
) as { parse: (html: string) => PreviewElement };

export function isHtmlPreview(node: PreviewNode): boolean {
  return (
    node.type === 'code' && node.lang === 'html' && /(^|\s)preview(\s|$)/.test(node.meta ?? '')
  );
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function* previewMarkup(node: PreviewNode): Iterable<string> {
  if (isHtmlPreview(node)) yield normalizeLineEndings(node.value ?? '');
  for (const child of node.children ?? []) yield* previewMarkup(child as PreviewNode);
}

function previewId(html: string): string {
  return createHash('sha256').update(html).digest('hex');
}

function previewDocument(html: string, path: string, markup: string) {
  const document = parse(html);
  const destinations = document.querySelectorAll('a[href], area[href], meta[http-equiv]');
  if (
    destinations.some((node) => {
      const href = node.getAttribute('href');
      return href === undefined
        ? node.getAttribute('http-equiv')?.toLowerCase() === 'refresh'
        : !href.startsWith('#');
    })
  ) {
    throw new Error(`Unexpected navigation in reviewed HTML preview: ${path}`);
  }
  const hashes = new Set<string>();
  for (const script of document.querySelectorAll('script')) {
    if (script.getAttribute('src') !== undefined) {
      throw new Error(`External script in reviewed HTML preview: ${path}`);
    }
    const bytes = normalizeLineEndings(script.rawText);
    hashes.add(`'sha256-${createHash('sha256').update(bytes).digest('base64')}'`);
  }
  return {
    html,
    markup,
    policy: [
      'sandbox allow-scripts',
      "default-src 'none'",
      `script-src ${[...hashes].join(' ')}`,
      "script-src-attr 'none'",
      "style-src 'unsafe-inline'",
      'img-src data:',
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
    ].join('; '),
  };
}

let catalogue: ReadonlyMap<string, PreviewDocument> | undefined;

export function buildReviewedHtmlPreviews(
  content: string,
  approved = reviewedSources,
): ReadonlyMap<string, PreviewDocument> {
  const previews = new Map<string, PreviewDocument>();
  for (const path of new Set([...Object.keys(approved), ...retiredSources])) {
    const file = join(content, path);
    if (retiredSources.has(path) && !lstatSync(file, { throwIfNoEntry: false })) continue;
    const source = readFileSync(file, 'utf8');
    const parser = path.endsWith('.mdx') ? mdx : markdown;
    const reviews = approved[path] ?? [];
    const approvedDigests = new Set(reviews.map(({ digest }) => digest));
    for (const markup of previewMarkup(parser.parse(source))) {
      const html = renderHtmlPreview(markup);
      const preview = previewDocument(html, path, markup);
      const digest = previewId(markup);
      const review = reviews.find((entry) => entry.digest === digest);
      if (!review) throw unreviewedPreview(path);
      approvedDigests.delete(digest);
      previews.set(previewId(html), { ...preview, reserve: review.reserve });
    }
    if (approvedDigests.size > 0) throw unreviewedPreview(path);
  }
  return previews;
}

export function reviewedHtmlPreviews(): ReadonlyMap<string, PreviewDocument> {
  if (process.env.NODE_ENV === 'development')
    return buildReviewedHtmlPreviews(join(process.cwd(), 'content'));
  catalogue ??= buildReviewedHtmlPreviews(join(process.cwd(), 'content'));
  return catalogue;
}

function unreviewedPreview(path: string): Error {
  return new Error(
    `HTML preview is not in the reviewed catalogue: ${path}. Review the preview bytes, update the approved digests, and re-measure each changed preview's reserve: load its document in Chromium at every frame width from 286 to 920 px and, at each width, record the tallest body height across every state the preview shows, including each tab, expanded panel and animation frame. Set the base height to the tallest height at 286 px and add a container min-width step, written like the existing reserves, at each width where that height drops, so each step covers the tallest height at every width up to the next step.`,
  );
}

export function reviewedHtmlPreviewProps(markup: string, path = 'unknown source') {
  const id = previewId(renderHtmlPreview(normalizeLineEndings(markup)));
  const preview = reviewedHtmlPreviews().get(id);
  if (!preview) throw unreviewedPreview(path);
  return { id, reserve: preview.reserve };
}
