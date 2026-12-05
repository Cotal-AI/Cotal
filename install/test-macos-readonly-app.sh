#!/usr/bin/env bash
set -euo pipefail
[[ $(uname -s) == Darwin && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
export DO_NOT_TRACK=1 COTAL_TELEMETRY=off
out=$1
mkdir -p "$out"
sw_vers >"$out/platform.txt"
git rev-parse HEAD >"$out/head.txt"
scratch=$(mktemp -d "$RUNNER_TEMP/cotal-readonly.XXXXXX")
mounted=0
cleanup() {
  if (( mounted )); then /usr/bin/hdiutil detach "$scratch/Mounted App" >>"$out/image.log" 2>&1 || return; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
resources="$scratch/payload/Cotal.app/Contents/Resources"
mkdir -p "$resources/bin" "$resources/runtime" "$scratch/home" "$scratch/Mounted App"
printf '{}\n' >"$resources/runtime/desktop-runtime.json"
printf '#!/bin/sh\nprintf "cotal-ai 0.197.2\\n"\n' >"$resources/bin/cotal"
chmod +x "$resources/bin/cotal"
/usr/bin/hdiutil create -quiet -format UDRO -srcfolder "$scratch/payload" -volname CotalTest "$scratch/app.dmg" >"$out/image.log" 2>&1
/usr/bin/hdiutil attach -readonly -nobrowse -mountpoint "$scratch/Mounted App" "$scratch/app.dmg" >>"$out/image.log" 2>&1
mounted=1
ln -s "$scratch/Mounted App" "$scratch/home/Applications"
app="$scratch/Mounted App/Cotal.app/Contents/Resources"
/usr/bin/stat -f %m "$app" >"$out/stat.txt"
/bin/df -P "$app" >"$out/df.txt"
/sbin/mount | grep -F " on $scratch/Mounted App (" >"$out/mount.txt"
grep -F 'read-only' "$out/mount.txt"
unset COTAL_BIN_DIR COTAL_INSTALL_DIR COTAL_HOME XDG_DATA_HOME
export HOME="$scratch/home"
sh install.sh --dry-run >"$out/dry-run.txt" 2>&1
if grep -F 'for the Cotal app' "$out/dry-run.txt"; then
  echo 'FAIL: shell installer selected the app on the read-only disk image' | tee "$out/verdict.txt"
  exit 1
fi
grep -F 'Dry run. Nothing was changed.' "$out/dry-run.txt"
echo 'PASS: shell installer skipped the app on the read-only disk image' | tee "$out/verdict.txt"
