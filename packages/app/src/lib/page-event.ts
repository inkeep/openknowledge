const outsideBrowser = new EventTarget();

export function pageTarget(): EventTarget {
  return typeof window === 'undefined' ? outsideBrowser : window;
}

export function pageEvent<Detail = void>(name: string) {
  return {
    emit(detail: Detail, target: EventTarget = pageTarget()): boolean {
      return !target.dispatchEvent(new CustomEvent(name, { detail, cancelable: true }));
    },
    subscribe(
      onEvent: (detail: Detail) => unknown,
      target: EventTarget = pageTarget(),
    ): () => void {
      const listener = (event: Event) => {
        if (onEvent((event as CustomEvent<Detail>).detail) !== false) event.preventDefault();
      };
      target.addEventListener(name, listener);
      return () => target.removeEventListener(name, listener);
    },
  };
}
