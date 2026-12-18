#!/usr/bin/env bash
# Builds the iPhone app as an unsigned .ipa, for installing with SideStore
# (which signs it with your own Apple ID). Run on a Mac with Xcode and Node 24+:
#
#   ios/build-ipa.sh            -> ios/build/Calendar.ipa
#
# See docs/iphone-app.md.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
web="$here/../web"
out="$here/build"

command -v xcodebuild >/dev/null || { echo "Xcode is needed (App Store), then: sudo xcode-select -s /Applications/Xcode.app" >&2; exit 1; }
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$node_major" -lt 24 ]; then
  echo "Node 24 or newer is needed (the Capacitor CLI requires it). Found: $(node -v 2>/dev/null || echo none)" >&2
  exit 1
fi

echo "==> Building the web app"
cd "$web"
npm ci
npm run build

echo "==> Copying it into the Xcode project"
npx cap sync ios

# The app's version is the web app's (web/package.json); the build number
# comes from BUILD_NUMBER (CI sets it), else 1.
version="$(node -p 'require("./package.json").version')"
build="${BUILD_NUMBER:-1}"

echo "==> Building the app $version ($build), unsigned"
rm -rf "$out"
mkdir -p "$out"
xcodebuild \
  -project "$here/App/App.xcodeproj" \
  -scheme App \
  -configuration Release \
  -destination "generic/platform=iOS" \
  -archivePath "$out/App.xcarchive" \
  -derivedDataPath "$out/DerivedData" \
  MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="$build" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
  archive >"$out/xcodebuild.log" 2>&1 || {
  grep -E "error:" "$out/xcodebuild.log" | head -20 >&2 || true
  tail -30 "$out/xcodebuild.log" >&2
  echo "The Xcode build failed; the full log is $out/xcodebuild.log" >&2
  exit 1
}

app="$out/App.xcarchive/Products/Applications/App.app"
[ -d "$app" ] || { echo "The build did not produce App.app; see $out/xcodebuild.log" >&2; exit 1; }

echo "==> Packaging"
mkdir -p "$out/Payload"
cp -R "$app" "$out/Payload/"
(cd "$out" && zip -qry Calendar.ipa Payload && rm -rf Payload)
echo "Done: $out/Calendar.ipa"
