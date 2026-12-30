import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { conflictCopyName } from './asset-naming/conflict-copy.ts';
import {
  isLegacyImportSecretPath,
  isProtectedUploadSource,
  isSecretBearingFile,
  isSecretInFolder,
  isSecretPath,
  movesIntoSecretPath,
  pathHasLegacyImportSecretBearingDirSegment,
  pathHasSecretBearingDirSegment,
  pathHasSecretShortName,
  SECRET_FILE_HEAD_BYTES,
} from './secret-paths.ts';

const LONG_STANDING_SECRETS = [
  '.env',
  '.env.local',
  'deploy/credentials',
  'home/.netrc',
  '.npmrc',
  '.pgpass',
  '.git-credentials',
  'keys/id_rsa',
  'keys/id_ed25519.pub',
  'keys/id_ecdsa',
  'keys/id_dsa',
  'certs/server.pem',
  'certs/server.key',
  'certs/bundle.p12',
  'certs/bundle.pfx',
  'certs/store.keystore',
  'certs/store.jks',
  'certs/putty.ppk',
  'home/.ssh/known_hosts',
  'home/.aws/config',
  'home/.gnupg/pubring.kbx',
  'home/.kube/config',
  'home/.docker/config.json',
] as const;

const WIDENED_SECRETS = [
  '.envrc',
  '.pypirc',
  '.yarnrc.yml',
  'prod.tfvars',
  'terraform.tfstate',
  'kubeconfig',
  '.htpasswd',
  '.config/gh/hosts.yml',
  '.credentials.json',
  '.claude/.credentials.json',
  'credentials.toml',
  '.cargo/credentials.toml',
  'credentials.tfrc.json',
  '.terraform.d/credentials.tfrc.json',
  '.codex/auth.json',
  '.m2/settings.xml',
  '.m2/settings-security.xml',
  '.gradle/gradle.properties',
  '.claude.json',
  '.claude/backups/.claude.json.backup.1766000000000',
  '.claude/.config.json',
  '.claude/backups/.config.json.corrupted.1766000000000',
  '.terraformrc',
  'terraform.rc',
  '.config/mozilla/firefox/abc123.default/key4.db',
] as const;

const SECRETS_ADDED_AFTER_V1_3_5 = [
  '.boto',
  '.bash_history',
  '.zsh_history',
  'ConsoleHost_history.txt',
  'Visual Studio Code Host_history.txt',
  'fish_history',
  '.vault-token',
  '.s3cfg',
  'vpn/work.ovpn',
  'backups/team.kdbx',
  'keys/signing.p8',
  '.config/rclone/rclone.conf',
  'AppData/Roaming/rclone/rclone.conf',
  'AppData/Roaming/GitHub CLI/hosts.yml',
  'gcloud/application_default_credentials.json',
  'service_account.json',
  'firebase/serviceAccountKey.json',
  'service-account.json',
  'service-account-prod.json',
  'gcp/service-account-key.json',
  'GCP/Service-Account.Staging.JSON',
] as const;

const FILES_IN_SIGN_IN_FOLDERS = [
  '.mozilla/firefox/abc123.default/logins.json',
  '.mozilla/firefox/abc123.default/key4.db',
  '.password-store/site.gpg',
] as const;

const FILES_IN_FOLDERS_ADDED_AFTER_V1_3_5 = [
  '.azure/accessTokens.json',
  '.azure/msal_token_cache.json',
  'backup/.azure/profile/notes.md',
  '.config/gcloud/application_default_credentials.json',
  '.config/gcloud/credentials.db',
  'backup/.config/gcloud/legacy_credentials/team/notes.md',
  'AppData/Roaming/gcloud/credentials.db',
  'backup/AppData/Roaming/gcloud/legacy_credentials/team/notes.md',
] as const;

