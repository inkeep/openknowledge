import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_PRODUCTS,
  desktopWindowsExecutableName,
  PACKAGED_DESKTOP_PRODUCT_NAMES,
} from '@inkeep/openknowledge-core';
import { resolveHelperBundleBinary } from '@inkeep/openknowledge-core/helper-bundle';
import { describe, expect, test } from 'vitest';
import {
  createVariantBuilderConfig,
  createVariantHelperInfo,
  parseBuilderConfig,
} from '../../scripts/desktop-variant-config.ts';
import { DESKTOP_VARIANTS, type DesktopVariantName } from '../../src/shared/desktop-variant.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '../..');
const helperPlistPath = resolve(desktopRoot, 'build/helper-bundle/Info.plist');
const electronBuilderYmlPath = resolve(desktopRoot, 'electron-builder.yml');
const okShPath = resolve(desktopRoot, 'resources/cli/bin/ok.sh');
const okCmdPath = resolve(desktopRoot, 'resources/cli/bin/ok.cmd');
const okPs1Path = resolve(desktopRoot, 'resources/cli/bin/ok.ps1');
const okLinuxPath = resolve(desktopRoot, 'resources/cli/bin/ok-linux.sh');

function extractPlistString(content: string, key: string): string | null {
  const re = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`);
  return content.match(re)?.[1] ?? null;
}

describe('packaged helper resolution and platform launchers', () => {
  test.each(Object.keys(DESKTOP_VARIANTS) as DesktopVariantName[])(
    'the spawn-site resolver finds the helper the %s packaging writes',
    (variantName) => {
      const config = createVariantBuilderConfig(
        parseBuilderConfig(readFileSync(electronBuilderYmlPath, 'utf8')),
        variantName,
        {
          includePath: 'installer.nsh',
          postInstallPath: 'deb-postinst.sh',
          postRemovePath: 'deb-postrm.sh',
          postTransactionPath: 'rpm-posttrans.sh',
          localEntitlementsPath: 'entitlements.mac.local.plist',
          signedEntitlementsPath: 'entitlements.mac.signed.plist',
          helperInfoPath: 'helper-Info.plist',
          profileAvailable: false,
        },
        '0.0.0-beta.0',
      );
      const helperInfoTarget = config.mac.extraFiles.find(
        (entry) => entry.from === 'helper-Info.plist',
      )?.to;
      const bundleDir = helperInfoTarget?.match(
        /^(Frameworks\/[^/]+\.app)\/Contents\/Info\.plist$/,
      )?.[1];
      const executable = extractPlistString(
        createVariantHelperInfo(readFileSync(helperPlistPath, 'utf8'), variantName, '0.0.0-beta.0'),
        'CFBundleExecutable',
      );
      expect(bundleDir).toBeDefined();
      expect(executable).not.toBeNull();
      const app = `/Applications/${config.productName}.app`;
      expect(resolveHelperBundleBinary(`${app}/Contents/MacOS/${config.productName}`)).toBe(
        `${app}/Contents/${bundleDir}/Contents/MacOS/${executable}`,
      );
    },
  );

  test('ok.sh derives the helper path from its enclosing app bundle', () => {
    const okSh = readFileSync(okShPath, 'utf8');
    expect(okSh).toContain('APP_NAME="$(basename "$APP_PATH" .app)"');
    expect(okSh).toContain('Frameworks/$APP_NAME Server.app/Contents/MacOS/$APP_NAME Helper');
  });

  test('ok.sh gates the helper redirect to the mcp + start subcommands only', () => {
    const okSh = readFileSync(okShPath, 'utf8');
    expect(okSh).toMatch(/case\s+"\$1"\s+in/);
    expect(okSh).toMatch(/mcp\|start\)/);
  });

  test('platform wrappers recognize every packaged desktop executable', () => {
    const cmd = readFileSync(okCmdPath, 'utf8');
    const ps1 = readFileSync(okPs1Path, 'utf8');
    const linux = readFileSync(okLinuxPath, 'utf8');
    for (const product of PACKAGED_DESKTOP_PRODUCT_NAMES.map((name) => DESKTOP_PRODUCTS[name])) {
      expect(cmd).toContain(`"${desktopWindowsExecutableName(product)}"`);
      expect(ps1).toContain(`'${desktopWindowsExecutableName(product)}'`);
      expect(linux).toContain(product.linuxExecutableName);
    }
  });
});
