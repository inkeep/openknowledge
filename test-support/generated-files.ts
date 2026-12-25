import { declares } from './read-declarations-match.ts';

export type GeneratedFiles = {
  readonly producer: string;
  readonly sources: readonly string[];
  readonly outputs: readonly string[];
};

// WARN: scripts/tests-by-name knows this function by its name and follows no path inside its call, so rename it there too.
const namedNotOpened = <Table>(table: Table): Table => table;

export const GENERATED_FILES: readonly GeneratedFiles[] = namedNotOpened([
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
