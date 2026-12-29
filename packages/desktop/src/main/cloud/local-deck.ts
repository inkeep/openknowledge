import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { OPENKNOWLEDGE_DIR, resolveAssetBrainPath } from '@inkeep/openknowledge-core';
import { atomicWriteBytes } from '@inkeep/openknowledge-core/server';
import {
  collectSlideBodyImages,
  SLIDE_IMAGE_EXTENSIONS,
  SlidePreviewError,
} from '@inkeep/openknowledge-core/slides-preview';
import { parseSync } from '@slidev/parser/core';
import { toMarkdown } from 'mdast-util-to-markdown';
import { getLogger } from '../desktop-logger.ts';
import {
  compiledSlideRefusal,
  type DeckAdmission,
  type DeckSource,
  deckPreset,
  deckReferences,
  inProcessDeckAdmission,
} from '../slides-preview/admission.ts';
import {
  escapeHeadmatter,
  HeadSchema,
  normalizeLineEndings,
  previewPolicy,
  SlideSchema,
  serializeHeadmatter,
} from '../slides-preview/frontmatter.ts';
import { localPreviewFailure } from '../slides-preview/local-failure.ts';
import type { PreviewRuntime } from '../slides-preview/manager.ts';
import { PreviewRuntimeStartError } from '../slides-preview/manager.ts';
import {
  type SlidevDeckCheck,
  type SlidevProcess,
  type SlidevRefusal,
  type SlidevStartFailure,
  type StartSlidevDeps,
  startSlidevServer,
} from '../slidev-server.ts';

export type LocalSlidevStarter = (
  entry: string,
  directory: string,
  compilerToken: string,
  preset: 'default' | 'none',
) => Promise<{ port: number; process: SlidevProcess }>;

const log = getLogger('cloud-local-slides');
const SLIDE_IMAGE_FILE = new RegExp(`\\.(${SLIDE_IMAGE_EXTENSIONS.join('|')})$`, 'i');
const DECK_CHECK_TIMEOUT_MS = 20_000;
export class LocalSlidevStartError extends SlidePreviewError {
  readonly reason: SlidevStartFailure;
  constructor(reason: SlidevStartFailure, output: string | undefined) {
    super({ code: 'runtime' }, reason === 'timeout' || reason === 'transform-error');
    this.reason = reason;
    this.message = `Local Slidev startup failed: ${reason}${output ? `\n${output}` : ''}`;
  }
}
export class LocalSlidevRefusal extends Error {
  readonly sourceIndex: number;
  readonly code: SlidevRefusal['code'];
  constructor(sourceIndex: number, code?: SlidevRefusal['code']) {
    super('Local compiler refused a slide');
    this.sourceIndex = sourceIndex;
    this.code = code;
  }
}
class LocalSlidevCleanupError extends Error {
  readonly process: SlidevProcess;
  readonly exited: Promise<void>;
  readonly startupFailure: unknown;
  constructor(
    process: SlidevProcess,
    exited: Promise<void>,
    startupFailure: unknown,
    cause: unknown,
  ) {
    super('Local compiler did not exit', { cause });
    this.process = process;
    this.exited = exited;
    this.startupFailure = startupFailure;
  }
}

