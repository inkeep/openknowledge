import { argv, env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { PRODUCTION_CLOUD_ORIGIN } from '../../core/src/constants/origins.ts';
import { publicApiSpecification } from '../../core/src/public-api/openapi-reference.ts';
import {
  bullet,
  checkerGit,
  type PublicApiDocument,
  publicApiBreaks,
  showAtRevision,
  workflowCommandData,
} from './cloud-tool-contract.ts';

const LIVE_CONTRACT_URL = `${PRODUCTION_CLOUD_ORIGIN}/v1/openapi.json`;
const LIVE_READ_TIMEOUT_MS = 60_000;

export interface Promotion {
  readonly tag: string;
  readonly betaContract: string;
  readonly readLiveContract: () => Promise<string>;
  readonly mismatchReason: string;
}

export interface PromotionVerdict {
  readonly exitCode: 0 | 1;
  readonly log: string;
}

export async function judgePromotion({
  tag,
  betaContract,
  readLiveContract,
  mismatchReason,
}: Promotion): Promise<PromotionVerdict> {
  const beta = publicApiSpecification(JSON.parse(betaContract)) as PublicApiDocument;
  const mismatch = (headline: string, findings: string, remedy: string): PromotionVerdict =>
    mismatchReason === ''
      ? {
          exitCode: 1,
          log: [
            `::error::${workflowCommandData(headline)}`,
            findings,
            remedy,
            `To promote it anyway, run this again with beta_tag=${tag} and cloud_mismatch_reason.`,
          ].join('\n'),
        }
      : {
          exitCode: 0,
          log: [
            `::warning::${workflowCommandData(`${headline} Promoting anyway: ${mismatchReason}`)}`,
            findings,
          ].join('\n'),
        };

  let live: PublicApiDocument;
  try {
    live = JSON.parse(await readLiveContract()) as PublicApiDocument;
  } catch (failure) {
    return mismatch(
      `Could not compare ${tag} with live Cloud. ${failure}.`,
      inspect(failure),
      `Run this again once ${LIVE_CONTRACT_URL} answers with the API contract.`,
    );
  }

  const differences = publicApiBreaks(beta, live);
  if (differences.length === 0)
    return {
      exitCode: 0,
      log: `Live Cloud fits ${tag}: compared ${Object.keys(beta.paths ?? {}).length} API paths and found nothing that can break the app.`,
    };
  return mismatch(
    `Live Cloud does not fit ${tag}: ${differences.length} differences that can break the app for everyone on stable.`,
    bullet(differences),
    'If Cloud is behind this beta, deploy Cloud first. If Cloud is ahead of it, promote a newer beta.',
  );
}

async function readLiveContract(): Promise<string> {
  const reply = await fetch(LIVE_CONTRACT_URL, {
    signal: AbortSignal.timeout(LIVE_READ_TIMEOUT_MS),
  });
  if (!reply.ok) throw new Error(`${LIVE_CONTRACT_URL} answered ${reply.status}`);
  return reply.text();
}

async function main(): Promise<void> {
  const [tag, commit] = argv.slice(2);
  if (tag === undefined || commit === undefined)
    throw new Error('Usage: beta-fits-cloud.ts <beta tag> <beta commit>');
  const contract = showAtRevision(checkerGit(), commit, '../core/openapi/public-api.v1.json');
  if (!contract.ok)
    throw new Error(`Could not read the API contract of ${tag}: ${contract.stderr}`);
  const { exitCode, log } = await judgePromotion({
    tag,
    betaContract: contract.stdout,
    readLiveContract,
    mismatchReason: (env.CLOUD_MISMATCH_REASON ?? '').trim(),
  });
  process.stdout.write(`${log}\n`);
  process.exitCode = exitCode;
}

if (fileURLToPath(import.meta.url) === argv[1]) await main();
