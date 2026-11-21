#!/bin/bash
# 一条命令把空间音频探针装成 Chrome 的 Native Messaging host。
#   ./install.sh             需要时先编译 build/probe，再把 host 清单写进 Chrome 的用户级目录
#   ./install.sh --dry-run   只打印每一步，不编译、不写文件
#
# 清单的 path 由本脚本所在位置算出，指向同目录的包装脚本；搬动仓库后重跑一次即可。
# 撤销用 ./uninstall.sh。Chrome 里剩下的两步（重载扩展、勾开关）在运行结束时列出。
set -euo pipefail

# 与 background.js 里 connectNative() 的参数逐字一致，也是清单的文件名。
HOST_NAME=com.whitedsepulchre.spatial_probe
# 由 manifest.json 里固定的 key 算出，不随仓库所在目录变化。
EXTENSION_ID=lpchajlokhmnppgnancdkbfehhkfmkeh
SOURCES=(main.swift websocket.swift Info.plist)

usage() {
  echo "用法: ./install.sh [--dry-run]"
}

die() {
  echo "install.sh: $*" >&2
  exit 1
}

# 把一个字符串写成能原样贴进 shell 的形式：只有普通字符时不加引号，否则用单引号包起来。
shq() {
  case "$1" in
    *[!A-Za-z0-9/._-]*) printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
    *) printf '%s' "$1" ;;
  esac
}

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "install.sh: 不认识的参数 $arg" >&2; usage >&2; exit 2 ;;
  esac
done

[ "$(uname -s)" = Darwin ] || die "只支持 macOS：清单目录按 macOS 上 Chrome 的位置写。"
[ -n "${HOME:-}" ] || die "HOME 没有设置，算不出 Chrome 的清单目录。"
[ "$(id -u)" != 0 ] || die "不要用 sudo 运行：清单要写进你自己的用户目录，编译产物也应该属于你。"

# 用 /bin/pwd 而不是 bash 内建的 pwd：内建的保留敲进去的大小写，磁盘不区分大小写时
# 同一个目录会算出几种写法，清单里的 path 就跟着变。
NATIVE_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && /bin/pwd -P)
REPO_DIR=$(dirname -- "$NATIVE_DIR")
PROBE=$NATIVE_DIR/build/probe
WRAPPER=$NATIVE_DIR/whited-sepulchre-probe-host
MANIFEST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
MANIFEST=$MANIFEST_DIR/$HOST_NAME.json

if [ "$DRY_RUN" = 1 ]; then
  echo "演练：下面只打印步骤，不编译、不写文件。"
fi

# ---- 1. 原生程序 ----
echo "[1/3] 原生程序 $PROBE"
for src in "${SOURCES[@]}"; do
  [ -f "$NATIVE_DIR/$src" ] || die "缺源文件 $NATIVE_DIR/$src"
done
stale=
if [ ! -x "$PROBE" ]; then
  stale="还没有编译过"
else
  # bash 3.2 的 -nt 只比到秒。写成「probe 不比源文件新就算旧」，同一秒内改过的也会重编。
  for src in "${SOURCES[@]}"; do
    if ! [ "$PROBE" -nt "$NATIVE_DIR/$src" ]; then
      stale="它不比 $src 新"
      break
    fi
  done
fi
if [ -z "$stale" ]; then
  echo "  已是最新（比 ${SOURCES[*]} 都新），跳过编译。"
else
  # /usr/bin/swiftc 在没装命令行工具的机器上也存在（只是个占位），所以再问一次 xcode-select。
  if ! command -v swiftc >/dev/null 2>&1 || ! xcode-select -p >/dev/null 2>&1; then
    die "${stale}，需要编译，但找不到 swiftc。先运行 xcode-select --install 装命令行工具，再重跑本脚本。"
  fi
  if [ "$DRY_RUN" = 1 ]; then
    echo "  ${stale}，将运行 $NATIVE_DIR/build.sh"
  else
    echo "  ${stale}，运行 $NATIVE_DIR/build.sh"
    "$NATIVE_DIR/build.sh"
    [ -x "$PROBE" ] || die "build.sh 跑完了，但 $PROBE 不存在。"
  fi
fi

# ---- 2. 清单内容 ----
echo "[2/3] 清单内容"
[ -f "$WRAPPER" ] || die "缺包装脚本 $WRAPPER"
[ -x "$WRAPPER" ] || die "包装脚本不可执行，先运行: chmod +x $(shq "$WRAPPER")"
[ -f "$REPO_DIR/background.js" ] || die "找不到 $REPO_DIR/background.js，核对不了 host 名字。先在仓库根目录运行 npm run build。"
grep -Fq "'$HOST_NAME'" "$REPO_DIR/background.js" \
  || die "$REPO_DIR/background.js 里没有 '$HOST_NAME'：扩展 connectNative() 用的名字和本脚本的 HOST_NAME 不一致，Chrome 会找不到 host。"

# path 要写成 JSON 字符串：反斜杠和双引号转义，控制字符不接受。
case "$WRAPPER" in
  *[[:cntrl:]]*) die "仓库路径里有控制字符，写不进清单: $WRAPPER" ;;
