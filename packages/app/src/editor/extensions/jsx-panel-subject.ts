import {
  htmlAttributeUrl,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { msg } from '@lingui/core/macro';
import type { Editor, NodeViewProps } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import { isHistoryTransaction } from '@tiptap/pm/history';
import type { Transaction } from '@tiptap/pm/state';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { assetFileName } from '@/lib/asset-file-name';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { assetPathOfSrc } from '../components/asset-upload-view.ts';
import type { ImagePreview } from '../components/PropImagePreview.tsx';
import type { PropUploadTarget } from '../components/PropPanel.tsx';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { isOwnUndoRedo } from './autonomous-fragment-edit.ts';
import type { JsxElementTarget, JsxTargetLoss } from './jsx-node-target.ts';

export function usePeerRemoval(
  { editor, getPos }: { editor: Editor; getPos: NodeViewProps['getPos'] },
  panelOpen: boolean,
  onRemoved: () => void,
): void {
  const reportRemoval = useEffectEvent(onRemoved);
  useEffect(() => {
    if (!panelOpen) return;
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (transaction.docChanged && isChangeOrigin(transaction) && getPos() === undefined) {
        reportRemoval();
      }
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [editor, getPos, panelOpen]);
}

function showUnusedUpload(url: string): void {
  const name = renderEntityName(assetFileName(assetPathOfSrc(url) ?? url));
  toast.show({
    title: renderLocalizedMessage(
      msg({
        message:
          '{name} is not used by this component. To use it, pick it in Properties once it is listed there.',
      }),
      { name },
    ),
    tone: 'info',
  });
}

function showUploadBehindSpread(url: string): void {
  const name = renderEntityName(assetFileName(assetPathOfSrc(url) ?? url));
  toast.show({
    title: renderLocalizedMessage(
      msg({
        message:
          'This tag does not share {name} on a shared page while it spreads other attributes. To share it from this tag, remove the spread in Markdown source.',
      }),
      { name },
    ),
    tone: 'info',
  });
}

function fieldOf({ node }: JsxElementTarget, propName: string): string {
  const props = node.attrs.props ?? {};
  return JSON.stringify([props[propName], props.sourceUrl]);
}

interface UploadSubject {
  readonly editor: Editor;
  readonly documentPath: () => string | null;
  readonly locate: () => JsxElementTarget | JsxTargetLoss;
  readonly write: (propName: string, url: string) => void;
  readonly onTargetLost?: (loss: JsxTargetLoss) => void;
}

interface UploadPicks {
  readonly latest: Map<string, () => void>;
  writing: number;
}

type UploadOwnership = 'none' | 'admitted' | { readonly field: string };

interface WrittenAttribute {
  readonly type?: unknown;
  readonly name?: unknown;
  readonly value?: unknown;
}

function staticText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (
    typeof value !== 'object' ||
    value === null ||
    !('type' in value) ||
    value.type !== 'mdxJsxAttributeValueExpression' ||
    !('value' in value) ||
    typeof value.value !== 'string'
  ) {
    return null;
  }
  try {
    const literal: unknown = JSON.parse(value.value);
    return typeof literal === 'string' ? literal : null;
  } catch {
    return null;
  }
}

function spreads({ node }: JsxElementTarget): boolean {
  const attributes: unknown = node.attrs.attributes;
  return (
    Array.isArray(attributes) &&
    attributes.some((attribute: WrittenAttribute | null) => attribute?.type !== 'mdxJsxAttribute')
  );
}

function writtenAttribute({ node }: JsxElementTarget, name: string): string | null | undefined {
  const attributes: unknown = node.attrs.attributes;
  if (!Array.isArray(attributes)) return undefined;
  const written: WrittenAttribute[] = attributes.filter(
    (attribute: WrittenAttribute | null) => attribute?.name === name,
  );
  if (written.length === 0) return undefined;
  return written.length === 1 ? staticText(written[0]?.value) : null;
}

function savesAsMarkdownImage({ node }: JsxElementTarget): boolean {
  return (
    node.attrs.componentName === 'CommonMarkImage' &&
    node.type.name === 'jsxComponent' &&
    node.attrs.sourceDirty === true
  );
}

function savedImageDestination({ node }: JsxElementTarget): string | null {
  const markdown = getSharedMarkdownManager();
  const saved = markdown.parse(markdown.serialize({ type: 'doc', content: [node.toJSON()] }));
  const image = saved.content?.[0];
  if (image?.type !== 'jsxComponent' || image.attrs?.componentName !== 'CommonMarkImage') {
    return null;
  }
  const destination: unknown = image.attrs.props?.sourceUrl ?? image.attrs.props?.src;
  return typeof destination === 'string' ? destination : null;
}

function writtenAddress(target: JsxElementTarget, propName: string, value: string): string | null {
  const written = writtenAttribute(target, propName);
  if (written === null) return null;
  if (target.node.attrs.componentName !== 'CommonMarkImage') {
    return htmlAttributeUrl(written ?? value);
  }
  const sourceUrl: unknown = target.node.attrs.props?.sourceUrl;
  return written ?? (typeof sourceUrl === 'string' ? sourceUrl : value);
}

type StoredFileUse = 'used' | 'unused' | 'behind-spread';

function storedFileUse(
  documentPath: string | null,
  target: JsxElementTarget,
  propName: string,
  url: string,
): StoredFileUse {
  const value: unknown = target.node.attrs.props?.[propName];
  const written = savesAsMarkdownImage(target)
    ? savedImageDestination(target)
    : typeof value === 'string'
      ? writtenAddress(target, propName, value)
      : null;
  if (written === null) return 'unused';
  const stored = resolveAssetBrainPath(written, documentPath ?? '', { literal: false });
  if (stored !== assetPathOfSrc(url)) return 'unused';
  return spreads(target) && !savesAsMarkdownImage(target) ? 'behind-spread' : 'used';
}

function pickUploadTarget(
  { editor, documentPath, locate, write, onTargetLost }: UploadSubject,
  picks: UploadPicks,
  propName: string,
  lifetime: AbortSignal | undefined,
  show: (preview: ImagePreview | null) => void,
): PropUploadTarget {
  picks.latest.get(propName)?.();
  picks.latest.set(propName, release);
  const picked = locate();
  const page = documentPath();
  const brain = getBrainScopeSignal();
  const signal = lifetime ? AbortSignal.any([brain, lifetime]) : brain;
  const image =
    propName === 'src' &&
    typeof picked !== 'string' &&
    (picked.node.attrs.componentName === 'img' ||
      picked.node.attrs.componentName === 'CommonMarkImage');
  let objectUrl: string | undefined;
  let frame: HTMLSpanElement | null = null;
  function setFrame(element: HTMLSpanElement | null) {
    frame = element;
  }
  let rasterPick = false;
  let pickedField = typeof picked === 'string' ? null : fieldOf(picked, propName);
  let kept = pickedField !== null;
  let ownership: UploadOwnership = 'none';
  let closed: { target: JsxElementTarget | JsxTargetLoss; path: string | null } | undefined;
  function rememberAtClose() {
    closed = { target: locate(), path: documentPath() };
  }
  function leftPage() {
    return rasterPick && (signal.aborted || documentPath() !== page);
  }
  function superseded() {
    return brain.aborted || picks.latest.get(propName) !== release;
  }
  function dismiss() {
    if (!objectUrl) return;
    URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    if (picks.latest.get(propName) === release) show(null);
  }
  function onTransaction({ transaction }: { transaction: Transaction }): void {
    if (!transaction.docChanged) return;
    const now = locate();
    if (picks.writing > 0) {
      if (typeof now !== 'string') pickedField = fieldOf(now, propName);
      return;
    }
    kept =
      typeof now !== 'string' &&
      fieldOf(now, propName) === pickedField &&
      !(rasterPick && (isOwnUndoRedo(transaction) || isHistoryTransaction(transaction)));
    if (!kept) release();
  }
  function release(): void {
    editor.off('transaction', onTransaction);
    signal.removeEventListener('abort', release);
    dismiss();
  }
  if (kept) editor.on('transaction', onTransaction);
  return {
    superseded,
    waiting(waiting) {
      if (objectUrl && ownership === 'none')
        show({ objectUrl, setFrame, url: null, waiting, dismiss });
    },
    preview(file) {
      if (
        !image ||
        !kept ||
        superseded() ||
        !/^image\/(png|jpeg|gif|webp)$/.test(file.type) ||
        !/\.(png|jpe?g|gif|webp)$/i.test(file.name)
      )
        return;
      rasterPick = true;
      if (leftPage()) return;
      editor.on('destroy', rememberAtClose);
      signal.addEventListener('abort', release, { once: true });
      objectUrl = URL.createObjectURL(file);
      show({ objectUrl, setFrame, url: null, waiting: false, dismiss });
    },
    stillPicked: (url) => {
      if (superseded()) return false;
      if (kept && !leftPage()) {
        ownership = 'admitted';
        return true;
      }
      const now = closed?.target ?? locate();
      if (typeof now === 'string') {
        onTargetLost?.(now);
        showUnusedUpload(url);
        return false;
      }
      const use = storedFileUse(closed ? closed.path : documentPath(), now, propName, url);
      if (use === 'unused') showUnusedUpload(url);
      if (use === 'behind-spread') showUploadBehindSpread(url);
      return false;
    },
    set: (url) => {
      if (ownership === 'none' || brain.aborted || leftPage()) return;
      if (ownership === 'admitted') {
        ownership = 'none';
      } else {
        const before = locate();
        if (typeof before === 'string' || fieldOf(before, propName) !== ownership.field) return;
      }
      const size =
        frame?.offsetWidth && frame.offsetHeight
          ? { width: frame.offsetWidth, height: frame.offsetHeight }
          : undefined;
      picks.writing += 1;
      try {
        write(propName, url);
      } finally {
        picks.writing -= 1;
      }
      const now = locate();
      if (typeof now !== 'string' && now.node.attrs.props?.[propName] === url) {
        ownership = { field: fieldOf(now, propName) };
        if (objectUrl) show({ objectUrl, setFrame, size, url, waiting: false, dismiss: release });
      } else {
        showUnusedUpload(url);
      }
    },
    release() {
      editor.off('destroy', rememberAtClose);
      if (typeof ownership !== 'object' || !objectUrl) release();
    },
    signal,
  };
}

export function usePropUploadTargets(subject: UploadSubject) {
  const picks = useRef<UploadPicks>({ latest: new Map(), writing: 0 });
  const [preview, show] = useState<ImagePreview | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const { editor } = subject;
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const end = () => controller.abort();
    editor.on('destroy', end);
    return () => {
      editor.off('destroy', end);
      end();
    };
  }, [editor]);
  const pickUploadTargetFor = (propName: string) =>
    pickUploadTarget(subject, picks.current, propName, lifetime.current?.signal, show);
  return { pickUploadTarget: pickUploadTargetFor, preview };
}
