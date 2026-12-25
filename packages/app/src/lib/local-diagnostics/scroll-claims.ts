const CLAIM_MS = 500;

const claims = new WeakMap<Element, number>();

export function claimScroll(element: Element): void {
  claims.set(element, Math.max(claims.get(element) ?? 0, performance.now() + CLAIM_MS));
}

export function holdScrollClaim(element: Element): () => void {
  claims.set(element, Number.POSITIVE_INFINITY);
  return () => claims.set(element, performance.now() + CLAIM_MS);
}

export function isScrollClaimed(element: Element, now: number): boolean {
  return (claims.get(element) ?? Number.NEGATIVE_INFINITY) >= now;
}