const ADMITTED = [
  'src/env.ts',
  'notes.md',
  'docs/envrc.md',
  '.envrc.md',
  'infra/main.tf',
  'infra/tfvars.md',
  'infra/state.tfstate.md',
  'config/hosts.yml',
  'gh/hosts.yml',
  '.config/hosts.yml',
  '.config/gh/config.yml',
  'my.yarnrc.yml',
  'kubeconfig.md',
  'docs/htpasswd-guide.md',
  '.gitignore',
  'package.json',
  'credentials.md',
  'locales/en/credentials.json',
  'credentials.json',
  '.mcp.json',
  '.config',
  '.config/other/file.json',
  '.config/other/gcloud/notes.md',
  'gcloud/credentials.db',
  'Roaming/gcloud/credentials.db',
  'AppData/Local/gcloud/notes.md',
  'AppData/Roaming/other/file.json',
  'AppData/Roaming/GitHub CLI/config.yml',
  'GitHub CLI/hosts.yml',
  '.config/gcloud-docs/guide.md',
  'rclone.conf',
  'rclone/rclone.conf',
  '.config/rclone/other/rclone.conf',
  'service-account.md',
  'service-account.json.example',
  'my-service-account.json',
  'service_account.py',
  'serviceAccount.json',
  'docs/fish_history.md',
  'docs/company_history.txt',
  'team.kdbx.md',
  'notes.md.sync-conflict-20261230-061500-mac',
  'service-account.md.sync-conflict-20261230-061500-mac',
  '.env.example.sync-conflict-20261230-061500-mac',
  'docs/server.pem.sync-conflict-explained.md',
  'credentials.sync-conflict-20261230-061500-mac.md',
  'auth.json',
  'locales/en/auth.json',
  'settings.json',
  'settings.xml',
  'gradle.properties',
  'gradle/wrapper/gradle-wrapper.properties',
  'logins.json',
  'password-store/readme.md',
  '.cargo/config.toml',
  'claude.json',
  'docs/terraform.rc.md',
  '.m2/readme.md',
  '.config.json',
  '.config.json.example',
  '.claude/settings.json',
  '.claude/skills/my-skill/SKILL.md',
  '.codex/config.toml',
  '.codex/skills/my-skill/SKILL.md',
  '.codex/skills/my-skill/auth.json',
] as const;

const ascii = (text: string) => new TextEncoder().encode(text);
const KEYNOTE_HEAD = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00]);
const EMPTY_ZIP_HEAD = Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00]);
const SPANNED_ZIP_HEAD = Uint8Array.from([0x50, 0x4b, 0x07, 0x08, 0x00, 0x00]);
const PEM_HEAD = ascii('-----BEGIN PRIVATE KEY-----\n');
const ZIP_SIGNATURES = [KEYNOTE_HEAD, EMPTY_ZIP_HEAD, SPANNED_ZIP_HEAD].map((head) =>
  head.subarray(0, 4),
);

const parentDirs = fc
  .array(fc.stringMatching(/^[a-z0-9_-]{1,8}$/), { maxLength: 4 })
  .map((segments) => segments.map((segment) => `${segment}/`).join(''));

const anyCaseOf = (text: string) =>
  fc
    .array(fc.boolean(), { minLength: text.length, maxLength: text.length })
    .map((upper) =>
      [...text]
        .map((character, index) =>
          upper[index] ? character.toUpperCase() : character.toLowerCase(),
        )
        .join(''),
    );

const startsWithZipSignature = (head: Uint8Array) =>
  ZIP_SIGNATURES.some((signature) => signature.every((byte, index) => head[index] === byte));

