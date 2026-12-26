#!/bin/sh
# Local source build only. The host is loaded from the original checkout.
set -eu
cd "$(dirname "$0")"
cargo build --locked --release
app="target/Doolittle GPUI.app"
mkdir -p "$app/Contents/MacOS"
cp target/release/doolittle-gpui "$app/Contents/MacOS/"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>doolittle-gpui</string>
<key>CFBundleName</key><string>Doolittle GPUI</string>
<key>CFBundleIdentifier</key><string>ai.doolittle.gpui.prototype</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
