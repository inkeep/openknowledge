import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function staticBuildId(): string | undefined {
  if (process.env.VERCEL === '1') return process.env.VERCEL_DEPLOYMENT_ID;
  if (process.env.NEXT_DEPLOYMENT_ID) return process.env.NEXT_DEPLOYMENT_ID;
  try {
    return readFileSync(join(process.cwd(), '.next', 'BUILD_ID'), 'utf8').trim();
  } catch {
    return undefined;
  }
}