describe('the always-withheld secret floor', () => {
  test('withholds every secret name the floor has always withheld', () => {
    for (const path of LONG_STANDING_SECRETS) {
      expect(`${path}=${isSecretPath(path)}`).toBe(`${path}=true`);
    }
  });

  test('withholds the widened secret names', () => {
    for (const path of [...WIDENED_SECRETS, ...SECRETS_ADDED_AFTER_V1_3_5]) {
      expect(`${path}=${isSecretBearingFile(path)}`).toBe(`${path}=true`);
      expect(`${path}=${isSecretPath(path)}`).toBe(`${path}=true`);
    }
  });

  test('withholds every file in a folder that holds only sign-ins', () => {
    for (const path of [...FILES_IN_SIGN_IN_FOLDERS, ...FILES_IN_FOLDERS_ADDED_AFTER_V1_3_5]) {
      expect(`${path}=${isSecretPath(path)}`).toBe(`${path}=true`);
    }
  });

  test('withholds every secret name in any letter case under any parent folders', () => {
    fc.assert(
      fc.property(
        fc
          .constantFrom(
            ...LONG_STANDING_SECRETS,
            ...WIDENED_SECRETS,
            ...SECRETS_ADDED_AFTER_V1_3_5,
            ...FILES_IN_SIGN_IN_FOLDERS,
            ...FILES_IN_FOLDERS_ADDED_AFTER_V1_3_5,
          )
          .chain(anyCaseOf),
        parentDirs,
        (secret, parents) => {
          expect(isSecretPath(`${parents}${secret}`)).toBe(true);
        },
      ),
    );
  });

  test('admits ordinary files whose names only resemble a secret name', () => {
    for (const path of ADMITTED) {
      expect(`${path}=${isSecretPath(path)}`).toBe(`${path}=false`);
    }
  });

  test('admits those ordinary files in any letter case under any parent folders', () => {
    fc.assert(
      fc.property(fc.constantFrom(...ADMITTED).chain(anyCaseOf), parentDirs, (path, parents) => {
        expect(isSecretPath(`${parents}${path}`)).toBe(false);
      }),
    );
  });

  test('withholds a GitHub CLI hosts file only inside a .config/gh folder', () => {
    expect(isSecretBearingFile('home/me/.config/gh/hosts.yml')).toBe(true);
    expect(isSecretBearingFile('.CONFIG/GH/HOSTS.YML')).toBe(true);
    expect(isSecretBearingFile('skills/x/.config/gh/hosts.yml')).toBe(true);
    expect(isSecretBearingFile('.config/gh/extra/hosts.yml')).toBe(false);
    expect(isSecretBearingFile('config/gh/hosts.yml')).toBe(false);
  });

  test('a secret-bearing folder withholds everything under it but is not a secret file name', () => {
    expect(pathHasSecretBearingDirSegment('home/.SSH/notes.md')).toBe(true);
    expect(isSecretBearingFile('home/.ssh/notes.md')).toBe(false);
    expect(isSecretPath('home/.ssh/notes.md')).toBe(true);
  });

  test.each([
    ['a trailing dot', 'certs/server.key.'],
    ['a trailing space', '.envrc '],
    ['an ignorable character', 'id_\u200crsa'],
    ['a folder with a trailing dot', 'home/.ssh./config'],
    ['a colon before the secret extension', 'notes:v2.pem'],
  ])('a name with %s that a host file system resolves to a secret is withheld', (_label, path) => {
    expect(isSecretPath(path, () => PEM_HEAD)).toBe(true);
  });

  test('a ZIP deck named with a trailing dot is still admitted', () => {
    expect(isSecretPath('slides/deck.key.', () => KEYNOTE_HEAD)).toBe(false);
  });

  test.each([
    'keys/AuthTest.p8',
    '.boto',
    'vpn/office.ovpn',
    'service-account.json',
    '.env',
    '.env.production',
    'id_ed25519',
    '.config/gh/hosts.yml',
  ])('a conflict copy of %s is withheld like the file it copies', (path) => {
    const copy = conflictCopyName(path, new Date('2026-12-30T06:15:00Z'), 'mac');
    expect(copy).toBe(`${path}.sync-conflict-20261230-061500-mac`);
    expect(isSecretPath(copy)).toBe(true);
    expect(isSecretPath(copy.toUpperCase())).toBe(true);
    expect(isSecretPath(conflictCopyName(copy, new Date('2026-12-31T06:15:00Z'), 'pc-2'))).toBe(
      true,
    );
  });

  test.each(['keys/AuthTest.p8 ', '.boto.'])(
    'a conflict copy of "%s", which ends in a space or a dot, is withheld like the file it copies',
    (path) => {
      expect(isSecretPath(path)).toBe(true);
      expect(isSecretPath(conflictCopyName(path, new Date('2026-12-30T06:15:00Z'), 'mac'))).toBe(
        true,
      );
    },
  );

  test('a conflict copy of a .key file is decided by its first bytes too', () => {
    const copy = 'slides/deck.key.sync-conflict-20261230-061500-mac';
    expect(isSecretPath(copy, () => KEYNOTE_HEAD)).toBe(false);
    expect(isSecretPath(copy, () => new TextEncoder().encode('----'))).toBe(true);
  });

  test('service account short names require the JSON extension', () => {
    expect(pathHasSecretShortName('gcp/SERVIC~1.JSO')).toBe(true);
    expect(pathHasSecretShortName('gcp/SE12AB~2.JSO::$DATA')).toBe(true);
    expect(pathHasSecretShortName('gcp/SERVIC~1.MD')).toBe(false);
  });

  test('only the gcloud folder under .config is withheld across Windows spellings', () => {
    for (const dir of ['CONFIG~1/gcloud', '.config/GCLOUD~1', 'CO1234~1/GCABCD~2']) {
      expect(pathHasSecretShortName(`backup/${dir}/notes.md`), dir).toBe(true);
      expect(pathHasSecretBearingDirSegment(dir), dir).toBe(true);
      expect(isSecretPath(`${dir}/nested/readme.md`), dir).toBe(true);
    }
    expect(isProtectedUploadSource('C:\\data\\CONFIG~1\\other\\file.json')).toBe(false);
    expect(isProtectedUploadSource('C:\\data\\other\\GCLOUD~1\\notes.md')).toBe(false);
  });
});

