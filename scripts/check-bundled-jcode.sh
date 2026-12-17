#!/bin/bash
# check-bundled-jcode.sh - the app's bundled Jcode runtime in a built Mac
# bundle (docs/jcode-client.md): both architectures' binaries under
# Contents/Resources/jcode/darwin-<arch>/jcode, outside app.asar, each
# executable with the expected Mach-O slice, and the host architecture's
# binary answering `--version` with an empty environment. The platform
# packages must not also sit in app.asar.unpacked (they would double the
# archive's size).
#
# Run by scripts/verify-app.sh (every release gate) and by the package smoke
# in verify.yml on the dev bundle.
#
#   check-bundled-jcode.sh <app>
set -euo pipefail

APP_DIR="${1:-}"
fail() {
  echo "verify-app: FAIL: $1" >&2
  exit 1
}
[[ -n "$APP_DIR" && -d "$APP_DIR" ]] || fail "usage: check-bundled-jcode.sh <app>"
APP_DIR="${APP_DIR%/}"

[[ ! -e "$APP_DIR/Contents/Resources/app.asar.unpacked/node_modules/@1jehuang" ]] \
  || fail "the Jcode platform packages are unpacked inside app.asar.unpacked/node_modules/@1jehuang (electron-builder.yml must keep them out of the archive)"

case "$(uname -m)" in
  arm64) HOST_JCODE_ARCH=arm64 ;;
  *) HOST_JCODE_ARCH=x64 ;;
esac

for JCODE_ARCH in arm64 x64; do
  JCODE_BIN="$APP_DIR/Contents/Resources/jcode/darwin-$JCODE_ARCH/jcode"
  [[ -x "$JCODE_BIN" ]] \
    || fail "the Jcode runtime for $JCODE_ARCH (Contents/Resources/jcode/darwin-$JCODE_ARCH/jcode) is missing or not executable"
  JCODE_SLICE="$JCODE_ARCH"
  [[ "$JCODE_ARCH" == x64 ]] && JCODE_SLICE=x86_64
  [[ "$(file -b "$JCODE_BIN")" == *Mach-O*"$JCODE_SLICE"* ]] \
    || fail "the Jcode runtime for $JCODE_ARCH is not a $JCODE_SLICE Mach-O: $(file -b "$JCODE_BIN")"
done

JCODE_VERSION="$(env -i "$APP_DIR/Contents/Resources/jcode/darwin-$HOST_JCODE_ARCH/jcode" --version 2>&1)" \
  || fail "the Jcode runtime did not run: $JCODE_VERSION"
[[ "$JCODE_VERSION" == "jcode v"* ]] \
  || fail "the Jcode runtime answered '$JCODE_VERSION', not a jcode version"

LICENSE_FILE="$APP_DIR/Contents/Resources/licenses/jcode-LICENSE.md"
[[ -s "$LICENSE_FILE" ]] \
  || fail "the Jcode runtime's license file (Contents/Resources/licenses/jcode-LICENSE.md) is missing or empty"

echo "$JCODE_VERSION"
