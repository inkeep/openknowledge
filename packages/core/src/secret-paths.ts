import { withoutConflictCopyMarks } from './asset-naming/conflict-copy.ts';
import {
  foldName,
  foldNameAsResolved,
  OK_USER_HOME_CREDENTIAL_FILES,
  RETIRED_CONFIG_DIR,
  shortNamePattern,
  withoutStream,
} from './constants/openknowledge-dir.ts';
import { internalHomeId, PROTECTED_DESKTOP_PRODUCTS } from './constants/product.ts';

export const SECRET_FILE_HEAD_BYTES = 4;

export type ReadFileHead = () => Uint8Array | undefined;

interface SecretNameRules {
  readonly dirs: ReadonlySet<string>;
  readonly basenames: ReadonlySet<string>;
  readonly suffixes: readonly string[];
  readonly pathTails: readonly (readonly string[])[];
  readonly jsonPrefixes: readonly string[];
}

const V1_3_5_SECRET_NAMES: SecretNameRules = {
  dirs: new Set(
    ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.mozilla', '.password-store'].map(foldName),
  ),
  basenames: new Set(
    [
      'credentials',
      '.credentials.json',
      'credentials.toml',
      'credentials.tfrc.json',
      '.netrc',
      '.npmrc',
      '.pgpass',
      '.git-credentials',
      '.envrc',
      '.pypirc',
      '.yarnrc.yml',
      'kubeconfig',
      '.htpasswd',
      'key4.db',
    ].map(foldName),
  ),
  suffixes: ['.pem', '.p12', '.pfx', '.keystore', '.jks', '.ppk', '.tfvars', '.tfstate'].map(
    foldName,
  ),
  pathTails: [
    ['.config', 'gh', 'hosts.yml'],
    ['.codex', 'auth.json'],
    ['.m2', 'settings.xml'],
    ['.m2', 'settings-security.xml'],
    ['.gradle', 'gradle.properties'],
    ['.claude.json'],
    ['.claude', '.config.json'],
    ['.terraformrc'],
    ['terraform.rc'],
  ].map((tail) => tail.map(foldName)),
  jsonPrefixes: [],
};

const SECRET_NAMES: SecretNameRules = {
  dirs: V1_3_5_SECRET_NAMES.dirs,
  basenames: new Set([
    ...V1_3_5_SECRET_NAMES.basenames,
    ...['.boto', '.bash_history', '.zsh_history', '.vault-token', '.s3cfg'].map(foldName),
  ]),
  suffixes: [...V1_3_5_SECRET_NAMES.suffixes, ...['.ovpn', '.kdbx', '.p8'].map(foldName)],
  pathTails: [
    ...V1_3_5_SECRET_NAMES.pathTails,
    ...[
      ['.config', 'rclone', 'rclone.conf'],
      ['AppData', 'Roaming', 'rclone', 'rclone.conf'],
      ['AppData', 'Roaming', 'GitHub CLI', 'hosts.yml'],
      ['application_default_credentials.json'],
      ['ConsoleHost_history.txt'],
      ['Visual Studio Code Host_history.txt'],
      ['fish_history'],
    ].map((tail) => tail.map(foldName)),
  ],
  jsonPrefixes: ['service-account', 'service_account', 'serviceaccountkey'],
};

const ENV_TEMPLATE_BASENAMES: ReadonlySet<string> = new Set(
  ['.env.example', '.env.sample', '.env.template'].map(foldName),
);

const SECRET_BASENAME_PREFIXES: readonly string[] = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'];

const AZURE_AND_GCLOUD_DIRS: readonly (readonly string[])[] = [
  ['.azure'],
  ['.config', 'gcloud'],
  ['AppData', 'Roaming', 'gcloud'],
].map((dir) => dir.map(foldName));

const KEY_SUFFIX = '.key';

const ZIP_SIGNATURES: readonly (readonly number[])[] = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
];

function isZipContainer(head: Uint8Array): boolean {
  return ZIP_SIGNATURES.some((signature) => signature.every((byte, index) => head[index] === byte));
}

