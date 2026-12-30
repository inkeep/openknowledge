import { type ExecToolResult, execToolConfig } from '../definitions/exec.ts';
import { LEGACY_EXEC_NAME } from '../definitions/exec-enrichment.ts';

export type { ExecToolResult } from '../definitions/exec.ts';

import { posix } from 'node:path';
import {
  ASSET_RENAME_REFERENCE_CEILING,
  formatDocumentVersion,
  LINK_CANDIDATE_PAGE_CAP,
  OPENKNOWLEDGE_DIR,
  parseDocumentVersion,
  RETIRED_CONFIG_DIR,
} from '@inkeep/openknowledge-core';
import { cloudPageAddress } from '@inkeep/openknowledge-core/cloud-brain-url';
import { BRAIN_FULL_AGENT_MESSAGE } from '@inkeep/openknowledge-core/cloud-constants';
import { reservedAppFolderOf } from '@inkeep/openknowledge-core/constants/cc1';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  capacityWarningOf,
  replyWarnings,
  type Warning,
} from '@inkeep/openknowledge-core/public-api';
import {
  escapeNameForDisplay,
  escapeStrayTagCharactersInNames,
} from '@inkeep/openknowledge-core/unsafe-name-characters';
import { holdOfHostWrite } from '../../../agent-write-outcome.ts';
import {
  ASSET_REFERENCE_NEEDLES_PER_READ,
  assetReferenceNeedles,
} from '../../../asset-reference-candidates.ts';
import {
  accentHint,
  BINARY_READ_REASON,
  BRAIN_ROOT,
  NOT_UTF8_READ_REASON,
  PREVIOUS_PROJECT_ROOT,
} from '../../../bash/brain-shell.ts';
import { MAX_EXEC_WRITTEN_FILES } from '../../../bash/commit-staged.ts';
import type { SeenHeadVersion } from '../../../bash/connection-views.ts';
import {
  ASSET_LINK_SEARCH_LIMIT,
  type AssetReadNote,
  type AssetReadOutcome,
  type StagedChanges,
} from '../../../bash/crdt-fs.ts';
import type { ExecCallOutcome } from '../../../bash/exec-call.ts';
import type { ExecLinkRewrite, ExecReport } from '../../../bash/exec-report.ts';
import {
  NOTHING_APPLIED,
  type Refusal,
  type RefusalCode,
  refusedNamePreview,
} from '../../../bash/refusals.ts';
import { publicEditWarnings } from '../../../brain-responses.ts';
import type {
  CommentsApiProviders,
  CommentsAuthorityContext,
} from '../../../comments/providers.ts';
import { heldSaveDetail, UNNAMED_HOLD_DETAIL } from '../../../held-save-detail.ts';
import { SAVE_HELD_TITLE } from '../../../http/agent-write-response.ts';
import { UnconfirmedSaveError } from '../../../operation-error-kind.ts';
import { getLogger } from '../../../runtime-logger.ts';
import {
  linksNotRewrittenClause,
  SKIPPED_LINK_PAGE_DESCRIPTIONS,
} from '../../../services/store-rename-references.ts';
import {
  isBrainStorageFullError,
  readCapacityNotice,
  StorageLimitReachedError,
} from '../../../storage/brain-capacity.ts';
import {
  ExecNamesUnreadableError,
  QUARANTINED_PAGE_DETAIL,
  RENAME_CANDIDATE_BYTE_BUDGET,
  type StoredHeadVersion,
} from '../../../storage/providers.ts';
import { STORED_FILE_DOCUMENT_NAME_REASON } from '../../../stored-file-document-name.ts';
import { ADVISORY_BYTE_BUDGET, ENRICHMENT_BYTE_BUDGET, fitToByteBudget } from '../shared/budget.ts';
import { type BrainExecDeps, callSignal, runCallerCommand } from '../shared/commit.ts';
import {
  BASE_PATH_TOO_LONG,
  CWD_TOO_LONG,
  currentMountPath,
  longerThan,
  mountedPathTooLong,
} from '../shared/mount-root.ts';
import { isForwardedCall } from '../shared/page-guidance.ts';
import {
  brainPath,
  brainRelative,
  LISTED_PATHS_LIMIT,
  listPaths,
  quoteForShell,
} from '../shared/paths.ts';
import { MAX_MCP_TOOL_INPUT_ELEMENTS } from '../shared/request-body.ts';
import { type BrainMcpServer, type ToolRequestExtra, toolResult } from '../shared/result.ts';
import { toolActionRefusal, toolBrainRefusal } from '../shared/run.ts';
import type { ToolError } from '../shared/schemas.ts';
import {
  ANSWERED_VERSIONS_LIMIT,
  type ShownVersions,
  shownVersionsMeta,
  shownVersionsOf,
} from '../shared/shown-versions.ts';
import { storageQuotaExceededMessage } from '../shared/upload-answers.ts';
import { type AttachedImage, deliverFiles, withImages } from './exec-files.ts';

const log = getLogger('mcp:brain-exec');

function reservedPathMessage(path: string, relPath: string): string {
  const folder = reservedAppFolderOf(relPath);
  return folder === undefined
    ? `Refused: ${path} is reserved; ${OPENKNOWLEDGE_DIR}/, ${RETIRED_CONFIG_DIR}/ and .git/ are not writable.`
    : `Refused: ${path} is inside ${BRAIN_ROOT}/${folder}, a root folder reserved for the app, so nothing can be written there. Write it outside ${BRAIN_ROOT}/${folder}, or use another folder name.`;
}

function outsideHint(path: string): string {
  const current = currentMountPath(path);
  return current === undefined
    ? ''
    : ` The brain is at ${BRAIN_ROOT}, the folder earlier releases called ${PREVIOUS_PROJECT_ROOT}: write ${current} instead.`;
}

