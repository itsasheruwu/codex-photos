#!/bin/sh
set -eu

cd "$(dirname "$0")"
work="$(mktemp -d "${TMPDIR:-/tmp}/photos-build.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT

# Sign in a private staging directory. iCloud Drive may attach Finder
# metadata to the destination .app between compilation and signing.
app="$work/Photos Reader.app"
/usr/bin/plutil -lint Info.plist
mkdir -p "$app/Contents/MacOS" ../plugins/photos/bin
# File providers can change a source file's mtime during compilation.
install -m 644 main.swift "$work/main.swift"
for arch in arm64 x86_64; do
  /usr/bin/xcrun --sdk macosx swiftc -O -target "$arch-apple-macosx12.0" \
    -module-cache-path "$work/modules" "$work/main.swift" -o "$work/$arch"
done
/usr/bin/lipo -create "$work/arm64" "$work/x86_64" -output "$app/Contents/MacOS/PhotosReader"
install -m 644 Info.plist "$app/Contents/"
/usr/bin/codesign --force --sign - --timestamp=none "$app"
/usr/bin/codesign --verify --strict --all-architectures "$app"
/usr/bin/ditto --noextattr "$app" "../plugins/photos/bin/Photos Reader.app"
