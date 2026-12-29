import { Trans, useLingui } from '@lingui/react/macro';
import {
  CaseSensitive,
  ChevronDown,
  ChevronUp,
  Replace,
  ReplaceAll,
  WholeWord,
  X,
} from 'lucide-react';
import { type ClipboardEvent, type KeyboardEvent, type RefObject, useId } from 'react';
import { Button } from '@/components/ui/base-button';
import { Toggle } from '@/components/ui/base-toggle';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { shownWordsOfCopy } from '../clipboard/own-clipboard-text';

function pasteAsShown(event: ClipboardEvent<HTMLInputElement>) {
  const words = shownWordsOfCopy(event.clipboardData);
  if (words === undefined) return;
  event.preventDefault();
  // oxlint-disable-next-line typescript/no-deprecated -- execCommand is the only way to edit a text field that keeps the browser's undo history
  document.execCommand('insertText', false, words);
}

interface FindReplaceBarProps {
  findInputRef: RefObject<HTMLInputElement | null>;
  query: string;
  replace?: {
    value: string;
    open: boolean;
    enabled: boolean;
    onChange: (replacement: string) => void;
    onOpenChange: (open: boolean) => void;
    current: () => void;
    all: () => void;
  };
  caseSensitive: boolean;
  wholeWord: boolean;
  current: number;
  total: number;
  inComment: boolean;
  context?: string;
  onQueryChange: (query: string) => void;
  onCaseSensitiveChange: (caseSensitive: boolean) => void;
  onWholeWordChange: (wholeWord: boolean) => void;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
}

