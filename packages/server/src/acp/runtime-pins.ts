export type ManagedRuntimeTarget =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-arm64'
  | 'linux-x64'
  | 'win32-arm64'
  | 'win32-x64';

export interface RuntimeArchivePin {
  filename: string;
  sha256: string;
}

export interface ManagedRuntimeReleasePin {
  version: string;
  targets: Record<ManagedRuntimeTarget, RuntimeArchivePin>;
}

export const runtimePins: Record<'node' | 'uv', ManagedRuntimeReleasePin> = {
  node: {
    version: 'v24.24.0',
    targets: {
      'darwin-arm64': {
        filename: 'node-v24.24.0-darwin-arm64.tar.gz',
        sha256: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
      },
      'darwin-x64': {
        filename: 'node-v24.24.0-darwin-x64.tar.gz',
        sha256: '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
      },
      'linux-arm64': {
        filename: 'node-v24.24.0-linux-arm64.tar.gz',
        sha256: 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8',
      },
      'linux-x64': {
        filename: 'node-v24.24.0-linux-x64.tar.gz',
        sha256: 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937',
      },
      'win32-arm64': {
        filename: 'node-v24.24.0-win-arm64.zip',
        sha256: 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f',
      },
      'win32-x64': {
        filename: 'node-v24.24.0-win-x64.zip',
        sha256: '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
      },
    },
  },
  uv: {
    version: '0.14.0',
    targets: {
      'darwin-arm64': {
        filename: 'uv-aarch64-apple-darwin.tar.gz',
        sha256: '9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1',
      },
      'darwin-x64': {
        filename: 'uv-x86_64-apple-darwin.tar.gz',
        sha256: '07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45',
      },
      'linux-arm64': {
        filename: 'uv-aarch64-unknown-linux-gnu.tar.gz',
        sha256: '8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef',
      },
      'linux-x64': {
        filename: 'uv-x86_64-unknown-linux-gnu.tar.gz',
        sha256: '5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9',
      },
      'win32-arm64': {
        filename: 'uv-aarch64-pc-windows-msvc.zip',
        sha256: '8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404',
      },
      'win32-x64': {
        filename: 'uv-x86_64-pc-windows-msvc.zip',
        sha256: '4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f',
      },
    },
  },
};