describe('an import into the cloud refuses only names that v1.3.5 and this version both withhold', () => {
  test('refuses the names v1.3.5 withholds', () => {
    for (const path of [...LONG_STANDING_SECRETS, ...WIDENED_SECRETS, ...FILES_IN_SIGN_IN_FOLDERS])
      expect(`${path}=${isLegacyImportSecretPath(path)}`).toBe(`${path}=true`);
    expect(pathHasLegacyImportSecretBearingDirSegment('home/.SSH')).toBe(true);
  });

  test('accepts the names withheld since then, which v1.3.5 sends', () => {
    for (const path of [
      ...SECRETS_ADDED_AFTER_V1_3_5,
      ...FILES_IN_FOLDERS_ADDED_AFTER_V1_3_5,
      'certs/server.pem.sync-conflict-20261230-061500-mac',
    ])
      expect(`${path}=${isLegacyImportSecretPath(path)}`).toBe(`${path}=false`);
    for (const dir of ['.azure', '.config/gcloud', 'AppData/Roaming/gcloud'])
      expect(`${dir}=${pathHasLegacyImportSecretBearingDirSegment(dir)}`).toBe(`${dir}=false`);
  });

  test('accepts the ordinary files this version sends', () => {
    for (const path of ADMITTED)
      expect(`${path}=${isLegacyImportSecretPath(path)}`).toBe(`${path}=false`);
  });

  test('decides a .key file by its first bytes', () => {
    expect(isLegacyImportSecretPath('decks/q3.key', () => KEYNOTE_HEAD)).toBe(false);
    expect(isLegacyImportSecretPath('certs/server.key', () => PEM_HEAD)).toBe(true);
  });
});

