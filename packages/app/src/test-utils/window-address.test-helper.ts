export function windowAt(href: string) {
  const location = new URL(href);
  const history: Pick<History, 'state' | 'pushState' | 'replaceState'> = {
    state: null,
    pushState: write,
    replaceState: write,
  };
  function write(state: unknown, _title: string, url?: string | URL | null) {
    Object.assign(history, { state });
    if (url != null) location.href = new URL(url, location).href;
  }
  return { location, history, dispatchEvent: (_event: Event) => true };
}
