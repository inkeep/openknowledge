export function nameInitial(name: string): string {
  return Array.from(name.trim().toUpperCase())[0] ?? '';
}