const LINK_TARGET_FIX =
  'Give the link another target, or place it where its target resolves somewhere allowed.';

function linkTargetMessage(path: string, target: string, cause: string): string {
  return `Refused: ${path} would link to ${escapeNameForDisplay(target)}, ${cause} ${LINK_TARGET_FIX}`;
}

function nestedBrainMessage(path: string, nestedBrain: string, relPath: string): string {
  const root = escapeNameForDisplay(brainPath(nestedBrain));
  if (relPath === nestedBrain)
    return `Refused: ${path} is a nested brain, a separate brain inside this one, so this brain cannot change it. Open ${root} as its own brain to change it.`;
  return relPath.startsWith(`${nestedBrain}/`)
    ? `Refused: ${path} belongs to the nested brain at ${root}, a separate brain inside this one, so this brain cannot change it. Open ${root} as its own brain to change it.`
    : `Refused: ${path} contains the nested brain at ${root}, a separate brain inside this one, so this command cannot move or delete ${path} as a whole. Leave ${root} out, or open it as its own brain.`;
}

function readForRewrite(path: string): string {
  return `First run \`cat ${quoteForShell(path)}\` as a command of its own, so that you see its whole text. Then write the page in a second command: keep everything in it that is new to you, and pass its \`version\` in \`base\`. Reading the page inside the command that replaces it doesn't show it to you and would erase those changes. If it won't fit, build the new text from the page and replace it in the same command.`;
}

const REFUSAL_MESSAGES: Readonly<
  Record<
    Exclude<RefusalCode, 'storage-quota-exceeded'>,
    (
      path: string,
      detail: string | undefined,
      relPath: string,
      op: string,
      linkTarget: string | undefined,
    ) => string
  >
