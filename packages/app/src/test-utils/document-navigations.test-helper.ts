import { onTestFinished } from 'vitest';

type DocumentNavigation = {
  readonly type: NavigationType;
  readonly url: string;
};

export type DocumentNavigations = {
  readonly all: readonly DocumentNavigation[];
  readonly urls: () => string[];
};

export function resolvedHref(href: string): string {
  return new URL(href, location.href).href;
}

let recording: DocumentNavigation[] | null = null;

navigation.addEventListener('navigate', (event) => {
  if (event.destination.sameDocument) return;
  recording?.push({ type: event.navigationType, url: event.destination.url });
  event.preventDefault();
});

export function recordDocumentNavigations(): DocumentNavigations {
  const all: DocumentNavigation[] = [];
  recording = all;
  onTestFinished(() => {
    if (recording === all) recording = null;
  });
  return { all, urls: () => all.map((entry) => entry.url) };
}
