import type { SharedProps } from 'fumadocs-ui/components/dialog/search';
import Image from 'next/image';
import { usePathname } from 'next/navigation';
import { useEffectEvent, useLayoutEffect, useReducer, useRef, useState } from 'react';
import {
  afterDialogTeardown,
  focusedElement,
  focusOpener,
  isComposing,
  keepSidebarToggleFocus,
  manageDialogFocus,
  searchTrigger,
} from './search-focus';
import { initialSearch, searchIntent } from './search-intent';

const launcherClassName =
  'fixed right-[calc(24px+var(--removed-body-scroll-bar-size,0px))] bottom-6 z-50 text-base/6 font-medium [font-family:var(--font-inter),var(--font-dm-sans),system-ui,sans-serif] [&~main>div:has(>button[data-collapsed="false"])]:invisible [&~main>aside[data-collapsed="true"][class~="opacity-0"]>*]:invisible';

const askButtonClassName =
  'flex cursor-pointer touch-manipulation items-center gap-2 rounded-full border border-[#69a3ff] bg-[#d5e5ff] px-[18px] py-3 text-[#231f20] backdrop-blur-[10px] shadow-[5px_6px_18px_rgb(157_194_255/20%),0_8px_32px_rgb(0_0_0/8%)] dark:border-transparent dark:bg-[#3a3a3a] dark:text-white dark:shadow-none [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[#c9dbff] [@media(hover:hover)_and_(pointer:fine)]:hover:shadow-[6px_8px_22px_rgb(157_194_255/24%),0_10px_36px_rgb(0_0_0/10%)] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-[#484848] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:shadow-none [@media(hover:hover)_and_(pointer:fine)]:motion-safe:transition-transform [@media(hover:hover)_and_(pointer:fine)]:motion-safe:duration-200 [@media(hover:hover)_and_(pointer:fine)]:motion-safe:ease-[ease] [@media(hover:hover)_and_(pointer:fine)]:motion-safe:hover:-translate-y-px [@media(hover:hover)_and_(pointer:fine)]:motion-safe:active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--slide-accent-strong) forced-colors:focus-visible:outline-[Highlight]';

const feedbackClassName =
  'absolute right-0 bottom-[calc(100%+12px)] flex w-max max-w-[min(22rem,100vw-48px)] flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-(--slide-bg-elevated) text-[0.9375rem] text-(--slide-text) has-[button]:border has-[button]:border-(--slide-border) has-[button]:px-4 has-[button]:py-2 has-[button]:shadow-[0_8px_32px_rgb(0_0_0/10%)] [&_:is(button,a)]:inline-flex [&_:is(button,a)]:min-h-10 [&_:is(button,a)]:cursor-pointer [&_:is(button,a)]:items-center [&_:is(button,a)]:text-(--slide-accent-strong) [&_:is(button,a)]:underline [&_:is(button,a)]:underline-offset-[3px] [&_:is(button,a)]:hover:decoration-2 [&_:is(button,a)]:focus-visible:outline-2 [&_:is(button,a)]:focus-visible:outline-offset-2 [&_:is(button,a)]:focus-visible:outline-(--slide-accent-strong)';

type WidgetModule = typeof import('@/components/inkeep-search-and-chat');

let download: Promise<WidgetModule | undefined> | undefined;

function loadWidget() {
  download ??= import('@/components/inkeep-search-and-chat').catch(() => {
    download = undefined;
    return undefined;
  });
  return download;
}

function warmWidget() {
  void loadWidget();
}

function focusTrigger(event: MouseEvent) {
  if (event.target instanceof Element) {
    event.target.closest<HTMLButtonElement>(searchTrigger)?.focus({ preventScroll: true });
  }
}

function warmSearch(event: Event) {
  if (event.target instanceof Element && event.target.matches(searchTrigger)) warmWidget();
}

export function listenForSearchTriggers() {
  const controller = new AbortController();
  const { signal } = controller;
  const capture = { capture: true, signal };
  document.addEventListener('pointerenter', warmSearch, capture);
  document.addEventListener('focus', warmSearch, capture);
  document.addEventListener('click', focusTrigger, capture);
  document.addEventListener('click', keepSidebarToggleFocus, { signal });
  return () => controller.abort();
}

