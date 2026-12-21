export function lintAtProductionPaths(
  fixtures: Record<string, string>,
  options?: {
    monorepoFiles?: string[];
    monorepoFixtures?: Record<string, string>;
    lintInputs?: Record<string, string>;
    env?: NodeJS.ProcessEnv;
  },
): {
  status: number;
  linted: number;
  planted: number;
  fires: Array<{
    file: string;
    line?: number;
    column?: number;
    code?: string;
    severity: string;
    message: string;
  }>;
};

export function scopedFilesMissing(files: string[]): string[];