function pathEndsWith(segments: readonly string[], tail: readonly string[]): boolean {
  if (segments.length < tail.length) return false;
  const offset = segments.length - tail.length;
  return tail.every((segment, index) => segments[offset + index] === segment);
}

function foldedSegments(relativePath: string): string[] {
  return relativePath.split('/').map(foldName);
}

interface NameSpelling {
  readonly name: string;
  readonly shortName: RegExp;
}

function pathSpelling(names: readonly string[]): readonly NameSpelling[] {
  return names.map((name) => ({ name, shortName: shortNamePattern([name.replaceAll(' ', '')]) }));
}

function pathEndsWithSpelling(
  segments: readonly string[],
  spelling: readonly NameSpelling[],
  end = segments.length,
): boolean {
  const offset = end - spelling.length;
  return (
    offset >= 0 &&
    spelling.every(({ name, shortName }, index) => {
      const segment = segments[offset + index] ?? '';
      return segment === name || shortName.test(segment);
    })
  );
}

const AZURE_AND_GCLOUD_DIR_SPELLINGS = AZURE_AND_GCLOUD_DIRS.map(pathSpelling);
const SECRET_PATH_TAIL_SPELLINGS = SECRET_NAMES.pathTails.map(pathSpelling);

const TOOL_PARENT_DIRS = [...AZURE_AND_GCLOUD_DIR_SPELLINGS, ...SECRET_PATH_TAIL_SPELLINGS].flatMap(
  (path) => path.map((_, depth) => path.slice(0, depth)).slice(1),
);

function hasAzureOrGcloudDir(segments: readonly string[]): boolean {
  return segments.some((_, index) =>
    AZURE_AND_GCLOUD_DIR_SPELLINGS.some((dir) => pathEndsWithSpelling(segments, dir, index + 1)),
  );
}

export function isAzureOrGcloudFolder(folder: string): boolean {
  return hasAzureOrGcloudDir(folder.split(/[\\/]+/u).map(foldNameAsResolved));
}

export function secretPathPrefix(folder: string): string {
  const segments = folder
    .split(/[\\/]+/u)
    .filter(Boolean)
    .map(foldNameAsResolved);
  if (hasAzureOrGcloudDir(segments)) return `${segments.join('/')}/`;
  const parents = TOOL_PARENT_DIRS.find((dirs) => pathEndsWithSpelling(segments, dirs));
  return parents === undefined ? '' : `${parents.map(({ name }) => name).join('/')}/`;
}

function hasNamedDir(segments: readonly string[], rules: SecretNameRules): boolean {
  return segments.some((segment) => rules.dirs.has(segment));
}

function hasSecretBearingDir(segments: readonly string[]): boolean {
  return hasNamedDir(segments, SECRET_NAMES) || hasAzureOrGcloudDir(segments);
}

export function pathHasSecretBearingDirSegment(relativePath: string): boolean {
  return hasSecretBearingDir(foldedSegments(relativePath));
}

export function isSecretBearingFile(relativePath: string, readHead?: ReadFileHead): boolean {
  return isSecretBearingName(foldedSegments(relativePath), readHead);
}

function isSecretBearingName(path: readonly string[], readHead?: ReadFileHead): boolean {
  const basename = foldName(withoutConflictCopyMarks(path.at(-1) ?? ''));
  return matchesSecretName([...path.slice(0, -1), basename], SECRET_NAMES, readHead);
}

function matchesSecretName(
  segments: readonly string[],
  rules: SecretNameRules,
  readHead?: ReadFileHead,
): boolean {
  const basename = segments.at(-1) ?? '';
  if (basename === '.env') return true;
  if (basename.startsWith('.env.') && !ENV_TEMPLATE_BASENAMES.has(basename)) return true;
  if (basename.startsWith('.claude.json.')) return true;
  if (
    basename.endsWith('.json') &&
    rules.jsonPrefixes.some((prefix) => basename.startsWith(prefix))
  )
    return true;
  if (basename.startsWith('.config.json.') && segments.includes('.claude')) return true;
  if (rules.basenames.has(basename)) return true;
  if (SECRET_BASENAME_PREFIXES.some((prefix) => basename.startsWith(prefix))) return true;
  if (rules.suffixes.some((suffix) => basename.endsWith(suffix))) return true;
  if (rules.pathTails.some((tail) => pathEndsWith(segments, tail))) return true;
  if (basename.endsWith(KEY_SUFFIX)) {
    const head = readHead?.();
    return head === undefined || !isZipContainer(head);
  }
  return false;
}