describe('a .key file is decided by its first bytes', () => {
  test('a Keynote deck, which is a ZIP container, is admitted', () => {
    expect(isSecretBearingFile('slides/deck.key', () => KEYNOTE_HEAD)).toBe(false);
    expect(isSecretPath('slides/Deck.KEY', () => KEYNOTE_HEAD)).toBe(false);
  });

  test('every ZIP container signature admits the file', () => {
    for (const head of [KEYNOTE_HEAD, EMPTY_ZIP_HEAD, SPANNED_ZIP_HEAD]) {
      expect(isSecretBearingFile('deck.key', () => head)).toBe(false);
    }
  });

  test('the advertised head length is enough to decide', () => {
    expect(
      isSecretBearingFile('deck.key', () => KEYNOTE_HEAD.subarray(0, SECRET_FILE_HEAD_BYTES)),
    ).toBe(false);
  });

  test('a PEM private key is withheld', () => {
    expect(isSecretBearingFile('certs/server.key', () => PEM_HEAD)).toBe(true);
  });

  test('a .key file whose bytes are unknown, empty or too short to be a ZIP is withheld', () => {
    expect(isSecretBearingFile('deck.key')).toBe(true);
    expect(isSecretBearingFile('deck.key', () => undefined)).toBe(true);
    expect(isSecretBearingFile('deck.key', () => new Uint8Array())).toBe(true);
    expect(isSecretBearingFile('deck.key', () => KEYNOTE_HEAD.subarray(0, 3))).toBe(true);
  });

  test('any .key bytes that do not open with a ZIP signature are withheld', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 64 }).filter((head) => !startsWithZipSignature(head)),
        (head) => {
          expect(isSecretBearingFile('keys/deck.key', () => head)).toBe(true);
        },
      ),
    );
  });

  test('any .key bytes that open with a ZIP signature are admitted', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ZIP_SIGNATURES),
        fc.uint8Array({ maxLength: 64 }),
        (signature, rest) => {
          const head = Uint8Array.from([...signature, ...rest]);
          expect(isSecretBearingFile('keys/deck.key', () => head)).toBe(false);
        },
      ),
    );
  });

  test('ZIP bytes admit only a .key file, never another key suffix', () => {
    for (const path of ['certs/server.pem', 'certs/bundle.p12', 'keys/id_rsa', '.env']) {
      expect(`${path}=${isSecretBearingFile(path, () => KEYNOTE_HEAD)}`).toBe(`${path}=true`);
    }
  });

  test('a Keynote deck inside a secret-bearing folder is still withheld', () => {
    expect(isSecretBearingFile('.ssh/deck.key', () => KEYNOTE_HEAD)).toBe(false);
    expect(isSecretPath('.ssh/deck.key', () => KEYNOTE_HEAD)).toBe(true);
  });
});

describe('a move never brings a path into the secret floor', () => {
  test('moving an ordinary file onto any secret name is refused', () => {
    for (const to of [
      ...LONG_STANDING_SECRETS,
      ...WIDENED_SECRETS,
      ...SECRETS_ADDED_AFTER_V1_3_5,
    ]) {
      expect(`${to}=${movesIntoSecretPath('notes/draft.txt', to)}`).toBe(`${to}=true`);
    }
  });

  test('moving between ordinary names is allowed', () => {
    for (const to of ADMITTED) {
      expect(`${to}=${movesIntoSecretPath('notes/draft.txt', to)}`).toBe(`${to}=false`);
    }
  });

  test('a stored .key file, admitted only because its bytes are a ZIP, can move to another .key name', () => {
    expect(movesIntoSecretPath('decks/q3.key', 'decks/q3-final.key')).toBe(false);
    expect(movesIntoSecretPath('decks/q3.KEY', 'archive/q3.key')).toBe(false);
  });

  test('a stored .key file cannot move onto any other secret name or into a secret-bearing folder', () => {
    for (const to of [
      '.env',
      '.envrc',
      'keys/id_rsa',
      'certs/server.pem',
      '.ssh/q3.key',
      '.config/gh/hosts.yml',
    ]) {
      expect(`${to}=${movesIntoSecretPath('decks/q3.key', to)}`).toBe(`${to}=true`);
    }
  });

  test('a file whose bytes the mover cannot read never becomes a .key file', () => {
    expect(movesIntoSecretPath('decks/q3.zip', 'decks/q3.key')).toBe(true);
  });

  test('a file already at a secret name can move out of the floor but not to another secret name', () => {
    expect(movesIntoSecretPath('.envrc', 'notes/envrc.txt')).toBe(false);
    expect(movesIntoSecretPath('.envrc', '.env')).toBe(true);
    expect(movesIntoSecretPath('home/.ssh/config', 'home/.aws/config')).toBe(true);
  });

  test('a move that lands a file under a .config/gh folder as hosts.yml is refused', () => {
    expect(movesIntoSecretPath('cfg/gh/hosts.yml', '.config/gh/hosts.yml')).toBe(true);
  });
});