export function SearchDialog({ open, onOpenChange }: SharedProps) {
  const pathname = usePathname();
  const ask = useRef<HTMLButtonElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const [widget, setWidget] = useState<WidgetModule>();
  const [{ phase, request, searchMounted, chatMounted }, dispatch] = useReducer(
    searchIntent,
    initialSearch,
  );

  const providerChanged = useEffectEvent((isOpen: boolean) => {
    if (isOpen) {
      dispatch({
        type: 'activate',
        request: { mode: 'search', pathname, opener: focusedElement() },
      });
    } else if (request?.mode === 'search' && phase !== 'error') {
      dispatch({ type: 'dismiss', request });
    }
  });

  useLayoutEffect(listenForSearchTriggers, []);

  useLayoutEffect(() => {
    providerChanged(open);
  }, [open]);

  useLayoutEffect(() => {
    if (!request) return;
    if (request.pathname !== pathname) {
      dispatch({ type: 'cancel' });
      onOpenChange(false);
      return;
    }
    if (phase === 'open') return manageDialogFocus();
    if (phase === 'returning') {
      onOpenChange(false);
      return afterDialogTeardown(() => {
        if (!focusedElement() && document.hasFocus() && location.pathname === pathname) {
          focusOpener(request.opener, ask.current);
        }
        dispatch({ type: 'cancel' });
      });
    }

    if (phase === 'error')
      feedback.current?.querySelector('button')?.focus({ preventScroll: true });

    const controller = new AbortController();
    const { signal } = controller;
    function cancel() {
      controller.abort();
      dispatch({ type: 'cancel' });
      onOpenChange(false);
    }
    const outside = (event: Event) => {
      const target = event.target;
      if (
        target instanceof Node &&
        !feedback.current?.contains(target) &&
        !request.opener?.contains(target)
      ) {
        cancel();
      }
    };
    const dismissPending = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isComposing(event)) {
        controller.abort();
        dispatch({ type: 'dismiss', request });
      }
    };
    window.addEventListener('keydown', dismissPending, { signal });
    window.addEventListener('pagehide', cancel, { signal });
    if (phase === 'loading') {
      window.addEventListener('blur', cancel, { signal });
      document.addEventListener('pointerdown', outside, { capture: true, signal });
      document.addEventListener('focusin', outside, { capture: true, signal });
      void loadWidget().then((module) => {
        if (signal.aborted) return;
        const focus = focusedElement();
        if (
          location.pathname !== pathname ||
          document.hidden ||
          !document.hasFocus() ||
          (focus && focus !== request.opener && !feedback.current?.contains(focus))
        ) {
          cancel();
        } else if (module) {
          setWidget(module);
          dispatch({ type: 'ready', request });
        } else {
          dispatch({ type: 'failed', request });
          onOpenChange(false);
        }
      });
    }
    return () => controller.abort();
  }, [request, phase, pathname, onOpenChange]);

  const label = request?.mode === 'chat' ? 'Ask AI' : 'search';
  const active = phase === 'open' && request.pathname === pathname ? request : null;
  const Widget = widget?.InkeepSearchAndChat;
  const apiKey = process.env.NEXT_PUBLIC_INKEEP_API_KEY ?? '';

  return (
    <>
      <div className={launcherClassName}>
        <button
          type="button"
          ref={ask}
          className={askButtonClassName}
          aria-haspopup="dialog"
          onPointerEnter={warmWidget}
          onFocus={warmWidget}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onOpenChange(false);
            dispatch({
              type: 'activate',
              request: { mode: 'chat', pathname, opener: event.currentTarget },
            });
          }}
        >
          Ask AI
          <Image src="/ok-logo.png" width={24} height={24} alt="" />
        </button>
        <div ref={feedback} className={feedbackClassName}>
          <span role="status" aria-atomic="true">
            {phase === 'loading' && <span>Loading {label}</span>}
            {phase === 'error' && (
              <span>Couldn’t load {label}. Try again or reload this page.</span>
            )}
          </span>
          {phase === 'error' && (
            <>
              <button
                type="button"
                onClick={() => {
                  focusOpener(request.opener, ask.current);
                  dispatch({ type: 'retry', opener: focusedElement() });
                  onOpenChange(request.mode === 'search');
                }}
              >
                Retry
              </button>
              <button type="button" onClick={() => location.reload()}>
                Reload
              </button>
              <a href="/docs/get-started/overview">Browse docs</a>
            </>
          )}
          {(phase === 'loading' || phase === 'error') && (
            <button type="button" onClick={() => dispatch({ type: 'dismiss', request })}>
              Cancel
            </button>
          )}
        </div>
      </div>
      {Widget &&
        (['search', 'chat'] as const).map((mode) => {
          const mounted = mode === 'search' ? searchMounted : chatMounted;
          return (
            mounted && (
              <Widget
                key={mode}
                apiKey={apiKey}
                pathname={pathname}
                mode={mode}
                open={active?.mode === mode}
                onClose={() => {
                  if (active?.mode === mode) dispatch({ type: 'dismiss', request: active });
                }}
              />
            )
          );
        })}
    </>
  );
}