export function isSecretPath(relativePath: string, readHead?: ReadFileHead): boolean {
  const segments = foldedSegments(relativePath);
  return isSecretBearingName(segments, readHead) || hasSecretBearingDir(segments);
}

export function pathHasLegacyImportSecretBearingDirSegment(relativePath: string): boolean {
  return hasNamedDir(foldedSegments(relativePath), V1_3_5_SECRET_NAMES);
}

export function isLegacyImportSecretPath(relativePath: string, readHead?: ReadFileHead): boolean {
  const segments = foldedSegments(relativePath);
  return (
    isSecretPath(relativePath, readHead) &&
    (matchesSecretName(segments, V1_3_5_SECRET_NAMES, readHead) ||
      hasNamedDir(segments, V1_3_5_SECRET_NAMES))
  );
}

const SECRET_SHORT_NAME = shortNamePattern(
  [...SECRET_NAMES.dirs, ...SECRET_NAMES.basenames, ...SECRET_NAMES.suffixes, KEY_SUFFIX],
  { anyExtension: true },
);

const SECRET_PREFIX_SHORT_NAME = shortNamePattern(['.env', ...SECRET_BASENAME_PREFIXES], {
  anyExtension: true,
  prefix: true,
});

const SERVICE_ACCOUNT_SHORT_NAME = shortNamePattern(['service-account.json']);

const SECRET_SHORT_SUFFIX = new RegExp(
  `~\\d+\\.(?:${SECRET_NAMES.suffixes
    .filter((suffix) => suffix.length > 4)
    .map((suffix) => suffix.slice(1, 4))
    .join('|')})$`,
  'u',
);

export function pathHasSecretShortName(relativePath: string): boolean {
  const segments = relativePath.split('/').map(foldNameAsResolved);
  return (
    hasAzureOrGcloudDir(segments) ||
    segments.some(
      (segment) =>
        SECRET_SHORT_NAME.test(segment) ||
        SECRET_PREFIX_SHORT_NAME.test(segment) ||
        SERVICE_ACCOUNT_SHORT_NAME.test(segment) ||
        SECRET_SHORT_SUFFIX.test(segment),
    ) ||
    SECRET_PATH_TAIL_SPELLINGS.some((tail) => pathEndsWithSpelling(segments, tail))
  );
}

function streamHostPath(relativePath: string): string {
  return relativePath.split('/').map(withoutStream).join('/');
}

const LEGACY_SECRET_SHORT_NAME = shortNamePattern(
  [
    ...V1_3_5_SECRET_NAMES.dirs,
    ...V1_3_5_SECRET_NAMES.basenames,
    ...V1_3_5_SECRET_NAMES.suffixes,
    KEY_SUFFIX,
  ],
  { anyExtension: true },
);

const LEGACY_SECRET_SHORT_SUFFIX = new RegExp(
  `~\\d+\\.(?:${V1_3_5_SECRET_NAMES.suffixes
    .filter((suffix) => suffix.length > 4)
    .map((suffix) => suffix.slice(1, 4))
    .join('|')})$`,
  'u',
);

const LEGACY_SECRET_PATH_TAIL_SPELLINGS = V1_3_5_SECRET_NAMES.pathTails.map(pathSpelling);

function pathHasLegacyImportSecretShortName(relativePath: string): boolean {
  const segments = relativePath.split('/').map(foldNameAsResolved);
  return (
    segments.some(
      (segment) =>
        LEGACY_SECRET_SHORT_NAME.test(segment) ||
        SECRET_PREFIX_SHORT_NAME.test(segment) ||
        LEGACY_SECRET_SHORT_SUFFIX.test(segment),
    ) || LEGACY_SECRET_PATH_TAIL_SPELLINGS.some((tail) => pathEndsWithSpelling(segments, tail))
  );
}

