import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

const tags = 'com.apple.metadata:_kMDItemUserTags';
const openWith = 'com.apple.LaunchServices.OpenWith';

export function markMacFile(path: string): void {
  const write = (name: string, value: string) =>
    execFileSync('/usr/bin/xattr', ['-w', name, `<plist version="1.0">${value}</plist>`, path]);
  write(tags, '<array><string>Green\n2</string></array>');
  write(openWith, '<dict><key>bundleidentifier</key><string>com.apple.TextEdit</string></dict>');
  execFileSync('/bin/chmod', ['+a', 'everyone allow readattr', path]);
  execFileSync('/usr/bin/SetFile', ['-d', '05/12/2025 12:00:00', path]);
}

export function macFileMetadata(path: string) {
  const read = (name: string) => execFileSync('/usr/bin/xattr', ['-px', name, path]);
  return {
    tags: read(tags),
    openWith: read(openWith),
    acl: execFileSync('/bin/ls', ['-le', path], { encoding: 'utf8' }).split('\n').slice(1),
    birth: statSync(path, { bigint: true }).birthtimeNs,
  };
}
