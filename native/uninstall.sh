#!/bin/bash
# 撤销 install.sh：删掉 Chrome 用户级目录里的 host 清单。
#   ./uninstall.sh             删清单，并列出本仓库 native/build/probe 还在跑的进程
#   ./uninstall.sh --kill      另外结束这些进程（别的路径下的 probe 不动）
#   ./uninstall.sh --dry-run   只打印每一步，不删文件、不结束进程；可以和 --kill 一起用
#
# 「运动与健身」授权不归本脚本管，结束时打印撤销它的办法。
set -euo pipefail

HOST_NAME=com.whitedsepulchre.spatial_probe

usage() {
  echo "用法: ./uninstall.sh [--kill] [--dry-run]"
}

die() {
  echo "uninstall.sh: $*" >&2
  exit 1
}

DRY_RUN=0
KILL=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --kill) KILL=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "uninstall.sh: 不认识的参数 $arg" >&2; usage >&2; exit 2 ;;
  esac
done

[ "$(uname -s)" = Darwin ] || die "只支持 macOS：清单目录按 macOS 上 Chrome 的位置写。"
[ -n "${HOME:-}" ] || die "HOME 没有设置，算不出 Chrome 的清单目录。"
[ "$(id -u)" != 0 ] || die "不要用 sudo 运行：清单在你自己的用户目录里，要找的进程也是你自己的。"

# 用 /bin/pwd 而不是 bash 内建的 pwd：内建的保留敲进去的大小写，磁盘不区分大小写时
# 同一个目录会算出几种写法，和进程表里的真实路径对不上。
NATIVE_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && /bin/pwd -P)
PROBE=$NATIVE_DIR/build/probe
WRAPPER=$NATIVE_DIR/whited-sepulchre-probe-host
MANIFEST="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/$HOST_NAME.json"

[ -f "$WRAPPER" ] || die "$NATIVE_DIR 不是本仓库的 native/ 目录（没有 whited-sepulchre-probe-host）。请直接运行仓库里的 native/uninstall.sh，不要经符号链接。"
case "$PROBE" in
  *[[:cntrl:]]*) die "仓库路径里有控制字符，没法可靠地比对进程: $PROBE" ;;
esac

if [ "$DRY_RUN" = 1 ]; then
  echo "演练：下面只打印步骤，不删文件、不结束进程。"
fi

# ---- 1. 清单 ----
echo "[1/2] 清单文件 $MANIFEST"
if [ ! -e "$MANIFEST" ] && [ ! -L "$MANIFEST" ]; then
  echo "  本来就没有，不用删。"
else
  # 清单可能是另一份检出装的，或者 path 被手工改过（例如指向 tools/sim-pose.mjs）。照样删，但说一声。
  installed_path=$(plutil -extract path raw -o - "$MANIFEST" 2>/dev/null) || installed_path=
  if [ -n "$installed_path" ] && [ "$installed_path" != "$WRAPPER" ]; then
    echo "  注意：这份清单的 path 是 ${installed_path}，不是本仓库的包装脚本。"
    echo "  第 2 步只找本仓库的 probe，那个程序拉起的进程不在其中。"
  fi
  if [ "$DRY_RUN" = 1 ]; then
    echo "  将删除。"
  else
    rm -f "$MANIFEST"
    echo "  已删除。之后扩展再连 host 会立刻失败。"
  fi
fi

# ---- 2. 还在跑的 host ----
# 候选进程有两个来源，每一个都要再核对「可执行文件就是这个文件」才算数：
#   a. pgrep -f 按正则匹配整条命令行。路径里的正则元字符先转义，锚在行首，后面只能是空格或行尾。
#      Chrome 经包装脚本拉起的 host 属于这一种。
#   b. 进程名恰好是 probe 的进程。用相对路径启动的（例如在仓库根目录跑 native/build/probe --pose ws）
#      命令行里没有绝对路径，靠这一条找到。
# 核对用 lsof 列出进程映射的可执行文件。命令行可以由启动者随意填，只看命令行会认错。
# 找不到的一种情况：经一个名字不是 probe 的符号链接启动的进程。
echo "[2/2] 以 $PROBE 运行的进程"
probe_re=$(printf '%s' "$PROBE" | sed 's/[][(){}.*+?^$|\\]/\\&/g')

own_pids() {
  local rc=0 out
  out=$(pgrep -U "$(id -u)" "$@") || rc=$?
  [ "$rc" -le 1 ] || die "pgrep 出错（退出码 ${rc}）。"
  printf '%s\n' "$out"
}
# lsof 在 C locale 下会把非 ASCII 的路径转义，所以固定用 UTF-8；它还把反斜杠写成两个。
probe_lsof=${PROBE//\\/\\\\}
runs_this_probe() {
  LC_ALL=en_US.UTF-8 lsof -a -p "$1" -d txt -Fn 2>/dev/null | grep -Fxq "n$probe_lsof"
}
# kill -0 对僵尸进程也成功，所以再看一眼状态。
still_running() {
  kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -o stat= -p "$1" 2>/dev/null)" in
    Z*) return 1 ;;
  esac
  return 0
}

by_cmdline=$(own_pids -f -- "^$probe_re( |\$)")
by_name=$(own_pids -x -- probe)
pids=
for pid in $by_cmdline $by_name; do
  case " $pids " in
    *" $pid "*) continue ;;
  esac
  if runs_this_probe "$pid"; then
    pids="$pids $pid"
  fi
done

if [ -z "$pids" ]; then
  echo "  没有在跑。"
else
  for pid in $pids; do
    echo "  pid $pid: $(LC_ALL=en_US.UTF-8 ps -o command= -p "$pid" 2>/dev/null || echo '（已退出）')"
  done
  if [ "$KILL" = 0 ]; then
    echo "  没有结束它们。要结束就加 --kill。由 Chrome 拉起的那个，在弹窗里取消「头部追踪」也会退出。"
  elif [ "$DRY_RUN" = 1 ]; then
    echo "  将向以上进程发 SIGTERM。"
  else
    for pid in $pids; do
      kill "$pid" 2>/dev/null || true
    done
    # 最多等 2 秒，确认它们退出。
    left=$pids
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      alive=
      for pid in $left; do
        if still_running "$pid"; then
          alive="$alive $pid"
        fi
      done
      left=$alive
      [ -n "$left" ] || break
      sleep 0.2
    done
    if [ -z "$left" ]; then
      echo "  已结束。"
    else
      die "发了 SIGTERM，2 秒后仍在跑的 pid:${left}。确认后可以 kill -9。"
    fi
  fi
fi

cat <<EOF

「运动与健身」授权（本脚本不动它）
  系统设置 → 隐私与安全性 → 运动与健身，关掉这一项的开关。
  它在列表里显示成什么名字没有实测过：可能是 probe，也可能是拉起它的程序（Google Chrome 或终端）。
  命令行的撤销办法是
    tccutil reset Motion
  它会清掉所有程序在这项权限上的记录，下次各自重新询问。这条命令没有实测过。

另外
  弹窗里的「头部追踪」如果还勾着，扩展会继续尝试连 host 并失败，取消勾选即可。
  编译产物在 $NATIVE_DIR/build/，不再需要时直接删掉这个目录。
EOF