export function isLegacyImportSecretPathOrAlias(
  relativePath: string,
  readHead?: ReadFileHead,
): boolean {
  return (
    isLegacyImportSecretPath(relativePath, readHead) ||
    isLegacyImportSecretPath(streamHostPath(relativePath), readHead) ||
    pathHasLegacyImportSecretShortName(relativePath)
  );
}

export function isLegacyImportSecretStoredFile(
  relativePath: string,
  zipContainer: boolean,
): boolean {
  return isLegacyImportSecretPath(
    relativePath,
    zipContainer ? () => ZIP_LOCAL_FILE_HEAD : undefined,
  );
}

export function isSecretPathOrAlias(relativePath: string, readHead?: ReadFileHead): boolean {
  return (
    isSecretPath(relativePath, readHead) ||
    isSecretPath(streamHostPath(relativePath), readHead) ||
    pathHasSecretShortName(relativePath)
  );
}

const ZIP_LOCAL_FILE_HEAD = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);

export function isSecretStoredFile(relativePath: string, zipContainer: boolean): boolean {
  return isSecretPath(relativePath, zipContainer ? () => ZIP_LOCAL_FILE_HEAD : undefined);
}

export function isSecretStoredFileOrAlias(relativePath: string, zipContainer: boolean): boolean {
  return isSecretPathOrAlias(relativePath, zipContainer ? () => ZIP_LOCAL_FILE_HEAD : undefined);
}

export function isSecretInFolder(folder: string, relativePath: string): boolean {
  return isSecretStoredFileOrAlias(`${folder.replaceAll('\\', '/')}/${relativePath}`, true);
}

const EARLIER_VERSION_HOME_NAMES = ['', '-beta', '-dev', '-cloud'].map(
  (suffix) => `${RETIRED_CONFIG_DIR}${suffix}`,
);

const PRODUCT_HOME_NAMES = new Set(
  [
    ...PROTECTED_DESKTOP_PRODUCTS.flatMap(({ userHomeDirName, retiredUserHomeDirNames }) => [
      userHomeDirName,
      ...retiredUserHomeDirNames,
    ]),
    ...EARLIER_VERSION_HOME_NAMES,
  ].map(foldName),
);
const PRODUCT_HOME_SHORT_NAME = shortNamePattern(PRODUCT_HOME_NAMES);
const HOME_CREDENTIAL_FILES = new Set(OK_USER_HOME_CREDENTIAL_FILES.map(foldName));

function isHomeCredential(path: string): boolean {
  const segments = path.split('/');
  const parent = segments.at(-2);
  if (parent === undefined || !HOME_CREDENTIAL_FILES.has(foldNameAsResolved(segments.at(-1) ?? '')))
    return false;
  const home = foldNameAsResolved(parent);
  return (
    PRODUCT_HOME_NAMES.has(home) ||
    internalHomeId(home) !== undefined ||
    PRODUCT_HOME_SHORT_NAME.test(home)
  );
}

export function isProtectedUploadSource(path: string, head?: Uint8Array): boolean {
  const posix = path.replaceAll('\\', '/');
  if (isHomeCredential(posix)) return true;
  return head === undefined
    ? isSecretStoredFileOrAlias(posix, true)
    : isSecretPathOrAlias(posix, () => head.subarray(0, SECRET_FILE_HEAD_BYTES));
}

function admittedOnlyAsZip(path: string): boolean {
  return isSecretPath(path) && !isSecretPath(path, () => ZIP_LOCAL_FILE_HEAD);
}

export function movesIntoSecretPath(fromPath: string, toPath: string): boolean {
  return isSecretPath(toPath, admittedOnlyAsZip(fromPath) ? () => ZIP_LOCAL_FILE_HEAD : undefined);
}

export function isHeldSecretPath(path: string): boolean {
  return movesIntoSecretPath(path, path);
}

export function newlyEntersSecretPath(fromPath: string, toPath: string): boolean {
  return movesIntoSecretPath(fromPath, toPath) && !isHeldSecretPath(fromPath);
}