> = {
  'outside-brain': (path, detail, relPath, _op, linkTarget) =>
    linkTarget !== undefined
      ? linkTargetMessage(
          path,
          linkTarget,
          detail === undefined
            ? `outside the brain (${BRAIN_ROOT}). A link target must be a relative path that stays inside the brain, or a path under ${BRAIN_ROOT}.`
            : `which resolves into the nested brain at ${escapeNameForDisplay(brainPath(detail))}, a separate brain inside this one; a link cannot point into another brain.`,
        )
      : detail === undefined
        ? `Refused: ${path} is outside the brain (${BRAIN_ROOT}).${outsideHint(path)}`
        : nestedBrainMessage(path, detail, relPath),
  'reserved-path': (path, _detail, relPath, _op, linkTarget) =>
    linkTarget === undefined
      ? reservedPathMessage(path, relPath)
      : linkTargetMessage(
          path,
          linkTarget,
          `which resolves into ${OPENKNOWLEDGE_DIR}/, ${RETIRED_CONFIG_DIR}/, .git/ or a root folder reserved for the app; a link cannot point there.`,
        ),
  'secret-path': (path, _detail, _relPath, _op, linkTarget) =>
    linkTarget === undefined
      ? `Refused: ${path} names a credentials file or folder, such as .env, .envrc, id_rsa or .ssh/; credentials stay on the user's computer and are not stored in the brain. If this file holds no credentials, write it under another name.`
      : linkTargetMessage(
          path,
          linkTarget,
          "which resolves to a credentials file or folder, such as .env, .envrc, id_rsa or .ssh/; credentials stay on the user's computer, so a link cannot point at one.",
        ),
  'ignored-path': (path) =>
    `Refused: ${path} is a name sync treats as a temporary file, such as a ._ AppleDouble file or an atomic-write temp file, so it is not stored in the brain. Choose another name.`,
  'invalid-name': (path, detail) =>
    detail === undefined
      ? `Refused: ${path} is not a valid name here. Choose another file or folder name.`
      : `Refused: ${path}. ${escapeNameForDisplay(detail)}`,
  'binary-unsupported': (path, detail) =>
    detail === undefined
      ? `Refused: ${path} would hold binary content; only text files are supported.`
      : `Refused: ${path} has invalid incoming Markdown text. ${detail} The offset refers to the incoming file text, not the shell command.`,
  'invalid-markdown-content': (path, detail) =>
    `Refused: ${path} has invalid incoming Markdown text. ${detail ?? ''} The offset refers to the incoming file text, not the shell command.`,
  'invalid-frontmatter': (path, detail) =>
    `Refused: ${path} would leave its frontmatter (the page's properties) unreadable, so nothing the command changed was saved. ${detail ?? ''}`,
  'symlink-unsupported': (path, detail) =>
    detail === undefined
      ? `Refused: ${path} would be a hard link. Hard links are not supported; use ln -s for a symlink.`
      : `Refused: ${path} is a link, so it isn't synced. ${detail}`,
  'symlink-loop': (path, _detail, _relPath, _op, linkTarget) =>
    linkTarget === undefined
      ? `Refused: ${path} would be a link that loops back on itself or into its own folder; links follow at most 40 hops.`
      : linkTargetMessage(
          path,
          linkTarget,
          'which leads back to the link itself or to a folder that contains it; links follow at most 40 hops.',
        ),
  'symlink-kind-mismatch': (path, _detail, _relPath, _op, linkTarget) =>
    linkTarget === undefined
      ? `Refused: ${path} would link a page to something that is not a page, or a file or folder to a page. A link named like a page (.md or .mdx) must point at a page.`
      : linkTargetMessage(
          path,
          linkTarget,
          'which is not a page while the link is named like one, or is a page while the link is not. A link named like a page (.md or .mdx) must point at a page.',
        ),
  'document-too-large': (path, detail) =>
    detail === QUARANTINED_PAGE_DETAIL
      ? `Refused: ${path}. ${detail}`
      : `Refused: ${path} exceeds a size limit. ${detail ?? ''}`,
  'staged-too-large': (path) =>
    `Refused: writing ${path} would take this command's changes over the 24 MiB limit for one command. A single file over 24 MiB cannot be written with exec: add it by uploading it. Otherwise write ${path} in its own command, or split the changes across smaller commands.`,
  'too-many-files': (_path, detail) =>
    `Refused: this command writes ${detail ?? `more than ${MAX_EXEC_WRITTEN_FILES}`} files, over the limit of ${MAX_EXEC_WRITTEN_FILES} for one command. Split it into commands that each write at most ${MAX_EXEC_WRITTEN_FILES} files.`,
  'name-collision': (path, detail) =>
    detail !== undefined
      ? `Refused: ${path} already exists. ${detail}`
      : `Refused: ${path} collides with an existing file or folder of the same name.`,
  'same-file': (path) => `Refused: ${path} would be moved onto itself.`,
  'read-failed': (path) => `Reading ${path} failed; retry the command.`,
  'base-unavailable': (path) =>
    `Reading the earlier version of ${path} that this command builds on failed because the brain's history is temporarily unavailable; retry the command.`,
  'base-unreadable': (path, base) =>
    `Refused: ${base === undefined ? `the earlier version of ${path} that this command builds on can no longer be read` : `the base version you passed for ${path} (\`${escapeNameForDisplay(base)}\`) can't be read`}. Read ${path} again and pass the \`version\` from that read as its \`base\`.`,
  'output-too-large': (path) =>
    path === ''
      ? `Output exceeded 512 KiB, or more than 8 MiB passed through the command's pipes and redirects or was built by one command, such as \`printf -v\` into a variable. Pipe a long final output through \`head\`. A \`head\` stops a streaming \`grep\`, \`egrep\` or \`fgrep\` early, but \`rg\` and buffering stages such as \`sort\` still count the whole output: narrow the path or use \`grep -rIl\` for recursive searches, \`grep -m\` for matches within one file, or the search tool when offered. Split a large write into several commands.`
      : `Refused: writing ${path} took more than 8 MiB through this command's pipes and redirects, the limit for one command. Add a file this large by uploading it. Otherwise write ${path} in parts under 8 MiB, one command each.`,
  'exec-budget-exceeded': (_path, limit, _relPath, op) =>
    op === 'html-to-markdown'
      ? `html-to-markdown hit the limit of ${limit ?? 'its HTML conversion budget'}. Split the HTML into sections and convert each section with its own command.`
      : op === 'rename' && limit === undefined
        ? `The move hit a link-check limit: more than ${LINK_CANDIDATE_PAGE_CAP.toLocaleString('en-US')} documents mention the moved names, the documents one batch of search terms finds hold more than ${RENAME_CANDIDATE_BYTE_BUDGET / (1024 * 1024)} MiB of text, or the moved names have too many spellings to check for links. Make a smaller move. For directly moved files and moved folders, collect each basename as written and in Unicode NFC and NFD, plus the percent-encoded form of each. Deduplicate identical strings across all moves; the combined set may contain at most ${ASSET_LINK_SEARCH_LIMIT} spellings. For example, "logo.png" contributes 1 spelling, "my logo.png" contributes 2 spellings, and "café.png" contributes 4 spellings. Filenames carried inside a moved folder add no spellings to this limit. Folder searches check the folder name and every carried filename, including encoded forms, in batches of at most ${ASSET_REFERENCE_NEEDLES_PER_READ} search terms. The same candidate-document limit applies to the distinct documents across all batches, the text limit applies to each batch on its own, and every batch shares the command's 60-second deadline. Common folder or carried filenames can exceed the document limit, so moving only the files needed can check fewer documents. A move that only waits on documents still being indexed is refused with \`links-not-ready\` instead.`
        : `The command hit the limit of ${limit ?? 'shell operations in one call (such as loop iterations or commands) or the separate limit of 60 seconds of running time (which includes updating links to moved files)'}. Narrow it to fewer files or a narrower path, a simpler search pattern, a shorter loop, smaller pieces of a large input or a shorter wait, or use the search tool when offered, which returns ranked best matches across the whole brain.`,
  'asset-rename-too-many-references': (path) =>
    `Refused: ${path} is linked from more than ${ASSET_RENAME_REFERENCE_CEILING} documents, too many to rewrite in one command.`,
  'document-in-conflict': (path) =>
    `Refused: ${path} links a moved file but was in conflict, so its links were not rewritten. Only servers from earlier releases refuse a move this way.`,
  'links-not-ready': (path) =>
    `Refused: the documents linking ${path} cannot all be found yet, because recently changed or imported documents are still being indexed, or the brain is still indexing its links after an OpenKnowledge update or import. Run the command again once indexing finishes, which takes longer the larger the brain or import.`,
  'asset-uploading': (path) =>
    `Refused: ${path} is an upload that has not finished. Retry once it finishes, or upload the file again if the upload stopped.`,
  'case-clash': (path, detail) =>
    `Refused: ${path} differs from ${detail === undefined ? 'a name already in its folder' : escapeNameForDisplay(brainPath(detail))} only in letter case or Unicode form, so the two can't share a folder. Choose another name, or rename the existing one.`,
  'page-extension': (path) => `Refused: ${path} ${STORED_FILE_DOCUMENT_NAME_REASON}`,
  'brain-changed': (path) =>
    `Refused: ${path} changed. If you were only moving a file, retry the move unchanged. ${readForRewrite(path)}`,
  'document-busy': (path) =>
    `Refused: a page this command changes, at or under ${path}, is held by other work or is recovering a change that was not proven saved; run the command again shortly.`,
  'cwd-not-found': (path) =>
    `Refused: \`cwd\` ${path} is not a folder in this brain. Pass an existing folder, or omit \`cwd\` for the brain root.`,
  'overwrite-unread': (path) =>
    `Refused: ${path} may hold changes by others that you have not been shown. Nothing was written. ${readForRewrite(path)}`,
};