describe('a file judged by the folder it is synced from', () => {
  test.each([
    ['C:\\Users\\jane\\.codex', 'auth.json', true],
    ['C:\\Users\\jane\\.codex', 'config.toml', false],
    ['D:\\backup\\.mozilla\\firefox', 'abc123.default/prefs.js', true],
    ['C:\\project\\.CONFIG', 'gcloud/profile/notes.md', true],
    ['C:\\project\\.config', 'other/file.json', false],
    ['C:\\project\\.config\\rclone', 'rclone.conf', true],
    ['C:\\project\\rclone', 'rclone.conf', false],
    ['C:\\Users\\jane\\notes', 'auth.json', false],
  ])('in the Windows folder %s, %s is withheld: %s', (folder, relPath, withheld) => {
    expect(isSecretInFolder(folder, relPath)).toBe(withheld);
  });
});

describe('a file on disk an agent asks to upload', () => {
  test.each([
    '.openknowledge',
    '.open-knowledge',
    '.openknowledge-beta',
    '.open-knowledge-beta',
    '.openknowledge-cloud',
    '.open-knowledge-cloud',
    '.openknowledge-oss',
    '.openknowledge-dev',
    '.open-knowledge-dev',
    '.openknowledge-internal-0123456789abcdef',
    '.ok',
    '.ok-beta',
    '.ok-dev',
    '.ok-cloud',
  ])('protects both credential files directly under %s', (home) => {
    for (const name of ['auth.yml', 'secrets.yml']) {
      const path = `/home/user/${home}/${name}`;
      expect(isProtectedUploadSource(path), path).toBe(true);
      expect(isProtectedUploadSource(path, KEYNOTE_HEAD), path).toBe(true);
    }
  });

  test('recognizes product home aliases on disk', () => {
    expect(isProtectedUploadSource('C:\\Users\\me\\.OPENKNOWLEDGE-BETA\\AUTH.YML::$DATA')).toBe(
      true,
    );
    expect(isProtectedUploadSource('C:\\Users\\me\\OPENKN~1\\secrets.yml')).toBe(true);
  });

  test('keeps ordinary YAML files available outside the product home credential paths', () => {
    for (const path of [
      'project/auth.yml',
      'project/secrets.yml',
      '.openknowledge/uploads/auth.yml',
      '.openknowledge/config.yml',
      '.openknowledge-internal-notes/secrets.yml',
    ]) {
      expect(isProtectedUploadSource(path), path).toBe(false);
    }
  });

  test.each([
    '/Users/me/project/.env',
    '/Users/me/project/.env.local',
    '/Users/me/.ssh/config',
    '/Users/me/.aws/credentials',
    '/Users/me/.npmrc',
    '/Users/me/keys/id_rsa',
    '/Users/me/keys/id_ed25519.pub',
    '/Users/me/keys/id_rsa.key',
    '/Users/me/certs/server.pem',
    '/Users/me/certs/store.p12',
    'C:\\Users\\me\\.ssh\\known_hosts',
    '/Users/me/project/.ENV',
    '/Users/me/.codex/auth.json',
    'C:\\Users\\me\\.m2\\settings.xml',
    'C:\\Users\\me\\AppData\\Roaming\\gcloud\\credentials.db',
    'C:\\Users\\me\\AppData\\Roaming\\rclone\\rclone.conf',
  ])('%s is protected', (path) => {
    expect(isProtectedUploadSource(path)).toBe(true);
  });

  test.each([
    'C:\\Users\\me\\project\\.env::$DATA',
    'C:\\Users\\me\\project\\ENV~1',
    'C:\\Users\\me\\project\\credentials:$DATA',
    'C:\\Users\\me\\project\\CREDEN~1',
    'C:\\Users\\me\\SSH~1\\config',
    'D:\\backup\\AZURE~1\\PROFILE\\notes.md',
    'D:\\backup\\.Azure\\accessTokens.json::$DATA',
    'D:\\backup\\.CONFIG\\GCLOUD~1\\nested\\profile.db',
    'D:\\backup\\CONFIG~1\\RCLONE~1\\RCLONE~1.CON::$DATA',
    'D:\\backup\\.config\\rclone\\rclone.conf:stream',
    'D:\\backup\\.boto::$DATA',
    'D:\\backup\\BASH_H~1',
    'D:\\backup\\ZSH_HI~1',
    'D:\\backup\\VAULT-~1',
    'D:\\backup\\S3CFG~1',
    'D:\\backup\\CLIENT~1.OVP',
    'D:\\backup\\PERSON~1.KDB',
    'D:\\backup\\SIGNIN~1.P8:stream',
    'D:\\backup\\Service-Account-PROD.JSON::$DATA',
    'D:\\backup\\SERVIC~1.JSO',
    'D:\\backup\\APPLIC~1.JSO',
    'D:\\backup\\CONSOL~1.TXT',
    'D:\\backup\\VISUAL~1.TXT',
    'D:\\backup\\AppData\\Roaming\\GITHUB~1\\hosts.yml',
  ])(
    '%s, a Windows stream or short-name spelling of a protected file, is protected by name and by its bytes',
    (path) => {
      expect(isProtectedUploadSource(path)).toBe(true);
      expect(isProtectedUploadSource(path, new Uint8Array([1, 2, 3, 4]))).toBe(true);
    },
  );

  test.each([
    '/Users/me/Downloads/diagram.png',
    '/Users/me/Documents/Quarterly deck.key',
    '/Users/me/Documents/notes.pdf',
    'C:\\Users\\me\\Pictures\\photo.jpg',
    '/Users/me/.codex/skills/my-skill/SKILL.md',
    '/Users/me/project/src/auth.json',
    '/Users/me/project/.mcp.json',
    '/Users/me/project/locales/en/credentials.json',
    '/Users/me/project/service-account.md',
    'D:\\backup\\SERVIC~1.MD',
    'D:\\backup\\APPLIC~1\\notes.md',
    'D:\\backup\\CONFIG~1\\other\\RCLONE~1.CON',
  ])('%s is not protected', (path) => {
    expect(isProtectedUploadSource(path)).toBe(false);
  });

  test('the project content floor still withholds a .key file that uploads leave to the type sniff', () => {
    expect(isSecretBearingFile('slides/Quarterly deck.key')).toBe(true);
    expect(isProtectedUploadSource('/Users/me/slides/Quarterly deck.key')).toBe(false);
  });
});

describe('.env template files', () => {
  test.each([
    '.env.example',
    '.env.sample',
    '.env.template',
    'nested/.env.example',
    'apps/web/.ENV.Template',
  ])('%s is not secret-bearing', (path) => {
    expect(isSecretBearingFile(path)).toBe(false);
    expect(isProtectedUploadSource(`/Users/me/project/${path}`)).toBe(false);
  });

  test.each([
    '.env',
    '.env.local',
    '.env.production',
    '.env.example.local',
    '.env.examples',
    'nested/.env.development',
    'apps/web/.ENV.LOCAL',
  ])('%s stays secret-bearing', (path) => {
    expect(isSecretBearingFile(path)).toBe(true);
    expect(isProtectedUploadSource(`/Users/me/project/${path}`)).toBe(true);
  });
});
