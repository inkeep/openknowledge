import type { FrontmatterPlace } from '@inkeep/openknowledge-core/bridge';
import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core/constants/upload';
import { useLingui } from '@lingui/react/macro';
import { ImagePlus, Smile, Upload, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { heldControlProps, type WriteHoldNotice } from '@/components/BrainOpenStatus';
import { FrimousseEmojiPicker } from '@/components/emoji-picker';
import { useEditStart } from '@/components/FrontmatterBindingContext';
import { WAITING_TO_UPLOAD_MESSAGE } from '@/components/file-status-copy';
import { PickedCoverImage } from '@/components/PickedCoverImage';
import type { CommitOutcome, CommonWidgetProps } from '@/components/PropertyWidgets';
import {
  isPageCoverKey,
  type PageCoverKey,
  pageCoverAssetPath,
  pageIconAssetPath,
  resolvePageCover,
  resolvePageIcon,
} from '@/components/page-header-utils';
import {
  type PageCoverPick,
  type PageCoverScope,
  pickPageCover,
  usePendingCoverPreview,
} from '@/components/pending-page-covers';
import { usePropertyDraft } from '@/components/property-draft';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { Input } from '@/components/ui/input';
import { PLAIN_FIELD_CLASS } from '@/components/ui/plain-field';
import { useHeldImageLinkFor } from '@/editor/components/asset-render-source';
import { type AssetVersion, useAssetVersion } from '@/editor/components/asset-upload-view';
import { uploadsWhileSettingUpMessage } from '@/editor/image-upload/upload-admission';
import { useUploadAction } from '@/editor/image-upload/use-upload-action';
import { useFileOpsCapabilities, useFileOpsWaitForSetup } from '@/lib/file-ops-capability-store';
import { refuseOverStorageLimit } from '@/lib/storage-limit-capability';
import { cn } from '@/lib/utils';

export function PageIconWidget({
  keyName,
  value,
  onCommit,
  readOnly = false,
}: CommonWidgetProps<string>) {
  const { t } = useLingui();
  const { field, dropRefused } = usePropertyDraft(value, onCommit);
  const [pickerOpen, setPickerOpen] = useState(false);
  const { begunAt, begin } = useEditStart();

  const iconPath = pageIconAssetPath(field.value);
  const iconVersion = useAssetVersion(iconPath);
  const resolved = resolvePageIcon(field.value, iconVersion);

  return (
    <div className="flex w-full items-center gap-2">
      <Input
        type="text"
        data-testid="page-icon-widget"
        data-key={keyName}
        {...field}
        readOnly={readOnly}
        placeholder={t`📝 or assets/icon.png`}
        aria-label={t`${keyName} value`}
        className={PLAIN_FIELD_CLASS}
      />
      {readOnly ? (
        <span
          data-testid="page-icon-preview"
          data-kind={resolved.kind}
          className={cn(
            'flex h-7 w-7 flex-none items-center justify-center rounded-sm text-base',
            resolved.kind === 'unsupported' && 'text-muted-foreground/60',
          )}
        >
          <PageIconPreviewContent resolved={resolved} assetPath={iconPath} version={iconVersion} />
        </span>
      ) : (
        <Popover
          open={pickerOpen}
          onOpenChange={(open) => {
            if (open) begin();
            setPickerOpen(open);
          }}
        >
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t`Open emoji picker for ${keyName}`}
                data-testid="page-icon-preview"
                data-kind={resolved.kind}
                className={cn(
                  'text-base',
                  resolved.kind === 'unsupported' && 'text-muted-foreground/60',
                )}
              />
            }
          >
            <PageIconPreviewContent
              resolved={resolved}
              assetPath={iconPath}
              version={iconVersion}
            />
          </PopoverTrigger>
          <PopoverContent className="w-auto p-0" align="end" aria-label={t`Emoji picker`}>
            <FrimousseEmojiPicker
              onSelect={(emoji) => {
                if (onCommit(emoji, begunAt.current) !== 'refused') dropRefused();
                setPickerOpen(false);
              }}
            />
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

const NO_COVER_KEY: readonly PageCoverKey[] = [];

export function PageCoverWidget({
  keyName,
  value,
  onCommit,
  readOnly = false,
  coverScope = null,
}: CommonWidgetProps<string> & { coverScope?: PageCoverScope | null }) {
  const { t, i18n } = useLingui();
  const { field, dropRefused } = usePropertyDraft(value, replaceCover);
  const { begunAt, begin } = useEditStart();
  const pickRef = useRef<PageCoverPick | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const fileOps = useFileOpsCapabilities();
  const uploadsHeld = useFileOpsWaitForSetup();
  const heldNoteId = useId();
  const uploadsHold: WriteHoldNotice | null = uploadsHeld
    ? { reason: uploadsWhileSettingUpMessage(), reasonId: heldNoteId }
    : null;
  const coverKey = coverScope !== null && isPageCoverKey(keyName) ? keyName : null;
  const preview = usePendingCoverPreview(
    coverKey === null ? null : (coverScope?.documentPath ?? null),
    coverKey === null ? NO_COVER_KEY : [coverKey],
    { [keyName]: value },
  );
  const shownValue = preview?.kind === 'handing-off' ? preview.url : field.value;
  const coverPath = pageCoverAssetPath(shownValue);
  const coverVersion = useAssetVersion(coverPath);
  const resolved = resolvePageCover(shownValue, coverVersion);
  const action = useUploadAction({
    entry: 'cover',
    value,
    accept: ALLOWED_IMAGE_MIME_TYPES,
    onUploaded: (url, isMove) => {
      if (onCommit(url, isMove ? undefined : begunAt.current) === 'refused') return 'refused';
      dropRefused();
      return undefined;
    },
    keepAnswer: () => pickRef.current?.stillPicked() ?? true,
  });
  const uploading = action.busy;
  const waiting = action.state.kind === 'waiting';
  const busyControlProps: { 'aria-disabled'?: true } = uploading ? { 'aria-disabled': true } : {};

  async function handleFile(file: File) {
    action.dismiss();
    if (uploadsHeld) return;
    if (!fileOps.upload) {
      action.refuse(t`Cover images can't be uploaded on this server.`);
      return;
    }
    const pick =
      coverScope === null || coverKey === null ? null : pickPageCover(coverScope, coverKey, file);
    pickRef.current = pick;
    const url = await action.upload(file);
    if (url === undefined) {
      pick?.withdraw();
      return;
    }
    pick?.uploaded(url);
  }

  function replaceCover(next: string, place?: FrontmatterPlace): CommitOutcome {
    if (uploading) action.abandon();
    pickRef.current?.withdraw();
    pickRef.current = null;
    return onCommit(next, place) === 'refused' ? 'refused' : undefined;
  }

  function pickFile() {
    if (uploadsHeld || uploading) return;
    if (!fileOps.upload) {
      action.refuse(t`Cover images can't be uploaded on this server.`);
      return;
    }
    action.dismiss();
    if (refuseOverStorageLimit(['upload'])) return;
    begin();
    fileInputRef.current?.click();
  }

  function clearCover() {
    if (replaceCover('') !== 'refused') dropRefused();
    action.dismiss();
  }

  return (
    <div className="flex w-full flex-col gap-1">
      <div className="flex w-full items-center gap-2">
        <Input
          type="text"
          data-testid="page-cover-widget"
          data-key={keyName}
          {...field}
          readOnly={readOnly}
          placeholder={t`Paste image URL or click upload`}
          aria-label={t`${keyName} value`}
          aria-describedby={uploadsHeld ? heldNoteId : undefined}
          className={PLAIN_FIELD_CLASS}
        />
        {readOnly ? (
          <span
            data-testid="page-cover-preview"
            data-kind={resolved.kind}
            className={cn(
              'flex h-7 w-12 flex-none items-center justify-center overflow-hidden rounded-sm text-xs',
              resolved.kind === 'unsupported' && 'text-muted-foreground/60',
            )}
          >
            <PageCoverPreviewContent
              resolved={resolved}
              assetPath={coverPath}
              version={coverVersion}
            />
          </span>
        ) : (
          <>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={uploading ? t`Uploading ${keyName}` : t`Upload ${keyName}`}
              {...heldControlProps(uploadsHold)}
              {...busyControlProps}
              onClick={pickFile}
              data-testid="page-cover-upload"
              className="aria-disabled:opacity-50"
            >
              {uploading ? (
                <Upload className="size-4 motion-safe:animate-pulse" />
              ) : (
                <ImagePlus className="size-4" />
              )}
            </Button>
            <Button
              variant="ghost"
              size={null}
              aria-label={t`Replace ${keyName}`}
              {...heldControlProps(uploadsHold)}
              {...busyControlProps}
              data-testid="page-cover-preview"
              data-kind={preview === null ? resolved.kind : 'picked'}
              onClick={pickFile}
              className={cn(
                'relative h-7 w-12 overflow-hidden rounded-sm text-xs aria-disabled:opacity-50 aria-disabled:hover:bg-transparent pointer-coarse:h-10',
                preview === null && resolved.kind === 'unsupported' && 'text-muted-foreground/60',
              )}
            >
              {preview?.kind === 'picked' ? null : (
                <PageCoverPreviewContent
                  resolved={resolved}
                  assetPath={coverPath}
                  version={coverVersion}
                  onSettled={preview?.handedOff}
                />
              )}
              {preview === null ? null : (
                <PickedCoverImage
                  file={preview.file}
                  className={cn(
                    'h-full w-full object-cover',
                    preview.kind === 'handing-off' && 'absolute inset-0',
                  )}
                />
              )}
            </Button>
            {resolved.kind !== 'unsupported' && field.value !== '' ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t`Clear ${keyName}`}
                onClick={clearCover}
                data-testid="page-cover-clear"
              >
                <X className="size-4" />
              </Button>
            ) : null}
            <input // oxlint-disable-line ok/no-raw-html-interactive-element -- hidden: the buttons beside it open its file picker.
              ref={fileInputRef}
              type="file"
              accept={ALLOWED_IMAGE_MIME_TYPES.join(',')}
              className="hidden"
              aria-hidden
              tabIndex={-1}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.currentTarget.value = '';
                if (file) void handleFile(file);
              }}
            />
          </>
        )}
      </div>
      <div
        className={waiting ? 'text-muted-foreground text-xs' : 'sr-only'}
        role="status"
        data-page-cover-status=""
        data-testid={waiting ? 'page-cover-waiting' : undefined}
      >
        {waiting ? i18n._(WAITING_TO_UPLOAD_MESSAGE) : null}
      </div>
      {uploadsHold !== null ? (
        <div id={uploadsHold.reasonId} className="text-muted-foreground text-xs">
          {uploadsHold.reason}
        </div>
      ) : null}
      {action.state.kind === 'failed' ? (
        <div
          className="text-destructive text-xs"
          role={action.state.announcedByToast ? undefined : 'alert'}
        >
          {action.state.message}
        </div>
      ) : null}
    </div>
  );
}