function refusalError(refusal: Refusal): ToolError {
  const path = brainPath(refusal.path);
  const displayPath = refusal.code === 'invalid-name' ? refusedNamePreview(path, 'path') : path;
  const reason =
    refusal.code === 'storage-quota-exceeded'
      ? storageQuotaExceededMessage(refusal.storage, 'command')
      : REFUSAL_MESSAGES[refusal.code](
          refusal.path === '' ? '' : escapeNameForDisplay(displayPath),
          refusal.detail,
          brainRelative(undefined, path) ?? refusal.path,
          refusal.op,
          refusal.linkTarget,
        );
  return {
    code: refusal.code,
    message: refusal.code === 'overwrite-unread' ? reason : `${reason} ${NOTHING_APPLIED}`,
    retryable: refusal.retryable,
  };
}

function failed(cwd: string, error: ToolError): ExecToolResult {
  return {
    stdout: '',
    exitCode: 1,
    cwd,
    enrichedPaths: [],
    wrote: [],
    unchanged: [],
    advisories: [],
    error,
  };
}

const FILES_READ_LIMIT = 50;

const linkPath = (path: string): string => `/${path}`;

type Notice = Warning;

const PERMISSION_REFUSAL_NAMES = [
  'insufficient-role',
  'workspace-read-only',
  'document-share-only',
  'brain-setting-up',
  'brain-reopening',
  'brain-creation-failed',
  'storage-limit-reached',
] as const;

const RELINK_REFUSAL_CODES: Readonly<Record<string, Warning['code']>> = {
  'connection-unauthorized': 'move_relink_refused_credential',
  ...Object.fromEntries(
    PERMISSION_REFUSAL_NAMES.map((name) => [name, 'move_relink_refused_permission' as const]),
  ),
  'brain-action-superseded': 'move_relink_refused_superseded',
  'brain-action-stale': 'move_relink_refused_stale',
};

const REFUSED_RELINK_REASONS: Readonly<Record<string, string>> = {
  'brain-action-superseded': 'your brain access changed during the command',
  'connection-unauthorized': 'current brain credentials are required to edit the linking documents',
  ...Object.fromEntries(
    PERMISSION_REFUSAL_NAMES.map((name) => [
      name,
      'you lack the brain permission to edit the linking documents',
    ]),
  ),
  'workspace-read-only':
    'this workspace is read-only until a workspace owner subscribes in Billing',
};

const READ_NOTICES: Readonly<
  Record<
    AssetReadOutcome,
    { readonly code: Notice['code']; readonly detail: (paths: string, many: boolean) => string }
  >
> = {
  binary: {
    code: 'file_binary_not_read',
    detail: (paths, many) =>
      many
        ? `Files ${paths} are binary (images, PDFs or other non-text files), so their bytes never enter the shell and reading them there fails with "${BINARY_READ_REASON}". A command that names one directly lists it under filesRead to view or download.`
        : `File ${paths} is binary (an image, PDF or other non-text file), so its bytes never enter the shell and reading it there fails with "${BINARY_READ_REASON}". A command that names it directly lists it under filesRead to view or download.`,
  },
  'not-utf8': {
    code: 'file_binary_not_read',
    detail: (paths, many) =>
      many
        ? `Files ${paths} start as text but are not valid UTF-8 throughout, so they cannot be read or edited in place as text and reading them there fails with "${NOT_UTF8_READ_REASON}". A command that names one directly lists it under filesRead to download.`
        : `File ${paths} starts as text but is not valid UTF-8 throughout, so it cannot be read or edited in place as text and reading it there fails with "${NOT_UTF8_READ_REASON}". A command that names it directly lists it under filesRead to download.`,
  },
  'not-ready': {
    code: 'file_not_ready',
    detail: (paths, many) =>
      many
        ? `Files ${paths} are uploads that have not finished, so they cannot be read yet.`
        : `File ${paths} is an upload that has not finished, so it cannot be read yet.`,
  },
  stopped: {
    code: 'file_not_ready',
    detail: (paths, many) =>
      many
        ? `Files ${paths} are uploads that stopped before they finished, so they cannot be read. Upload each file to its path again.`
        : `File ${paths} is an upload that stopped before it finished, so it cannot be read. Upload the file to that path again.`,
  },
  unreadable: {
    code: 'file_read_failed',
    detail: (paths, many) =>
      `Reading ${paths} failed, so nothing was read from ${many ? 'them' : 'it'}; retry the command.`,
  },
  'not-copied': {
    code: 'file_not_copied',
    detail: (paths, many) =>
      many
        ? `Uploads ${paths} have not finished, so cp skipped them; copy them once they finish.`
        : `Upload ${paths} has not finished, so cp skipped it; copy it once it finishes.`,
  },
  'stopped-not-copied': {
    code: 'file_not_copied',
    detail: (paths, many) =>
      many
        ? `Uploads ${paths} stopped before they finished, so cp skipped them. Upload each file again, then copy it.`
        : `Upload ${paths} stopped before it finished, so cp skipped it. Upload the file again, then copy it.`,
  },
};

function readNotices(notes: readonly AssetReadNote[]): Notice[] {
  return [...Map.groupBy(notes, (note) => note.outcome)].map(([outcome, grouped]) => {
    const { code, detail } = READ_NOTICES[outcome];
    const paths = grouped.map((note) => note.path);
    return { code, detail: detail(listPaths(paths, linkPath), paths.length > 1) };
  });
}

const UNSEARCHED_MOVE_REASONS: Record<ExecReport['unsearchedMoves'][number]['cause'], string> = {
  'search-limit': 'were not searched for links the move broke, past the per-call search limit',
  'search-unavailable':
    'could not be searched for links the move broke, because the search could not run',
};

