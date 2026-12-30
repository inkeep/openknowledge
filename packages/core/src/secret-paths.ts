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

const SECRET_BEARING_DIRS: ReadonlySet<string> = new Set(
  ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.mozilla', '.password-store'].map(foldName),
);

const SECRET_BASENAMES: ReadonlySet<string> = new Set(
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
);

const ENV_TEMPLATE_BASENAMES: ReadonlySet<string> = new Set(
  ['.env.example', '.env.sample', '.env.template'].map(foldName),
);

const SECRET_BASENAME_PREFIXES: readonly string[] = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'];

const SECRET_SUFFIXES: readonly string[] = [
  '.pem',
  '.p12',
  '.pfx',
  '.keystore',
  '.jks',
  '.ppk',
  '.tfvars',
  '.tfstate',
].map(foldName);

const SECRET_PATH_TAILS: readonly (readonly string[])[] = [
  ['.config', 'gh', 'hosts.yml'],
  ['.codex', 'auth.json'],
  ['.m2', 'settings.xml'],
  ['.m2', 'settings-security.xml'],
  ['.gradle', 'gradle.properties'],
  ['.claude.json'],
  ['.claude', '.config.json'],
  ['.terraformrc'],
  ['terraform.rc'],
].map((tail) => tail.map(foldName));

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

function hasSecretBearingDir(segments: readonly string[]): boolean {
  return segments.some((segment) => SECRET_BEARING_DIRS.has(segment));
}

export function pathHasSecretBearingDirSegment(relativePath: string): boolean {
  return hasSecretBearingDir(foldedSegments(relativePath));
}

export function isSecretBearingFile(relativePath: string, readHead?: ReadFileHead): boolean {
  return isSecretBearingName(foldedSegments(relativePath), readHead);
}

function isSecretBearingName(segments: readonly string[], readHead?: ReadFileHead): boolean {
  const basename = segments.at(-1) ?? '';
  if (basename === '.env') return true;
  if (basename.startsWith('.env.') && !ENV_TEMPLATE_BASENAMES.has(basename)) return true;
  if (basename.startsWith('.claude.json.')) return true;
  if (basename.startsWith('.config.json.') && segments.includes('.claude')) return true;
  if (SECRET_BASENAMES.has(basename)) return true;
  if (SECRET_BASENAME_PREFIXES.some((prefix) => basename.startsWith(prefix))) return true;
  if (SECRET_SUFFIXES.some((suffix) => basename.endsWith(suffix))) return true;
  if (SECRET_PATH_TAILS.some((tail) => pathEndsWith(segments, tail))) return true;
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

const SECRET_SHORT_NAME = shortNamePattern(
  [...SECRET_BEARING_DIRS, ...SECRET_BASENAMES, ...SECRET_SUFFIXES, KEY_SUFFIX],
  { anyExtension: true },
);

const SECRET_PREFIX_SHORT_NAME = shortNamePattern(['.env', ...SECRET_BASENAME_PREFIXES], {
  anyExtension: true,
  prefix: true,
});

const SECRET_SHORT_SUFFIX = new RegExp(
  `~\\d+\\.(?:${SECRET_SUFFIXES.filter((suffix) => suffix.length > 4)
    .map((suffix) => suffix.slice(1, 4))
    .join('|')})$`,
  'u',
);

const SECRET_PATH_TAIL_SPELLINGS = SECRET_PATH_TAILS.map((tail) =>
  tail.map((name) => ({ name, shortName: shortNamePattern([name]) })),
);

function endsWithSecretPathTailSpelling(segments: readonly string[]): boolean {
  return SECRET_PATH_TAIL_SPELLINGS.some((tail) => {
    const ending = segments.slice(-tail.length);
    return (
      ending.length === tail.length &&
      tail.every(({ name, shortName }, index) => {
        const segment = ending[index] ?? '';
        return segment === name || shortName.test(segment);
      })
    );
  });
}

export function pathHasSecretShortName(relativePath: string): boolean {
  const segments = relativePath.split('/').map(foldNameAsResolved);
  return (
    segments.some(
      (segment) =>
        SECRET_SHORT_NAME.test(segment) ||
        SECRET_PREFIX_SHORT_NAME.test(segment) ||
        SECRET_SHORT_SUFFIX.test(segment),
    ) || endsWithSecretPathTailSpelling(segments)
  );
}

function streamHostPath(relativePath: string): string {
  return relativePath.split('/').map(withoutStream).join('/');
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