export function FindReplaceBar({
  findInputRef,
  query,
  replace,
  caseSensitive,
  wholeWord,
  current,
  total,
  inComment,
  context,
  onQueryChange,
  onCaseSensitiveChange,
  onWholeWordChange,
  onNext,
  onPrevious,
  onClose,
}: FindReplaceBarProps) {
  const { t } = useLingui();
  const findId = useId();
  const hasQuery = query.length > 0;
  const hasMatch = total > 0;
  const statusText = !hasQuery ? '' : !hasMatch ? t`No results` : `${current} / ${total}`;

  function handleFindKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (isNativeImeCompositionKey(event.nativeEvent)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) onPrevious();
      else onNext();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  }

  function handleReplaceKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault();
      replace?.current();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  }

  return (
    <search
      data-testid="find-replace-bar"
      data-find-current={current}
      data-find-total={total}
      aria-label={replace ? t`Find and replace` : t`Find`}
      className="subtle-scrollbar pointer-events-auto flex max-w-[min(100%,720px)] overflow-y-auto max-sm:w-full @max-2xl:flex-wrap @max-sm:pointer-coarse:gap-x-0 touch-manipulation items-center gap-1 rounded-[calc(var(--radius)+2px)] border border-input bg-popover/95 p-1 text-popover-foreground shadow-md shadow-black/10 backdrop-blur"
    >
      <label className="sr-only" htmlFor={findId}>
        <Trans>Find</Trans>
      </label>
      <InputGroup className="h-7 w-56 rounded-[min(var(--radius-md),12px)] min-w-40 @max-2xl:flex-1 @max-xs:min-w-full">
        <InputGroupInput
          ref={findInputRef}
          id={findId}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={handleFindKeyDown}
          onPaste={pasteAsShown}
          placeholder={t`Find`}
          autoComplete="off"
          spellCheck={false}
          className="h-7 px-2 text-sm"
        />
        <InputGroupAddon align="inline-end" className="gap-0.5">
          <Tooltip disableHoverablePopup>
            <TooltipTrigger
              render={
                <Toggle
                  variant="segmented"
                  size="sm"
                  aria-label={t`Match case`}
                  pressed={caseSensitive}
                  onPressedChange={onCaseSensitiveChange}
                  className="size-6 min-w-6 px-0"
                />
              }
            >
              <CaseSensitive aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <Trans>Match case</Trans>
            </TooltipContent>
          </Tooltip>

          <Tooltip disableHoverablePopup>
            <TooltipTrigger
              render={
                <Toggle
                  variant="segmented"
                  size="sm"
                  aria-label={t`Whole word`}
                  pressed={wholeWord}
                  onPressedChange={onWholeWordChange}
                  className="size-6 min-w-6 px-0"
                />
              }
            >
              <WholeWord aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <Trans>Whole word</Trans>
            </TooltipContent>
          </Tooltip>
        </InputGroupAddon>
      </InputGroup>

      <span
        role="status"
        aria-live="polite"
        className="min-w-14 px-1 text-right max-sm:min-w-0 max-sm:empty:sr-only @max-xs:me-auto @max-sm:pointer-coarse:px-0 text-muted-foreground text-xs tabular-nums shrink-0"
      >
        {statusText}
        {hasMatch && context && <span className="sr-only"> {context}</span>}
        {hasMatch && inComment ? <span className="sr-only"> {t`in a comment`}</span> : null}
      </span>

      <Tooltip disableHoverablePopup>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t`Previous match`}
              disabled={!hasMatch}
              onClick={onPrevious}
            />
          }
        >
          <ChevronUp data-icon="inline-start" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <Trans>Previous match</Trans>
        </TooltipContent>
      </Tooltip>

      <Tooltip disableHoverablePopup>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t`Next match`}
              disabled={!hasMatch}
              onClick={onNext}
            />
          }
        >
          <ChevronDown data-icon="inline-start" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <Trans>Next match</Trans>
        </TooltipContent>
      </Tooltip>

      {replace && (
        <Tooltip disableHoverablePopup>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant={replace.open ? 'secondary' : 'ghost'}
                size="icon-sm"
                aria-label={replace.open ? t`Hide replace` : t`Show replace`}
                aria-expanded={replace.open}
                aria-controls={replace.open ? 'ok-replace-input' : undefined}
                onClick={() => replace.onOpenChange(!replace.open)}
              />
            }
          >
            <Replace data-icon="inline-start" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {replace.open ? <Trans>Hide replace</Trans> : <Trans>Show replace</Trans>}
          </TooltipContent>
        </Tooltip>
      )}

      {replace?.open ? (
        <>
          <div aria-hidden="true" className="hidden basis-full @max-2xl:block" />
          <label className="sr-only" htmlFor="ok-replace-input">
            <Trans>Replace</Trans>
          </label>
          <Input
            id="ok-replace-input"
            value={replace.value}
            onChange={(event) => replace.onChange(event.target.value)}
            onKeyDown={handleReplaceKeyDown}
            onPaste={pasteAsShown}
            placeholder={t`Replace`}
            autoComplete="off"
            spellCheck={false}
            className="h-7 w-48 rounded-[min(var(--radius-md),12px)] px-2 text-sm shadow-none focus-visible:ring-2 min-w-32 @max-2xl:flex-1"
          />

          <Tooltip disableHoverablePopup>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t`Replace current match`}
                  disabled={!replace.enabled}
                  onClick={replace.current}
                />
              }
            >
              <Replace data-icon="inline-start" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <Trans>Replace current match</Trans>
            </TooltipContent>
          </Tooltip>

          <Tooltip disableHoverablePopup>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t`Replace all matches`}
                  disabled={!replace.enabled}
                  onClick={replace.all}
                />
              }
            >
              <ReplaceAll data-icon="inline-start" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <Trans>Replace all matches</Trans>
            </TooltipContent>
          </Tooltip>
        </>
      ) : null}

      <Tooltip disableHoverablePopup>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t`Close find`}
              onClick={onClose}
            />
          }
        >
          <X data-icon="inline-start" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <Trans>Close</Trans>
        </TooltipContent>
      </Tooltip>
    </search>
  );
}