const REFUSED_REPLAY_REASONS: Record<ExecReport['refusedReplays'][number]['reason'], string> = {
  unavailable:
    "because the brain's history is temporarily unavailable. Read them again later to check them.",
  'version-unreadable':
    'because the version this command checked can no longer be read. Read them again to check them.',
  quarantined:
    "because loading them crashed the brain's server twice, so the brain refuses them from now on; reading them again does not help.",
};

type ActionRefusal = (error: unknown) => ToolError | undefined;

function notRewrittenNotice(
  links: ExecLinkRewrite,
  actionRefusal: ActionRefusal,
): Notice | undefined {
  const { notRewritten } = links;
  if (notRewritten === undefined) return undefined;
  const landed =
    links.rewrittenPages === 0
      ? 'The move landed, but no links to the moved documents were rewritten'
      : `The move landed and links in ${links.rewrittenPages === 1 ? 'one document were' : `${links.rewrittenPages} documents were`} rewritten, but the rest were not`;
  if (notRewritten.reason === 'access_refused') {
    const refusal = actionRefusal(notRewritten.refusal);
    const code = refusal === undefined ? undefined : RELINK_REFUSAL_CODES[refusal.code];
    if (refusal !== undefined && code !== undefined)
      return {
        code,
        detail: refusal.retryable
          ? `${landed} because your brain access could not be confirmed during the command. Do not repeat the move; once your access is confirmed, fix the links listed in advisories.`
          : `${landed} because ${REFUSED_RELINK_REASONS[refusal.code] ?? 'brain access refused the edit'}. Do not repeat the move. The links listed in advisories stay broken until someone with edit access fixes them.`,
      };
  }
  if (
    notRewritten.reason === 'too_many_linking_documents' ||
    notRewritten.reason === 'too_much_linking_text'
  )
    return {
      code: 'move_links_not_rewritten',
      detail: `The move landed, but links from other documents to the moved documents ${listPaths(links.movedPaths)}, and the relative links inside them, were not rewritten: ${linksNotRewrittenClause(notRewritten)}. Fix the links listed in advisories, and grep for the old paths to find the documents linking them.`,
    };
  return {
    code: 'move_link_rewrite_failed',
    detail: `${landed} because ${linksNotRewrittenClause(notRewritten)}. Fix the links listed in advisories.`,
  };
}

function skippedNotice(links: ExecLinkRewrite): Notice | undefined {
  if (links.skipped.length === 0) return undefined;
  const byReason = [...Map.groupBy(links.skipped, (page) => page.reason)].map(
    ([reason, pages]) =>
      `${listPaths(pages.map((page) => page.path))} because ${SKIPPED_LINK_PAGE_DESCRIPTIONS[reason]}`,
  );
  return {
    code: 'move_links_skipped',
    detail: `The move landed, but links to the moved documents were not rewritten in ${byReason.join('; ')}. Fix those links by hand.`,
  };
}

function reportNotices(
  report: ExecReport,
  enrichmentShed: number,
  advisoryShed: number,
  actionRefusal: ActionRefusal,
): Notice[] {
  const notices: Notice[] = [];
  if (report.failure !== undefined) {
    notices.push({
      code: 'exec_report_failed',
      detail: `The command ran and its writes landed, but enrichment and validation could not run: ${report.failure}`,
    });
  }
  const listed = report.enrichedPaths.length - enrichmentShed;
  if (report.readPathCount > listed) {
    notices.push({
      code: 'exec_enrichment_omitted',
      detail: `This command read ${report.readPathCount} files; enrichedPaths lists ${listed} of them, in the order they were read, which can differ from the order of the output. Match them by path, and read the others again for their versions.`,
    });
  }
  if (report.unvalidatedPaths.length > 0) {
    notices.push({
      code: 'exec_advisories_omitted',
      detail: `Link and diagram checks were skipped past the per-call validation budget for ${listPaths(report.unvalidatedPaths)}. Their advisories carry no link or diagram findings.`,
    });
  }
  for (const [reason, remedy] of Object.entries(REFUSED_REPLAY_REASONS)) {
    const refused = report.refusedReplays.filter((replay) => replay.reason === reason);
    if (refused.length === 0) continue;
    notices.push({
      code: 'exec_advisories_omitted',
      detail: `Link and merged-content checks did not run for ${listPaths(refused.map((replay) => replay.path))} ${remedy}`,
    });
  }
  for (const [cause, reason] of Object.entries(UNSEARCHED_MOVE_REASONS)) {
    const moves = report.unsearchedMoves.filter((move) => move.cause === cause);
    if (moves.length === 0) continue;
    const listed = moves.slice(0, LISTED_PATHS_LIMIT);
    const needles = assetReferenceNeedles(new Set(listed.map((move) => move.root)));
    notices.push({
      code: 'exec_advisories_omitted',
      detail: `Documents linking to the old paths ${listPaths(moves.map((move) => move.from))} ${reason}. Links are relative to the document holding them and may drop the .md extension or percent-encode the name, so use \`grep -F\` for ${needles.map((needle) => `\`${needle}\``).join(', ')} and fix the links you find.`,
    });
  }
  if (report.links !== undefined) {
    const notRewritten = notRewrittenNotice(report.links, actionRefusal);
    if (notRewritten !== undefined) notices.push(notRewritten);
    const skipped = skippedNotice(report.links);
    if (skipped !== undefined) notices.push(skipped);
  }
  if (report.failedMoveChecks.length > 0) {
    notices.push({
      code: 'exec_advisories_omitted',
      detail: `Link checks failed for the moved documents ${listPaths(report.failedMoveChecks)}, so links the move broke inside them are not listed. Read them and fix their relative links.`,
    });
  }
  if (advisoryShed > 0) {
    notices.push({
      code: 'exec_advisories_omitted',
      detail: `${advisoryShed} advisory entr${advisoryShed === 1 ? 'y was' : 'ies were'} dropped to keep the response inside its byte budget. Narrow the command and run it again.`,
    });
  }
  return notices;
}

function goneNotices(
  gonePages: Extract<ExecCallOutcome, { readonly kind: 'ran' }>['gonePages'] = [],
): Notice[] {
  return [true, false].flatMap((remade) => {
    const pages = gonePages.filter((page) => page.remade === remade);
    const deleted = pages.flatMap(({ from, now }) => (now === undefined ? [from] : []));
    const moves = pages.flatMap(({ from, now }) =>
      now === undefined
        ? []
        : [
            `${escapeNameForDisplay(brainPath(from))} is now ${escapeNameForDisplay(brainPath(now))}`,
          ],
    );
    const notices: Notice[] = [];
    if (moves.length > 0)
      notices.push({
        code: 'page_moved_since_read',
        detail: `Renamed or moved since the version you passed in \`base\`: ${moves.join(', ')}. ${
          remade
            ? 'This command made a separate file at the old path. Make your change at the new path, then delete the file at the old path if it is not needed.'
            : 'Read or change it at the new path.'
        }`,
      });
    if (deleted.length > 0)
      notices.push({
        code: 'page_deleted_since_read',
        detail: `Deleted since the version you passed in \`base\`: ${listPaths(deleted)}.${remade ? ' This command made a new file there.' : ''}`,
      });
    return notices;
  });
}

