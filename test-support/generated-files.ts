import { declares } from './read-declarations-match.ts';

export type GeneratedFiles = {
  readonly producer: string;
  readonly sources: readonly string[];
  readonly outputs: readonly string[];
};

// WARN: scripts/tests-by-name knows this function by its name, so rename it there too. Inside its call, and in a test that calls it with import.meta, it follows an address (`new URL(…, import.meta.url)`, `require`) and no path that is only named. A test that makes that call takes each file it opens through an import or an address or declares its reads, because nothing turns red when it starts to open one that it only names.
export const namedNotOpened = <Value>(value: Value): Value => value;

export const GENERATED_FILES: readonly GeneratedFiles[] = namedNotOpened([
  {
    producer: 'docs/scripts/generate-code-pages.ts',
    sources: [
      'docs/scripts/generate-code-pages.ts',
      'docs/src/lib/code-pages.ts',
      'packages/core/src/public-api/errors/names.ts',
      'packages/core/src/public-api/warning-codes.ts',
    ],
    outputs: ['docs/content/errors.mdx', 'docs/content/warnings.mdx'],
  },
  {
    producer: 'packages/app/scripts/compile-i18n-catalogs.ts',
    sources: [
      'packages/app/src/locales/*/messages.po',
      'packages/app/lingui.config.ts',
      'packages/app/scripts/compile-i18n-catalogs.ts',
    ],
    outputs: ['packages/app/src/locales/*/messages.json'],
  },
  {
    producer: 'packages/app/scripts/generate-route-tree.ts',
    sources: [
      'packages/app/src/routes/**',
      'packages/app/vite.routes.ts',
      'packages/app/scripts/generate-route-tree.ts',
    ],
    outputs: ['packages/app/src/routeTree.gen.ts'],
  },
  {
    producer: 'packages/core/scripts/generate-openapi-modules.ts',
    sources: [
      'packages/core/openapi/public-api.v1.json',
      'packages/core/openapi/local-api.v1.json',
      'packages/core/scripts/generate-openapi-modules.ts',
    ],
    outputs: [
      'packages/core/src/public-api-openapi.generated.ts',
      'packages/core/src/local-api-openapi.generated.ts',
    ],
  },
]);

export function isGeneratedOutput(path: string): boolean {
  return GENERATED_FILES.some((entry) => declares({ include: entry.outputs }, path));
}

export function generatedFrom(path: string): readonly GeneratedFiles[] {
  return GENERATED_FILES.filter((entry) => declares({ include: entry.sources }, path));
}
