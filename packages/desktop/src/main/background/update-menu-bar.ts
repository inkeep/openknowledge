import { dirname, join } from 'node:path';

const waitForShipIt = `
fail() {
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the menu bar app was not reopened after an update at quit: $1" >&2
  exit 1
}
cd /
job="gui/$(id -u)/$1.ShipIt"
launchctl print "$job" >/dev/null 2>&1 || job="system/$1.ShipIt"
remaining=300
while [ "$remaining" -gt 0 ]; do
  status=$(launchctl print "$job") || fail "the $job job is gone"
  case "$status" in
    *"state = not running"*"last exit code = 0"*)
      installed=$(plutil -extract CFBundleShortVersionString raw "$2/Contents/Info.plist") || fail "its version could not be read"
      [ "$installed" = "$3" ] || fail "version $installed is installed, not $3"
      open -g "$2" || fail "macOS could not open it"
      exit 0
      ;;
  esac
  remaining=$((remaining - 1))
  sleep 1
done
fail "$job did not finish installing"
`;

export function menuBarAppPath(execPath: string, productName: string): string {
  return join(dirname(dirname(execPath)), 'Library', 'LoginItems', `${productName} Menu.app`);
}

export function menuBarAfterUpdate(
  execPath: string,
  product: { appId: string; productName: string },
  version: string,
) {
  return [
    '-c',
    waitForShipIt,
    'resume-menu-bar',
    product.appId,
    menuBarAppPath(execPath, product.productName),
    version,
  ];
}