function wroteEntries(entries: StagedChanges['wrote']): ExecToolResult['wrote'] {
  return entries.map((entry) => ({
    ...entry,
    path: brainPath(entry.path),
    ...(entry.from === undefined ? {} : { from: brainPath(entry.from) }),
  }));
}

function resultOf(
  outcome: ExecCallOutcome,
  cwd: string,
  actionRefusal: ActionRefusal,
): ExecToolResult {
  switch (outcome.kind) {
    case 'busy':
      return failed(cwd, outcome.error);
    case 'duplicate':
      return {
        stdout: '',
        exitCode: 0,
        cwd,
        enrichedPaths: [],
        wrote: [],
        unchanged: [],
        duplicateOf: outcome.duplicateOf,
        advisories: [],
      };
    case 'refused': {
      const { refusal, respelled } = outcome.run;
      const existing = respelled?.find(
        (path) =>
          refusal.code === 'case-clash' &&
          path === refusal.detail &&
          `${refusal.path.normalize()}/`.startsWith(`${path.normalize()}/`),
      );
      return {
        ...failed(outcome.run.cwd, refusalError(refusal)),
        ...(existing === undefined ? {} : { stderr: accentHint(existing) }),
        exitCode: outcome.run.exitCode,
      };
    }
    case 'ran': {
      const { run, report } = outcome;
      const enriched = fitToByteBudget(
        report.enrichedPaths.map(({ backlinks, ...entry }) => ({
          ...entry,
          path: brainPath(entry.path),
          ...(backlinks === undefined ? {} : { backlinks: backlinks.map(brainPath) }),
        })),
        ENRICHMENT_BYTE_BUDGET,
      );
      const advised = fitToByteBudget(
        report.advisories.map(({ warnings, ...entry }) => ({
          ...entry,
          ...replyWarnings(publicEditWarnings(warnings)),
          path: brainPath(entry.path),
          brokenLinks: entry.brokenLinks.map((link) => ({ ...link })),
        })),
        ADVISORY_BYTE_BUDGET,
      );
      const waiting = Array.from(outcome.waiting ?? []).filter(([, settle]) => !settle.saved);
      const holds = Map.groupBy(waiting, ([, settle]) => {
        const hold = holdOfHostWrite(settle);
        return hold === undefined ? UNNAMED_HOLD_DETAIL : heldSaveDetail(hold.cause, hold);
      });
      const notices: Notice[] = [
        ...Array.from(
          holds,
          ([detail, pages]): Notice => ({
            code: 'page_save_held',
            detail: `${listPaths(pages.map(([path]) => path))}: ${SAVE_HELD_TITLE} ${detail}`,
          }),
        ),
        ...goneNotices(outcome.gonePages),
        ...readNotices(run.assetReads),
        ...reportNotices(report, enriched.omitted, advised.omitted, actionRefusal),
      ];
      if (run.listingIncomplete) {
        notices.push({
          code: 'folder_still_loading',
          detail:
            'Files of this folder are still being read, or downloaded from a cloud drive, so they can be missing from this result and from any copy of the folder. List the folder again in a moment, and compare a copy with it. While the drive is offline, its files stay missing.',
        });
      }
      return {
        stdout: escapeStrayTagCharactersInNames(run.stdout, run.namesWithTagCharacters),
        stderr: escapeStrayTagCharactersInNames(run.stderr, run.namesWithTagCharacters),
        exitCode: run.exitCode,
        cwd: run.cwd,
        enrichedPaths: [...enriched.kept],
        wrote: wroteEntries(run.changes.wrote),
        unchanged: run.changes.unchanged.map((entry) => ({
          ...entry,
          path: brainPath(entry.path),
        })),
        advisories: [...advised.kept],
        ...replyWarnings(notices),
      };
    }
  }
}

const MAX_BASE_VERSION_LENGTH = 256;

function inputLimitReason(
  cwd: string | undefined,
  base: Record<string, string> | undefined,
): string | undefined {
  if (cwd !== undefined && mountedPathTooLong(cwd)) return CWD_TOO_LONG;
  if (base === undefined) return undefined;
  const paths = Object.keys(base);
  if (paths.length > MAX_MCP_TOOL_INPUT_ELEMENTS)
    return `Keep \`base\` to at most ${MAX_MCP_TOOL_INPUT_ELEMENTS} entries.`;
  for (const path of paths) {
    if (mountedPathTooLong(path)) return BASE_PATH_TOO_LONG;
    if (longerThan(base[path], MAX_BASE_VERSION_LENGTH))
      return `Each version in \`base\` can have at most ${MAX_BASE_VERSION_LENGTH} characters. Pass the \`version\` from \`enrichedPaths\`.`;
  }
  return undefined;
}