async function waitForExit(process: SlidevProcess, exited: Promise<void>): Promise<void> {
  if (!process.isAlive()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exited,
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Local compiler did not exit')), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (process.isAlive()) throw new Error('Local compiler did not exit');
}

export async function startLocalSlidev(deps: StartSlidevDeps): ReturnType<LocalSlidevStarter> {
  let process: SlidevProcess | undefined;
  let exited: Promise<void> | undefined;
  try {
    const result = await startSlidevServer({
      ...deps,
      onSpawned: (child) => {
        process = child;
        exited = new Promise<void>((resolveExit) => child.onExit(() => resolveExit()));
        deps.onSpawned?.(child);
      },
    });
    if (result.ok) return { port: result.port, process: result.process };
    if (result.reason === 'refused') throw new LocalSlidevRefusal(result.sourceIndex, result.code);
    const failure = new LocalSlidevStartError(
      result.reason,
      result.reason === 'transform-error' ? result.detail : process?.failureOutput,
    );
    log.warn(
      {
        event: 'cloud.slides.start.failed',
        reason: result.reason,
        err: failure,
        pid: process?.pid,
      },
      'Local compiler failed to start',
    );
    throw failure;
  } catch (error) {
    if (process?.isAlive() && exited) {
      try {
        await process.signal('SIGKILL');
        await waitForExit(process, exited);
      } catch (cleanupError) {
        throw new LocalSlidevCleanupError(process, exited, error, cleanupError);
      }
    }
    throw error;
  }
}

function contained(root: string, path: string): string {
  const target = resolve(root, path);
  if (!target.startsWith(`${root}${sep}`) || /[\\\0:]/.test(path))
    throw new SlidePreviewError({ code: 'asset' }, false);
  return target;
}

async function writeOwned(root: string, path: string, bytes: string | Uint8Array): Promise<void> {
  const target = contained(root, path);
  const parents: string[] = [];
  for (let dir = dirname(target); dir !== root; dir = dirname(dir)) parents.unshift(dir);
  for (const dir of parents) {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const metadata = await lstat(dir);
    if (metadata.isSymbolicLink() || !metadata.isDirectory())
      throw new SlidePreviewError({ code: 'asset' }, false);
  }
  await atomicWriteBytes(target, typeof bytes === 'string' ? Buffer.from(bytes) : bytes, {
    mode: 0o600,
    sweepStaleTmps: false,
  });
}

function compileRefusal(
  source: DeckSource,
  { sourceIndex, code }: SlidevRefusal,
  operation: 'start' | 'update',
) {
  log.warn(
    { event: 'cloud.slides.compile.refused', operation, sourceIndex },
    'Local compiler refused a slide',
  );
  return compiledSlideRefusal(source.content, sourceIndex, code);
}

const digestOf = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');

export const COMPILED_DECK_FILE = OPENKNOWLEDGE_DIR;
const DECK_IMAGE_FOLDER = 'deck';

function projectionRefusal(start: number) {
  return new SlidePreviewError({ code: 'frontmatter', line: start + 1, column: 1 }, false);
}

function parseSlides(content: string) {
  try {
    return parseSync(content, 'slides.md').slides;
  } catch {
    throw projectionRefusal(0);
  }
}

function slideBody(slide: ReturnType<typeof parseSlides>[number]) {
  const { raw, frontmatterStyle, note } = slide;
  const fence = frontmatterStyle === 'yaml' ? '```' : '---';
  const afterOpening = frontmatterStyle === 'yaml' ? raw.indexOf(fence) + 3 : raw.indexOf('\n') + 1;
  const start = frontmatterStyle ? raw.indexOf(fence, afterOpening) + 3 : 0;
  const end =
    note === undefined
      ? raw.length
      : raw.indexOf('<!--', raw.indexOf(slide.content, start) + slide.content.length);
  return { start, end, content: raw.slice(start, end) };
}

function locationInSlide(
  slide: ReturnType<typeof parseSlides>[number],
  offsetInRaw: number,
): { line: number; column: number } {
  const before = slide.raw.slice(0, offsetInRaw);
  const lastNewline = before.lastIndexOf('\n');
  const lineOffset = before.split('\n').length - 1;
  return {
    line: slide.start + 1 + lineOffset,
    column: lastNewline === -1 ? offsetInRaw + 1 : offsetInRaw - lastNewline,
  };
}

function projectImages(
  slides: ReturnType<typeof parseSlides>,
  bodies: ReturnType<typeof slideBody>[],
  source: DeckSource,
) {
  const perSlide = collectSlideBodyImages(
    bodies.map(({ content }) => ({ content, offset: 0 })),
    source.content,
  );
  const assetPath = (href: string) => resolveAssetBrainPath(href, source.name, { literal: false });
  const staged = new Set(deckReferences(source).map(assetPath));
  return bodies.map(({ start: bodyStart, content }, index) => {
    const images = perSlide[index];
    if (images.length === 0) return content;
    const slide = slides[index];
    const parts: string[] = [];
    let cursor = 0;
    for (const image of images) {
      const path = assetPath(image.href);
      if (!path || !staged.has(path)) {
        const location = locationInSlide(slide, bodyStart + image.start);
        throw new SlidePreviewError({ code: 'asset', ...location }, false);
      }
      const markdown = toMarkdown(
        {
          type: 'image',
          alt: image.alt,
          title: image.title,
          url: `/${DECK_IMAGE_FOLDER}/${path.split('/').map(encodeURIComponent).join('/')}`,
        },
        {
          unsafe: [
            { character: '\r' },
            { character: '\n' },
            { character: '&', after: '[#A-Za-z]' },
          ],
        },
      ).trimEnd();
      parts.push(content.slice(cursor, image.start), markdown);
      cursor = image.end;
    }
    return parts.join('') + content.slice(cursor);
  });
}

function projectedSource(admittedSource: DeckSource): string {
  const source = {
    ...admittedSource,
    content: normalizeLineEndings(admittedSource.content),
  };
  const slides = parseSlides(escapeHeadmatter(source.content));
  for (const { index, start, frontmatter } of slides)
    if (!(index === 0 ? HeadSchema : SlideSchema).safeParse(frontmatter).success)
      throw projectionRefusal(start);
  const { frontmatterRaw, frontmatter } = slides[0];
  if (!frontmatterRaw) throw projectionRefusal(0);
  const { theme: _theme, ...admitted } = frontmatter;
  const expectedHead = { ...previewPolicy, ...admitted };
  const header = serializeHeadmatter(expectedHead);
  const bodies = slides.map(slideBody);
  const projectedBodies = projectImages(slides, bodies, source);
  const lines = source.content.split('\n');
  const parts: string[] = [];
  let nextLine = 0;
  let delta = 0;
  const expected = slides.map((slide) => {
    while (nextLine < slide.start) parts.push(lines[nextLine++]);
    nextLine = slide.end;
    const start = slide.start + delta;
    const body = bodies[slide.index];
    const projectedBody = projectedBodies[slide.index];
    let raw = slide.raw.slice(0, body.start) + projectedBody + slide.raw.slice(body.end);
    if (slide.index === 0) {
      const firstField = raw.indexOf('\n') + 1;
      raw = `${raw.slice(0, firstField)}${header}${raw.slice(firstField + frontmatterRaw.length)}`;
      delta += header.split('\n').length - frontmatterRaw.split('\n').length;
    }
    const contentStart = slide.contentStart + delta;
    delta += projectedBody.split('\n').length - body.content.split('\n').length;
    parts.push(raw);
    return { start, contentStart, end: slide.end + delta };
  });
  if (nextLine < lines.length) parts.push(lines.slice(nextLine).join('\n'));
  const entry = parts.join('\n');
  const projected = parseSlides(entry);
  for (const slide of slides) {
    const actual = projected[slide.index];
    const range = expected[slide.index];
    if (
      !actual ||
      actual.start !== range.start ||
      actual.contentStart !== range.contentStart ||
      actual.end !== range.end ||
      actual.note !== slide.note ||
      actual.frontmatterDoc?.errors.length ||
      (slide.index > 0 && actual.frontmatterRaw !== slide.frontmatterRaw) ||
      !isDeepStrictEqual(actual.frontmatter, slide.index === 0 ? expectedHead : slide.frontmatter)
    )
      throw projectionRefusal(slide.start);
  }
  if (projected.length !== slides.length) throw projectionRefusal(slides[slides.length - 1].start);
  return entry;
}

export class LocalSlidesRuntime implements PreviewRuntime {
  readonly id = randomUUID();
  readonly sourceName: string;
  readonly preset: 'default' | 'none';
  readonly port: number;
  readonly upstreamToken: string;
  private readonly directory: string;
  private readonly process: SlidevProcess;
  private readonly files: Map<string, string>;
  private readonly exited: Promise<void>;
  private readonly admission: DeckAdmission;
  private stopping: Promise<void> | undefined;
  private retired = false;
  private compiled: string | undefined;
  private abandonCheck: (() => void) | undefined;

  private constructor(
    source: DeckSource,
    directory: string,
    started: Awaited<ReturnType<LocalSlidevStarter>>,
    files: Map<string, string>,
    compilerToken: string,
    admission: DeckAdmission,
    compiled: string,
  ) {
    this.admission = admission;
    this.compiled = compiled;
    this.sourceName = source.name;
    this.preset = deckPreset(source.content);
    this.directory = directory;
    this.port = started.port;
    this.upstreamToken = compilerToken;
    this.process = started.process;
    this.files = files;
    this.exited = new Promise((resolveExit) => {
      this.process.onExit(() => resolveExit());
      if (!this.process.isAlive()) resolveExit();
    });
    void this.exited.then(() => this.abandonCheck?.());
  }

  static async start(
    source: DeckSource,
    starter: LocalSlidevStarter,
    workspaceRoot = tmpdir(),
    admission: DeckAdmission = inProcessDeckAdmission,
  ): Promise<LocalSlidesRuntime> {
    const validated = await admission.admit(source);
    let directory: string;
    try {
      directory = await mkdtemp(resolve(workspaceRoot, 'ok-cloud-slidev-'));
    } catch (thrown) {
      throw localPreviewFailure(thrown, 'start');
    }
    try {
      await chmod(directory, 0o700);
      await writeOwned(
        directory,
        'package.json',
        JSON.stringify({ type: 'module', private: true }),
      );
      const projected = projectedSource(validated);
      await writeOwned(directory, COMPILED_DECK_FILE, projected);
      const files = new Map<string, string>();
      await LocalSlidesRuntime.materialize(directory, validated, files);
      const compilerToken = randomBytes(32).toString('hex');
      const started = await starter(
        contained(directory, COMPILED_DECK_FILE),
        directory,
        compilerToken,
        deckPreset(validated.content),
      );
      return new LocalSlidesRuntime(
        validated,
        directory,
        started,
        files,
        compilerToken,
        admission,
        digestOf(projected),
      );
    } catch (thrown) {
      const original = thrown instanceof LocalSlidevCleanupError ? thrown.startupFailure : thrown;
      const failure =
        original instanceof LocalSlidevRefusal
          ? compileRefusal(validated, original, 'start')
          : localPreviewFailure(original, 'start');
      if (thrown instanceof LocalSlidevCleanupError) {
        throw new PreviewRuntimeStartError(
          {
            isAlive: () => thrown.process.isAlive(),
            stop: async () => {
              if (thrown.process.isAlive()) await thrown.process.signal('SIGKILL');
              await waitForExit(thrown.process, thrown.exited);
              await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
            },
          },
          new AggregateError([failure, thrown.cause], 'Compiler startup and shutdown failed'),
        );
      }
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
      } catch (cleanupError) {
        throw new PreviewRuntimeStartError(
          {
            isAlive: () => false,
            stop: () =>
              rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }),
          },
          new AggregateError(
            [failure, cleanupError],
            'Compiler startup and workspace cleanup failed',
          ),
        );
      }
      throw failure;
    }
  }

  private static async materialize(
    root: string,
    source: DeckSource,
    previous: Map<string, string>,
  ) {
    const current = new Map<string, string>();
    for (const asset of source.assets) {
      for (const reference of new Set([asset.path, ...asset.references])) {
        const path = resolveAssetBrainPath(reference, source.name, { literal: false });
        if (!path || !SLIDE_IMAGE_FILE.test(path))
          throw new SlidePreviewError({ code: 'asset' }, false);
        for (const target of [
          `${DECK_IMAGE_FOLDER}/${path}`,
          `public/${DECK_IMAGE_FOLDER}/${path}`,
        ]) {
          const existing = current.get(target);
          if (existing !== undefined && existing !== asset.base64)
            throw new SlidePreviewError({ code: 'asset' }, false);
          current.set(target, asset.base64);
          if (previous.get(target) !== asset.base64)
            await writeOwned(root, target, Buffer.from(asset.base64, 'base64'));
        }
      }
    }
    for (const path of previous.keys())
      if (!current.has(path))
        await rm(contained(root, path), {
          recursive: true,
          force: true,
          maxRetries: 4,
          retryDelay: 250,
        });
    previous.clear();
    for (const [path, value] of current) previous.set(path, value);
  }

  async update(source: DeckSource): Promise<void> {
    const validated = await this.admission.admit(source);
    if (this.retired || validated.name !== this.sourceName)
      throw new SlidePreviewError({ code: 'runtime' }, false);
    const projected = projectedSource(validated);
    const digest = digestOf(projected);
    const write = async (entryChanged: boolean) => {
      try {
        await LocalSlidesRuntime.materialize(this.directory, validated, this.files);
        if (entryChanged) await writeOwned(this.directory, COMPILED_DECK_FILE, projected);
      } catch (error) {
        throw localPreviewFailure(error, 'update');
      }
    };
    if (digest === this.compiled) return write(false);
    this.compiled = undefined;
    const check = await this.compile(digest, () => write(true));
    if (!check.admitted) {
      if (check.code === 'runtime') {
        const failure = new SlidePreviewError({ code: 'runtime' }, true);
        failure.cause = new Error(check.detail);
        throw failure;
      }
      throw compileRefusal(validated, check, 'update');
    }
    this.compiled = digest;
  }

  private async compile(digest: string, write: () => Promise<void>): Promise<SlidevDeckCheck> {
    let checked: SlidevDeckCheck | undefined;
    let settle = () => {};
    const unsubscribe = this.process.onDeckCheck((check) => {
      if (check.digest !== digest) return;
      checked ??= check;
      settle();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await write();
      this.process.checkDeck();
      return await new Promise<SlidevDeckCheck>((resolveCheck, reject) => {
        const unavailable = () => reject(new SlidePreviewError({ code: 'runtime' }, true));
        settle = () => {
          if (checked) resolveCheck(checked);
        };
        settle();
        this.abandonCheck = unavailable;
        if (!this.process.isAlive()) unavailable();
        timer = setTimeout(unavailable, DECK_CHECK_TIMEOUT_MS);
      });
    } finally {
      this.abandonCheck = undefined;
      clearTimeout(timer);
      unsubscribe();
    }
  }

  isAlive(): boolean {
    return this.process.isAlive();
  }
  stop(): Promise<void> {
    this.retired = true;
    this.stopping ??= (async () => {
      if (this.process.isAlive()) await this.process.signal('SIGKILL');
      await waitForExit(this.process, this.exited);
      await rm(this.directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    })().catch((err: unknown) => {
      this.stopping = undefined;
      log.error(
        {
          event: 'cloud.slides.compiler.cleanup.failed',
          err,
          directory: this.directory,
          pid: this.process.pid,
        },
        'Local compiler cleanup failed',
      );
      throw err;
    });
    return this.stopping;
  }
}
