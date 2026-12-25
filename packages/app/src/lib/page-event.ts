const outsideBrowser = new EventTarget();

export function pageTarget(): EventTarget {
  return typeof window === 'undefined' ? outsideBrowser : window;
}

export function pageEvent<Detail = void>(name: string) {
  return {
    emit(detail: Detail, target: EventTarget = pageTarget()): void {
      target.dispatchEvent(new CustomEvent(name, { detail }));
    },
    subscribe(onEvent: (detail: Detail) => void, target: EventTarget = pageTarget()): () => void {
      const listener = (event: Event) => onEvent((event as CustomEvent<Detail>).detail);
      target.addEventListener(name, listener);
      return () => target.removeEventListener(name, listener);
    },
  };
}