function baseVersions(
  cwd: string | undefined,
  base: Record<string, string> | undefined,
): Map<string, StoredHeadVersion> | ToolError | undefined {
  if (base === undefined) return undefined;
  const versions = new Map<string, StoredHeadVersion>();
  for (const [path, token] of Object.entries(base)) {
    const target = brainRelative(cwd, path);
    const version = parseDocumentVersion(token);
    if (!target || !version)
      return {
        code: 'invalid-arguments',
        message: `\`base\` entry ${JSON.stringify(path)} ${target ? 'has no valid `version`' : 'names no file in the brain'}. Pass the \`path\` and \`version\` from an earlier read's \`enrichedPaths\`. ${NOTHING_APPLIED}`,
      };
    versions.set(target, version);
  }
  return versions;
}

interface ExecResponse {
  readonly result: ExecToolResult;
  readonly images: readonly AttachedImage[];
  readonly pages?: ReadonlySet<string>;
  readonly shown?: ShownVersions;
  readonly remember?: () => void;
}

function recalledVersions(versions: ShownVersions | undefined): Map<DocumentPath, SeenHeadVersion> {
  return new Map(
    Object.entries(versions ?? {}).flatMap(([path, token]) => {
      const target = brainRelative(undefined, path);
      const version = parseDocumentVersion(token);
      return target && version ? [[storedDocumentPath(target), version] as const] : [];
    }),
  );
}

function shownVersions(
  shown: Extract<ExecCallOutcome, { kind: 'ran' }>['shown'],
): ShownVersions | undefined {
  return (
    shown &&
    Object.fromEntries(
      [...shown]
        .slice(0, ANSWERED_VERSIONS_LIMIT)
        .map(([path, version]) => [
          brainPath(path),
          formatDocumentVersion(version.epoch, version.seq, version),
        ]),
    )
  );
}

async function withFiles(
  deps: BrainExecDeps,
  outcome: ExecCallOutcome,
  result: ExecToolResult,
  attachImages: boolean,
): Promise<ExecResponse> {
  if (outcome.kind !== 'ran' || outcome.run.filesRead.length === 0) return { result, images: [] };
  const { run } = outcome;
  const listed = run.filesRead.slice(0, FILES_READ_LIMIT);
  const delivered = await deliverFiles(
    deps.exec,
    listed,
    attachImages && run.changes.wrote.length === 0,
  );
  const notices: Notice[] = [];
  if (listed.length < run.filesRead.length) {
    notices.push({
      code: 'files_read_omitted',
      detail: `This command named ${run.filesRead.length} binary files, and filesRead lists the first ${listed.length}. Name the rest in another command.`,
    });
  }
  if (delivered.failed.length > 0) {
    const many = delivered.failed.length > 1;
    notices.push({
      code: 'file_not_delivered',
      detail: `Delivering ${listPaths(delivered.failed, linkPath)} failed, so ${many ? 'their entries are' : 'its entry is'} missing a download link or an attached image. Run \`cat\` on ${many ? 'them' : 'it'} again to retry.`,
    });
  }
  if (delivered.declined.length > 0) {
    const many = delivered.declined.length > 1;
    notices.push({
      code: 'file_not_delivered',
      detail: `No download ${many ? 'links' : 'link'} could be made for ${listPaths(delivered.declined, linkPath)}, so ${many ? 'their entries have' : 'its entry has'} none. Running the command again will not change that.`,
    });
  }
  return {
    result: {
      ...result,
      filesRead: delivered.filesRead,
      ...replyWarnings([...(result.warnings ?? []), ...notices]),
    },
    images: delivered.images,
  };
}

async function execute(
  deps: BrainExecDeps,
  args: {
    command: string;
    stdin?: string;
    summary?: string;
    rerun?: boolean;
    advise?: boolean;
    attachImages?: boolean;
    cwd?: string;
    brain?: string;
    base?: Record<string, string>;
  },
  extra: ToolRequestExtra | undefined,
): Promise<ExecResponse> {
  const inputLimit = inputLimitReason(args.cwd, args.base);
  if (inputLimit)
    return {
      result: failed(BRAIN_ROOT, {
        code: 'invalid-arguments',
        message: `${inputLimit} ${NOTHING_APPLIED}`,
      }),
      images: [],
    };
  const cwd = posix.resolve(BRAIN_ROOT, args.cwd ?? '.');
  const refusal = await toolBrainRefusal(extra, args.brain);
  if (refusal) return { result: failed(cwd, refusal), images: [] };
  const base = baseVersions(args.cwd, args.base);
  if (base !== undefined && !(base instanceof Map))
    return { result: failed(cwd, base), images: [] };
  const limit = await deps.execRequestRefusal?.();
  if (limit) return { result: failed(cwd, limit), images: [] };
  try {
    let remember: ExecResponse['remember'];
    const outcome = await runCallerCommand(deps, extra, {
      onReply: (answered) => {
        remember = answered;
      },
      command: args.command,
      stdin: args.stdin,
      summary: args.summary,
      cwd: args.cwd,
      rerun: args.rerun,
      advise: args.advise,
      base,
      recalled: recalledVersions(
        isForwardedCall(extra?.mcpReq?._meta) ? shownVersionsOf(extra?.mcpReq?._meta) : undefined,
      ),
      refuseUnreadOverwrites: true,
      refuseUnreadableFrontmatter: true,
    });
    const response = await withFiles(
      deps,
      outcome,
      resultOf(outcome, cwd, (error) => toolActionRefusal(extra, error)),
      args.attachImages !== false,
    );
    if (outcome.kind !== 'ran') return response;
    const { documents, catalog } = outcome.run.changes;
    const pages = [...documents, ...catalog.renamedDocs.map(({ to }) => ({ path: to }))];
    return {
      ...response,
      pages: new Set(pages.map(({ path }) => brainPath(path))),
      shown: shownVersions(outcome.shown),
      remember,
    };
  } catch (error) {
    const applied = NOTHING_APPLIED;
    const action = toolActionRefusal(extra, error);
    if (action)
      return {
        result: failed(cwd, { ...action, message: `${action.message} ${applied}` }),
        images: [],
      };
    if (isBrainStorageFullError(error)) {
      const capacity = readCapacityNotice(deps.exec.capacity);
      return {
        result: failed(cwd, {
          code: 'storage-full',
          message: `${BRAIN_FULL_AGENT_MESSAGE} ${applied}`,
          retryable: false,
          ...(capacity === undefined ? {} : { data: { capacity } }),
        }),
        images: [],
      };
    }
    if (error instanceof StorageLimitReachedError)
      return {
        result: failed(cwd, {
          code: 'storage-limit-reached',
          message: `${error.message} ${applied}`,
          retryable: false,
        }),
        images: [],
      };
    const caller = deps.caller(extra);
    log.warn(
      {
        err: error,
        connectionId: caller.connectionId,
        session: caller.session,
        actor: caller.actor,
        principal: caller.onBehalfOf,
      },
      'exec could not be applied',
    );
    const reason = error instanceof Error ? error.message : String(error);
    return {
      result: failed(
        cwd,
        error instanceof UnconfirmedSaveError
          ? { code: 'write-outcome-unknown', message: reason }
          : error instanceof ExecNamesUnreadableError
            ? {
                ...(error.save === 'landed'
                  ? { code: 'exec-failed', data: { committed: true } }
                  : { code: 'write-outcome-unknown' }),
                message: `The change ${error.save === 'landed' ? 'was saved' : 'may have been saved'}, but the brain could not read its list of names again, so the changed names may be missing for now. A look that misses them proves nothing, so ${error.save === 'landed' ? 'do not repeat the command' : 'look again before you run the command again'}.`,
              }
            : {
                code: 'exec-failed',
                message: `The command could not be applied: ${reason} ${applied}`,
              },
      ),
      images: [],
    };
  }
}

