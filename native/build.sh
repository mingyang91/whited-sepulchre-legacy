#!/bin/bash
# 编译 native/ 下的空间音频探针。
#   ./build.sh            编出 build/probe（Info.plist 嵌进 Mach-O）
#   ./build.sh selftest   再编出 build/ws-selftest 并跑完 50 项 WebSocket 自检
#
# 只用到命令行工具里的 swiftc 和 macOS SDK，不需要完整 Xcode。
set -euo pipefail
cd "$(dirname "$0")"

case "$(uname -m)" in
  arm64) TRIPLE=arm64-apple-macosx14.0 ;;
  x86_64) TRIPLE=x86_64-apple-macosx14.0 ;;
  *) echo "build.sh: 不认识的架构 $(uname -m)" >&2; exit 2 ;;
esac

mkdir -p build
FLAGS=(-O -target "$TRIPLE")

# -sectcreate 是链接器参数，swiftc 不认识，必须每个 token 前加 -Xlinker。
# 少了这一段，读 AirPods 姿态时没有 NSMotionUsageDescription，授权会失败。
swiftc "${FLAGS[@]}" -o build/probe main.swift websocket.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist \
  -framework AVFoundation -framework CoreAudio -framework CoreMotion

if ! otool -l build/probe | grep -q __info_plist; then
  echo "build.sh: build/probe 里没有 __info_plist 段" >&2
  exit 1
fi
echo "built build/probe（${TRIPLE}，Info.plist 已嵌入）"

case "${1:-}" in
  "") ;;
  selftest)
    swiftc "${FLAGS[@]}" -o build/ws-selftest websocket.swift tests/ws-selftest/main.swift
    ./build/ws-selftest
    ;;
  *)
    echo "用法: ./build.sh [selftest]" >&2
    exit 2
    ;;
esac
