#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "prepare-widget requires macOS." >&2
  exit 1
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
desktop_dir="$(cd "$script_dir/.." && pwd)"
repo_root="$(cd "$desktop_dir/.." && pwd)"
package_dir="$repo_root/app"
output_dir="$desktop_dir/src-tauri/widget/OpenCodexWidget.appex"
configuration="${CONFIGURATION:-release}"
universal="${UNIVERSAL:-1}"

if [[ "$configuration" != "debug" && "$configuration" != "release" ]]; then
  echo "CONFIGURATION must be debug or release." >&2
  exit 1
fi

if [[ "$universal" != "0" && "$universal" != "1" ]]; then
  echo "UNIVERSAL must be 0 or 1." >&2
  exit 1
fi

# A widget extension is loaded by the system, not by the app, so it is validated on its own
# terms: notarization rejects any Mach-O inside it that lacks the hardened runtime, and macOS
# refuses to register an extension whose signature does not chain to the containing app's team.
# An ad-hoc signature satisfies neither, and the ad-hoc branch is the default whenever no
# identity reaches this script. Resolve that before the build so a misconfigured release fails
# in a second rather than after a universal Swift build.
if [[ -n "${MACOS_SIGN_IDENTITY:-}" ]]; then
  sign_identity="$MACOS_SIGN_IDENTITY"
  timestamp_arg=(--timestamp)
elif [[ "${WIDGET_SIGN_REQUIRED:-0}" == "1" ]]; then
  # A release that signs everything else and ad-hoc signs the widget produces an app that
  # ships either way and simply has no widget. Refuse instead.
  echo "WIDGET_SIGN_REQUIRED=1 but MACOS_SIGN_IDENTITY is empty; refusing to ad-hoc sign a release widget." >&2
  exit 1
else
  sign_identity="-"
  timestamp_arg=(--timestamp=none)
fi

# Keep per-arch SwiftPM scratch and manifest caches inside the gitignored app/.build tree so
# incremental builds reuse compiled modules without colliding across worktrees, and serialize
# concurrent invocations before touching shared caches or output_dir.
cache_root="$package_dir/.build/widget-cache"
build_root="$cache_root/$configuration"
mkdir -p "$build_root"

