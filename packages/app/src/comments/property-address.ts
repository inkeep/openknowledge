export interface PropertyPlace {
  readonly key: string;
  readonly path: readonly (string | number)[];
}

export function propertyAddress(key: string, path: readonly (string | number)[]): string {
  let out = key;
  for (const step of path) out += typeof step === 'number' ? `[${step}]` : `.${step}`;
  return out;
}

export function propertyRowPlace(steps: readonly (string | number)[]): string {
  return JSON.stringify(steps);
}