interface PreviewSource {
  readonly assetPath: string | null;
  readonly version: AssetVersion;
}

function PageIconPreviewContent({
  resolved,
  assetPath,
  version,
}: PreviewSource & { resolved: ReturnType<typeof resolvePageIcon> }) {
  const link = useHeldImageLinkFor(resolved.kind === 'path' ? assetPath : null, version);
  if (resolved.kind === 'emoji') {
    return <span>{resolved.value}</span>;
  }
  if ((resolved.kind === 'url' || resolved.kind === 'path') && !link?.failed) {
    return (
      <img
        key={link?.attempt}
        src={link ? link.src : resolved.value}
        onLoad={link ? (event) => link.loaded(event.currentTarget.src) : undefined}
        onError={link ? (event) => link.loadFailed(event.currentTarget.src) : undefined}
        alt=""
        className="h-full w-full rounded-md object-cover"
        draggable={false}
        referrerPolicy="no-referrer"
      />
    );
  }
  return <Smile className="size-4" aria-hidden />;
}

function PageCoverPreviewContent({
  resolved,
  assetPath,
  version,
  onSettled,
}: PreviewSource & { resolved: ReturnType<typeof resolvePageCover>; onSettled?: () => void }) {
  const link = useHeldImageLinkFor(resolved.kind === 'path' ? assetPath : null, version);
  const coverFailed = link?.failed === true;

  useEffect(() => {
    if (coverFailed) onSettled?.();
  }, [coverFailed, onSettled]);

  if ((resolved.kind === 'url' || resolved.kind === 'path') && !link?.failed) {
    return (
      <img
        key={link?.attempt}
        src={link ? link.src : resolved.value}
        onLoad={(event) => {
          link?.loaded(event.currentTarget.src);
          onSettled?.();
        }}
        onError={(event) => {
          link?.loadFailed(event.currentTarget.src);
          if (link === null) onSettled?.();
        }}
        alt=""
        className="h-full w-full object-cover"
        draggable={false}
        referrerPolicy="no-referrer"
      />
    );
  }
  return <ImagePlus className="size-4" aria-hidden />;
}