const COMMENT_COUNT_LIMIT = 10;

export interface BrainCommentCounts {
  readonly providers: Pick<CommentsApiProviders, 'counts'>;
  readonly context: CommentsAuthorityContext;
  resolveDocPath(path: string): string | undefined;
}

async function withCommentCounts(
  result: ExecToolResult,
  comments: BrainCommentCounts,
): Promise<ExecToolResult> {
  let remaining = COMMENT_COUNT_LIMIT;
  const enrichedPaths = await Promise.all(
    result.enrichedPaths.map(async (entry) => {
      if (entry[LEGACY_EXEC_NAME] === null) return entry;
      if (remaining-- <= 0) return entry;
      const docId = comments.resolveDocPath(entry.path.slice(BRAIN_ROOT.length + 1));
      if (docId === undefined) return entry;
      const counted = await Promise.resolve(
        comments.providers.counts(comments.context, { docId }),
      ).catch(() => undefined);
      return counted?.ok ? { ...entry, commentCount: counted.counts.open } : entry;
    }),
  );
  return { ...result, enrichedPaths };
}

const PAGE_ADDRESS_WAIT_MS = 2_000;

async function pageAddressBase(
  brainUrl: () => Promise<string | undefined>,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  const lookup = brainUrl().catch((error: unknown) => {
    log.warn({ err: error }, 'exec wrote pages but could not resolve their browser address');
    return undefined;
  });
  const { promise: stopped, resolve: stop } = Promise.withResolvers<undefined>();
  const stopWaiting = () => stop(undefined);
  const timer = setTimeout(stopWaiting, PAGE_ADDRESS_WAIT_MS);
  signal?.addEventListener('abort', stopWaiting, { once: true });
  try {
    return await Promise.race([lookup, stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stopWaiting);
  }
}

async function withPageUrls(
  result: ExecToolResult,
  pages: ReadonlySet<string>,
  brainUrl: () => Promise<string | undefined>,
  signal: AbortSignal | undefined,
): Promise<ExecToolResult> {
  const addressed = (entry: ExecToolResult['wrote'][number]) =>
    entry.op !== 'delete' && pages.has(entry.path);
  if (!result.wrote.some(addressed)) return result;
  const base = await pageAddressBase(brainUrl, signal);
  if (base === undefined) return result;
  return {
    ...result,
    wrote: result.wrote.map((entry) => {
      if (!addressed(entry)) return entry;
      const path = storedDocumentPath(entry.path.slice(BRAIN_ROOT.length + 1));
      return { ...entry, url: cloudPageAddress(base, documentLinkHash(path)) };
    }),
  };
}

export function register(
  server: BrainMcpServer,
  deps: BrainExecDeps,
  comments?: BrainCommentCounts,
): void {
  server.registerTool('exec', execToolConfig, async (args, extra) => {
    const executed = await execute(deps, args, extra);
    const images = executed.images;
    const result =
      deps.brainUrl && executed.pages
        ? await withPageUrls(
            executed.result,
            executed.pages,
            deps.brainUrl,
            callSignal(deps, extra),
          )
        : executed.result;
    const counted = comments ? await withCommentCounts(result, comments) : result;
    const capacity =
      counted.error?.code === 'storage-full' ? undefined : readCapacityNotice(deps.exec.capacity);
    const answer = withImages(
      toolResult(
        capacity === undefined
          ? counted
          : {
              ...counted,
              ...replyWarnings([...(counted.warnings ?? []), capacityWarningOf(capacity)]),
            },
      ),
      images,
    );
    executed.remember?.();
    return executed.shown && isForwardedCall(extra?.mcpReq?._meta)
      ? { ...answer, _meta: shownVersionsMeta(executed.shown) }
      : answer;
  });
}
