import { type SizeLimits, sizeLimitChecks } from './src/build/size-limit-checks.ts';

const limits = {
  startup: '1.69 MB',
  allChunks: '17.02 MB',
  css: '59 kB',
} satisfies SizeLimits;

export default sizeLimitChecks(import.meta.dirname, limits);
