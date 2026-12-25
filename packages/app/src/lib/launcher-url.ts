export async function signOutSucceeded(response: Response | null): Promise<boolean> {
  if (response === null) return false;
  if (response.status === 401) return true;
  if (!response.ok) return false;
  const body: unknown = await response.json().catch(() => null);
  return typeof body === 'object' && body !== null && 'success' in body && body.success === true;
}

export function launcherAfterSignOut(origin: string = window.location.origin): string {
  return new URL('/', origin).href;
}