tmp_base="${TMPDIR:-/tmp}"
tmp_base="${tmp_base%/}"
staging_dir="$(mktemp -d "$tmp_base/opencodex-widget.XXXXXX")"
build_pids=()
cleanup() {
  local pid
  for pid in "${build_pids[@]+"${build_pids[@]}"}"; do
    if kill -0 "$pid" 2>/dev/null; then
      if command -v pkill >/dev/null 2>&1; then
        pkill -TERM -P "$pid" 2>/dev/null || true
      fi
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  exec 9>&- 2>/dev/null || true
  rm -rf "$staging_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

lock_file="$cache_root/.lock"
exec 9>"$lock_file"
if command -v flock >/dev/null 2>&1; then
  flock 9
elif command -v perl >/dev/null 2>&1; then
  PERL5OPT='' PERL5LIB='' perl -MFcntl=:flock -e '
    open(my $fh, ">&=", 9) or die "Cannot attach widget build lock fd: $!\n";
    flock($fh, LOCK_EX) or die "Cannot lock widget build cache: $!\n";
  '
else
  echo "Neither flock nor perl is available to lock $build_root." >&2
  exit 1
fi

run_swift_build() {
  local arch="$1"
  local log_file="$2"
  local scratch="$build_root/$arch"
  # Isolate SwiftPM cache and manifest cache per arch so concurrent arm64 and x86_64 builds
  # never contend on ~/Library/Caches/org.swift.swiftpm SQLite databases.
  exec swift build \
    --package-path "$package_dir" \
    --scratch-path "$scratch" \
    --cache-path "$scratch/cache" \
    --manifest-cache local \
    -c "$configuration" \
    --arch "$arch" \
    --product OpenCodexWidget >"$log_file" 2>&1
}

resolve_widget_bin() {
  local arch="$1"
  local scratch="$build_root/$arch"
  local candidate="$scratch/${arch}-apple-macosx/${configuration}/OpenCodexWidget"
  if [[ -x "$candidate" ]]; then
    printf '%s\n' "$candidate"
    return 0
  fi
  local bin_dir
  bin_dir="$(exec 9>&-; swift build \
    --package-path "$package_dir" \
    --scratch-path "$scratch" \
    --cache-path "$scratch/cache" \
    --manifest-cache local \
    -c "$configuration" \
    --arch "$arch" \
    --show-bin-path | tail -n 1)"
  printf '%s/OpenCodexWidget\n' "$bin_dir"
}

if [[ "$universal" == "1" ]]; then
  arm64_log="$staging_dir/arm64.log"
  x86_64_log="$staging_dir/x86_64.log"
  # Close lock fd 9 in background subshells so lingering toolchain children never hold the lock.
  ( exec 9>&-; run_swift_build arm64 "$arm64_log" ) &
  arm64_pid=$!
  build_pids+=("$arm64_pid")
  ( exec 9>&-; run_swift_build x86_64 "$x86_64_log" ) &
  x86_64_pid=$!
  build_pids+=("$x86_64_pid")

  arm64_status=0
  wait "$arm64_pid" || arm64_status=$?
  x86_64_status=0
  wait "$x86_64_pid" || x86_64_status=$?
  build_pids=()

  if [[ "$arm64_status" -ne 0 || "$x86_64_status" -ne 0 ]]; then
    if [[ "$arm64_status" -ne 0 ]]; then
      echo "arm64 Swift build failed (exit $arm64_status):" >&2
      cat "$arm64_log" >&2
    fi
    if [[ "$x86_64_status" -ne 0 ]]; then
      echo "x86_64 Swift build failed (exit $x86_64_status):" >&2
      cat "$x86_64_log" >&2
    fi
    exit 1
  fi

  if [[ -s "$arm64_log" ]]; then
    cat "$arm64_log" >&2
  fi
  if [[ -s "$x86_64_log" ]]; then
    cat "$x86_64_log" >&2
  fi

  arm64_bin="$(resolve_widget_bin arm64)"
  x86_64_bin="$(resolve_widget_bin x86_64)"
  executable="$staging_dir/OpenCodexWidget"
  lipo -create "$arm64_bin" "$x86_64_bin" -output "$executable"
else
  host_arch="$(uname -m)"
  host_log="$staging_dir/$host_arch.log"
  ( exec 9>&-; run_swift_build "$host_arch" "$host_log" ) &
  host_pid=$!
  build_pids=("$host_pid")
  host_status=0
  wait "$host_pid" || host_status=$?
  build_pids=()
  if [[ "$host_status" -ne 0 ]]; then
    echo "$host_arch Swift build failed (exit $host_status):" >&2
    cat "$host_log" >&2
    exit "$host_status"
  fi
  if [[ -s "$host_log" ]]; then
    cat "$host_log" >&2
  fi
  executable="$(resolve_widget_bin "$host_arch")"
fi

[[ -x "$executable" ]] || { echo "Swift build did not produce $executable" >&2; exit 1; }

rm -rf "$output_dir"
mkdir -p "$output_dir/Contents/MacOS"
cp "$executable" "$output_dir/Contents/MacOS/OpenCodexWidget"
cp "$package_dir/Widget-Info.plist" "$output_dir/Contents/Info.plist"

version="$(sed -n 's/^[[:space:]]*"version": "\([^"]*\)",/\1/p' "$desktop_dir/src-tauri/tauri.conf.json" | head -n 1)"
version_core="${version%%-*}"
[[ "$version_core" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "Invalid Tauri version: $version" >&2
  exit 1
}
plutil -replace CFBundleShortVersionString -string "$version_core" "$output_dir/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$version_core" "$output_dir/Contents/Info.plist"

# Sign inside out over every Mach-O the bundle actually contains, chosen by magic bytes rather
# than by name. Today that set is the single widget executable, but a name or extension filter
# is the thing that fails silently when it stops being true: a helper tool or an embedded
# dylib carries no suffix to match, stays unsigned, and the whole submission comes back
# "The binary is not signed with a valid Developer ID certificate" with the bundle itself
# looking perfectly signed.
mach_o_members=()
while IFS= read -r candidate; do
  [[ "$(file -b "$candidate")" == *"Mach-O"* ]] || continue
  mach_o_members+=("$candidate")
done < <(find "$output_dir" -type f -not -path "*/_CodeSignature/*")

[[ ${#mach_o_members[@]} -gt 0 ]] || { echo "No Mach-O binary found in $output_dir" >&2; exit 1; }

for member in "${mach_o_members[@]}"; do
  codesign --force --sign "$sign_identity" --options runtime "${timestamp_arg[@]}" "$member"
done

# The bundle seal goes on last and is the only signature that carries the entitlements.
codesign --force --sign "$sign_identity" --entitlements "$package_dir/Widget.entitlements" \
  --options runtime "${timestamp_arg[@]}" "$output_dir"

codesign --verify --deep --strict "$output_dir"
# `runtime` is 0x10000 in the code directory flags. Asserting it here is what turns a silently
# unnotarizable widget into a failed build. The output is captured rather than piped into a
# matcher: `set -o pipefail` plus a matcher that exits on its first hit makes codesign die of
# SIGPIPE, and the check then fails on exactly the signatures it was meant to accept.
signature_display="$(codesign --display --verbose=4 "$output_dir" 2>&1)"
case "$signature_display" in
  *"flags="*"runtime"*) ;;
  *)
    echo "Widget signature is missing the hardened runtime:" >&2
    echo "$signature_display" >&2
    exit 1
    ;;
esac

echo "$output_dir"