esac
escaped_path=${WRAPPER//\\/\\\\}
escaped_path=${escaped_path//\"/\\\"}

CONTENT=$(
  printf '{\n'
  printf '  "name": "%s",\n' "$HOST_NAME"
  printf '  "description": "AirPods 头部姿态 host（whited sepulchre 空间音频探针）",\n'
  printf '  "path": "%s",\n' "$escaped_path"
  printf '  "type": "stdio",\n'
  printf '  "allowed_origins": ["chrome-extension://%s/"]\n' "$EXTENSION_ID"
  printf '}'
)
echo "  name            $HOST_NAME"
echo "  path            $WRAPPER"
echo "  allowed_origins chrome-extension://$EXTENSION_ID/"

# 把文件按 JSON 解析回来，逐个字段和预期值比对。
# 不用 plutil -lint：它只认属性列表，对合法的 JSON 也报「Unexpected character {」。
check_field() {
  local got
  got=$(plutil -extract "$2" raw -o - "$1" 2>&1) || die "校验失败：$1 解析不出字段 ${2}（${got}）"
  [ "$got" = "$3" ] || die "校验失败：$1 的 $2 是「${got}」，应为「${3}」"
}
validate() {
  check_field "$1" name "$HOST_NAME"
  check_field "$1" path "$WRAPPER"
  check_field "$1" type stdio
  check_field "$1" allowed_origins.0 "chrome-extension://$EXTENSION_ID/"
}

# ---- 3. 写入 ----
echo "[3/3] 清单文件 $MANIFEST"
if [ -e "$MANIFEST" ] || [ -L "$MANIFEST" ]; then
  [ -f "$MANIFEST" ] || die "$MANIFEST 已经存在，但不是普通文件。先看一下它是什么，挪走后重跑。"
fi
if [ -f "$MANIFEST" ] && printf '%s\n' "$CONTENT" | cmp -s - "$MANIFEST"; then
  validate "$MANIFEST"
  echo "  已是最新：内容与要写的完全相同，没有重写。校验通过。"
elif [ "$DRY_RUN" = 1 ]; then
  if [ -d "$MANIFEST_DIR" ]; then
    echo "  目录已存在，不用创建。"
  else
    echo "  将创建目录 $MANIFEST_DIR"
  fi
  if [ -f "$MANIFEST" ]; then
    echo "  已有一份内容不同的清单，将替换。差异（< 现有，> 将写入）："
    printf '%s\n' "$CONTENT" | diff "$MANIFEST" - | sed 's/^/    /' || true
  else
    echo "  将新建这个文件。"
  fi
  echo "  写完后会把它按 JSON 解析回来，核对 name、path、type、allowed_origins。"
else
  mkdir -p "$MANIFEST_DIR" || die "建不出目录 $MANIFEST_DIR"
  if [ -f "$MANIFEST" ]; then
    echo "  已有一份内容不同的清单，替换它。差异（< 原有，> 新写入）："
    printf '%s\n' "$CONTENT" | diff "$MANIFEST" - | sed 's/^/    /' || true
  fi
  # 先写到同目录的临时文件，校验过了再改名过去，Chrome 不会读到写了一半的清单。
  tmp=$(mktemp "$MANIFEST_DIR/.$HOST_NAME.XXXXXX") || die "写不进 ${MANIFEST_DIR}，看一下这个目录的权限。"
  trap 'rm -f "$tmp"' EXIT
  printf '%s\n' "$CONTENT" > "$tmp"
  validate "$tmp"
  chmod 644 "$tmp"
  mv -f "$tmp" "$MANIFEST"
  echo "  已写入。校验通过：JSON 可解析，name、path、type、allowed_origins 与预期一致。"
fi

echo
if [ "$DRY_RUN" = 1 ]; then
  echo "清单的完整内容（演练，没有写入）："
else
  echo "清单的完整内容："
fi
printf '%s\n' "$CONTENT" | sed 's/^/  /'

# pgrep -f 按正则匹配整条命令行：把路径里的正则元字符转义，并锚在行首。
probe_re=$(printf '%s' "$PROBE" | sed 's/[][(){}.*+?^$|\\]/\\&/g')

cat <<EOF

撤销
  $(shq "$NATIVE_DIR/uninstall.sh")          删掉这份清单
  $(shq "$NATIVE_DIR/uninstall.sh") --kill   同时结束还在跑的 host

Chrome 里还要做两步（脚本做不了，原因见 README）
  1. 打开 chrome://extensions，对 whited sepulchre 点「重新加载」。
     只在 Chrome 里加载的那一份比仓库旧时需要。清单不用重载就生效：Chrome 每次连接都重新读它。
  2. 打开扩展的弹窗，勾上「头部追踪（需要本机程序）」。
     第一次真正读取 AirPods 姿态时，系统会弹「运动与健身」授权。
     开关早就勾着的话，取消再勾一次，扩展会立刻重连，不用等它下一次自动重试。

验证
  程序本身能跑（合成姿态，不触发授权，Ctrl-C 结束）：
    $(shq "$PROBE") --no-audio --pose stdout --sim-motion
  勾上开关后，Chrome 是否已经拉起 host（有输出就是拉起了）：
    pgrep -fl -- $(shq "^$probe_re ")
EOF
