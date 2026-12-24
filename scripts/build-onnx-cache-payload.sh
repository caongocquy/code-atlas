#!/usr/bin/env bash
set -euo pipefail
cmake_archive="$RUNNER_TEMP/cmake-3.31.8-macos-universal.tar.gz"
curl --fail --location --silent --show-error \
  https://github.com/Kitware/CMake/releases/download/v3.31.8/cmake-3.31.8-macos-universal.tar.gz \
  --output "$cmake_archive"
echo "d1449f969c54d5c00886d5b643340d493dfb3c81cb39ee29b35453395c11ebf7  $cmake_archive" | shasum -a 256 --check
tar -xzf "$cmake_archive" -C "$RUNNER_TEMP"
cmake_bin="$RUNNER_TEMP/cmake-3.31.8-macos-universal/CMake.app/Contents/bin"
echo "$cmake_bin" >> "$GITHUB_PATH"
export PATH="$cmake_bin:$PATH"
cmake --version
python3 -m pip install -r .onnx-source/tools/ci_build/github/linux/docker/scripts/requirements.txt
env -u VCPKG_INSTALLATION_ROOT -u VCPKG_ROOT node scripts/build-onnx-darwin-x64.mjs .onnx-source "$RUNNER_TEMP/code-atlas-onnx-native"
