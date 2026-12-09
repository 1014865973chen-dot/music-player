#!/usr/bin/env bash
# 不如吃茶去 — 一键打包 dmg（在任意 macOS 上运行，无需本项目历史构建产物）
# 用法：bash examples/claudeai-modern-web-music-player/deploy/build_dmg.sh
# 产物：~/Desktop/不如吃茶去-<版本号>.dmg
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"          # examples/claudeai-modern-web-music-player
APP_NAME="不如吃茶去"
VER="$(sed -n "s/^APP_VERSION = '\([^']*\)'.*/\1/p" "$HERE/app.py" | head -1)"
[ -n "$VER" ] || { echo "无法从 app.py 读取 APP_VERSION"; exit 1; }
OUT="$HOME/Desktop/${APP_NAME}-${VER}.dmg"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
STAGE="$WORK/dmg-stage"
APP="$STAGE/${APP_NAME}.app"
RES="$APP/Contents/MacOS/../Resources"
RES="$APP/Contents/Resources"
mkdir -p "$APP/Contents/MacOS" "$RES/app" "$RES/site-packages"

echo "==> 版本 $VER"

# ---------------------------------------------------------------- 1. 内置 Python 运行时（python-build-standalone）
# app 自带 CPython + 双架构 site-packages，收的人无需安装任何 Python，arm64/Intel 通用。
PBS_TAG="20261201"
PBS_PY="3.12.16"
CACHE="$HOME/Library/Caches/buchi-chaqu-build"
mkdir -p "$CACHE"
echo "==> 下载内置 Python ${PBS_PY}（arm64 + x86_64，已缓存则跳过）"
for pbs_arch in aarch64 x86_64; do
  TGZ="$CACHE/cpython-${PBS_PY}+${PBS_TAG}-${pbs_arch}-apple-darwin-install_only.tar.gz"
  if [ ! -f "$TGZ" ]; then
    curl -fL --retry 3 --max-time 600 -o "$TGZ.part" \
      "https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_TAG}/cpython-${PBS_PY}+${PBS_TAG}-${pbs_arch}-apple-darwin-install_only.tar.gz"
    mv "$TGZ.part" "$TGZ"
  fi
done
# 解包到 app：Contents/Resources/python/{arm64,x86_64}/python/bin/python3
mkdir -p "$RES/python/arm64" "$RES/python/x86_64"
tar -xzf "$CACHE/cpython-${PBS_PY}+${PBS_TAG}-aarch64-apple-darwin-install_only.tar.gz" -C "$RES/python/arm64"
tar -xzf "$CACHE/cpython-${PBS_PY}+${PBS_TAG}-x86_64-apple-darwin-install_only.tar.gz" -C "$RES/python/x86_64"
# 构建驱动解释器（本脚本内的 pip 都用它，保证 wheel ABI 是 cp312）
DRV="$RES/python/x86_64/python/bin/python3"   # 任何 Mac 可跑（arm64 上走 Rosetta；纯下载 wheel 不执行安装钩子）
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
  # Apple Silicon 无 Rosetta 时退回 arm 驱动
  "$DRV" --version >/dev/null 2>&1 || DRV="$RES/python/arm64/python/bin/python3"
fi
"$DRV" -m ensurepip --upgrade >/dev/null 2>&1 || true
echo "==> 驱动解释器 $DRV ($("$DRV" --version 2>&1))"

# ---------------------------------------------------------------- 2. 依赖（双架构 site-packages，只装用到的包）
prune_musicdl() {   # $1 = site-packages 目录
  SP="$1"
  cat > "$SP/musicdl/modules/sources/__init__.py" <<'PRUNED'
'''initialize — pruned for 不如吃茶去: only 5 sources'''
from .qq import QQMusicClient
from .kuwo import KuwoMusicClient
from .migu import MiguMusicClient
from .netease import NeteaseMusicClient
from .soda import SodaMusicClient
from ..utils import BaseModuleBuilder
from .base import BaseMusicClient, BaseMusicClientKwargs

class MusicClientBuilder(BaseModuleBuilder):
    REGISTERED_MODULES = {
        'QQMusicClient'      : QQMusicClient,
        'NeteaseMusicClient' : NeteaseMusicClient,
        'MiguMusicClient'    : MiguMusicClient,
        'KuwoMusicClient'    : KuwoMusicClient,
        'SodaMusicClient'    : SodaMusicClient,
    }

BuildMusicClient = MusicClientBuilder().build
PRUNED
  find "$SP/musicdl/modules/sources" -name '*.py' ! -name '__init__.py' \
    ! -name 'qq.py' ! -name 'kuwo.py' ! -name 'migu.py' ! -name 'netease.py' ! -name 'soda.py' ! -name 'base.py' -delete
  rm -rf "$SP/musicdl/modules/audiobooks" "$SP/musicdl/modules/common" "$SP/musicdl/modules/thirdpartysites"
  find "$SP" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
}

install_arch() {    # $1 = arm64|x86_64
  SP="$RES/site-packages/$1"
  mkdir -p "$SP"
  case "$1" in
    arm64)  PLAT="--platform macosx_11_0_arm64" ;;
    x86_64) PLAT="--platform macosx_10_13_x86_64" ;;
  esac
  BINO="--python-version 312 --implementation cp --only-binary=:all: --platform macosx_10_13_universal2 --platform macosx_12_0_universal2"
  echo "==> 安装 $1 依赖"
  # musicdl：--no-deps（避开 av/nodejs-wheel/ytmusicapi 等重依赖），下方显式列运行时所需
  "$DRV" -m pip install --quiet --disable-pip-version-check --target "$SP" --no-deps "musicdl==2.14.2"
  # pywebview 及其 macOS 后端
  "$DRV" -m pip install --quiet --disable-pip-version-check --target "$SP" $BINO $PLAT --no-deps pywebview==6.2.1 bottle typing-extensions
  "$DRV" -m pip install --quiet --disable-pip-version-check --target "$SP" $BINO $PLAT pyobjc-core pyobjc-framework-Cocoa pyobjc-framework-Quartz pyobjc-framework-WebKit
  "$DRV" -m pip install --quiet --disable-pip-version-check --target "$SP" --no-deps proxy_tools   # 纯 py，无 wheel
  # musicdl 四源运行所需 + flask
  "$DRV" -m pip install --quiet --disable-pip-version-check --target "$SP" $BINO $PLAT \
    click json-repair prettytable pycryptodomex pycryptodome orjson requests cryptography \
    fake-useragent pathvalidate rich emoji bleach beautifulsoup4 aigpy mutagen m3u8 tinytag \
    curl-cffi platformdirs lxml prompt-toolkit brotli filetype puremagic websocket-client \
    tabulate flask werkzeug itsdangerous blinker certifi charset-normalizer idna urllib3 \
    soupsieve webencodings colorama markdown-it-py mdurl wcwidth pycparser cffi
  "$DRV" -m pip install --quiet --disable-pip-version-check --target "$SP" $BINO $PLAT --no-deps pywidevine
  "$DRV" -m pip install --quiet --disable-pip-version-check --target "$SP" --no-deps "construct==2.8.8" pymp4 protobuf
  prune_musicdl "$SP"
}
install_arch arm64
install_arch x86_64
rm -rf "$RES/site-packages/__pycache__"   # 步骤 18 建的空目录

# ---- 2.6 瘦身内置运行时：静态库/头文件/交互工具/测试模块运行时都不需要 ----
echo "==> 清理内置 Python 冗余文件"
for RT in "$RES/python/arm64/python" "$RES/python/x86_64/python"; do
  rm -f  "$RT/lib/libpython3.12.a"
  rm -rf "$RT/include" "$RT/share"
  rm -rf "$RT/lib/python3.12/test" "$RT/lib/python3.12/idlelib" \
         "$RT/lib/python3.12/turtledemo" "$RT/lib/python3.12/lib2to3" \
         "$RT/lib/python3.12/ensurepip" "$RT/lib/python3.12/tkinter" \
         "$RT/lib/python3.12/curses"
  rm -rf "$RT/lib/python3.12/site-packages/pip" "$RT/lib/python3.12/site-packages/setuptools" \
         "$RT/lib/python3.12/site-packages/wheel" "$RT/lib/python3.12/site-packages"/pip-*.dist-info \
         "$RT/lib/python3.12/site-packages"/setuptools-*.dist-info "$RT/lib/python3.12/site-packages"/wheel-*.dist-info
  find "$RT" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
done
for SP in "$RES/site-packages/arm64" "$RES/site-packages/x86_64"; do
  rm -rf "$SP/bin"
done

# ---------------------------------------------------------------- 3. 源码
cp "$HERE/app.py" "$HERE/gui.py" "$RES/app/"
cp -R "$HERE/static" "$RES/app/static"

# ---------------------------------------------------------------- 4. 图标（logo.jpg -> AppIcon.icns，纯系统工具 sips/iconutil）
LOGO="$HERE/static/logo.jpg"
if [ -f "$LOGO" ]; then
  echo "==> 生成应用图标"
  IC="$WORK/AppIcon.iconset"; mkdir -p "$IC"
  SQ="$WORK/square.png"
  W=$(sips -g pixelWidth "$LOGO" | awk '/pixelWidth/{print $2}')
  H=$(sips -g pixelHeight "$LOGO" | awk '/pixelHeight/{print $2}')
  MIN=$(( W < H ? W : H ))
  sips -s format png -c "$MIN" "$MIN" "$LOGO" --out "$SQ" >/dev/null
  gen() { sips -s format png -z "$1" "$1" "$SQ" --out "$IC/$2" >/dev/null; }
  gen 16 icon_16x16.png;  gen 32 icon_16x16@2x.png
  gen 32 icon_32x32.png;  gen 64 icon_32x32@2x.png
  gen 128 icon_128x128.png; gen 256 icon_128x128@2x.png
  gen 256 icon_256x256.png; gen 512 icon_256x256@2x.png
  gen 512 icon_512x512.png; gen 1024 icon_512x512@2x.png
  iconutil -c icns "$IC" -o "$RES/AppIcon.icns"
fi

# ---------------------------------------------------------------- 5. Info.plist
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key><string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key><string>com.wangchen.buchi-chaqu</string>
  <key>CFBundleExecutable</key><string>launcher</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VER}</string>
  <key>CFBundleVersion</key><string>${VER}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

# ---------------------------------------------------------------- 6. launcher
cat > "$APP/Contents/MacOS/launcher" <<'LAUNCHER'
#!/bin/bash
# 不如吃茶去 launcher — 原生窗口（pywebview），单实例，关窗不退出，菜单栏可真正退出
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RES="$APP_DIR/Resources"
STATE="$HOME/Library/Application Support/不如吃茶去"
# 内置 Python：按芯片选架构（sysctl 判断，避免 Rosetta 下 uname -m 误报）
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then ARCH=arm64; else ARCH=x86_64; fi
PY="$RES/python/$ARCH/python/bin/python3"
SPATH="$RES/site-packages/$ARCH"
[ -x "$PY" ] || { ARCH=x86_64; PY="$RES/python/$ARCH/python/bin/python3"; SPATH="$RES/site-packages/$ARCH"; }

mkdir -p "$STATE"
PIDFILE="$STATE/server.pid"
PORTFILE="$STATE/port"
WINFILE="$STATE/window.pid"
VERFILE="$STATE/version"
LOG="$STATE/server.log"

VER="$(defaults read "${APP_DIR}/Info" CFBundleShortVersionString 2>/dev/null \
      || /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${APP_DIR}/Info.plist" 2>/dev/null \
      || echo unknown)"

alive() { [ -f "$1" ] && kill -0 "$(cat "$1" 2>/dev/null)" 2>/dev/null; }

# ---- 已有窗口实例：通知 gui.py 重新显示窗口（隐藏后 frontmost 叫不醒，靠 show.requested）----
if alive "$WINFILE"; then
    WPID="$(cat "$WINFILE")"
    mkdir -p "$STATE"
    touch "$STATE/show.requested"
    osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $WPID) to true" 2>/dev/null
    exit 0
fi

# ---- 后台服务（版本不一致时先杀掉旧服务再拉起）----
STARTED=0
if alive "$PIDFILE" && [ "$(cat "$VERFILE" 2>/dev/null)" = "$VER" ]; then
    PORT="$(cat "$PORTFILE")"
else
    if alive "$PIDFILE"; then
        kill "$(cat "$PIDFILE")" 2>/dev/null
        sleep 1
    fi
    rm -f "$PIDFILE"
    PORT=""
    for p in 8080 8081 8082 8083 8084 8085; do
        if ! lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then PORT="$p"; break; fi
    done
    [ -z "$PORT" ] && PORT=8080
    cd "$STATE"  # 可写目录：musicdl 需要创建 musicdl_outputs
    MUSICDL_DOWNLOAD_DIR="$HOME/Music/不如吃茶去" \
    PYTHONPATH="$SPATH" \
    PORT="$PORT" \
    nohup "$PY" "$RES/app/app.py" >>"$LOG" 2>&1 &
    echo $! > "$PIDFILE"
    echo "$PORT" > "$PORTFILE"
    echo "$VER" > "$VERFILE"
    STARTED=1
fi

# ---- 窗口（关窗只隐藏，由 gui.py 拦截；wait 到进程真正退出）----
PYTHONPATH="$SPATH" "$PY" "$RES/app/gui.py" "$PORT" &
GUI_PID=$!
echo "$GUI_PID" > "$WINFILE"
wait "$GUI_PID"
rm -f "$WINFILE"

if [ "$STARTED" = "1" ]; then
    kill "$(cat "$PIDFILE")" 2>/dev/null
    rm -f "$PIDFILE"
fi
LAUNCHER
chmod +x "$APP/Contents/MacOS/launcher"

# ---------------------------------------------------------------- 7. 辅助：停止服务
cat > "$STAGE/停止${APP_NAME}服务.command" <<'STOP'
#!/bin/bash
STATE="$HOME/Library/Application Support/不如吃茶去"
if [ -f "$STATE/server.pid" ] && kill -0 "$(cat "$STATE/server.pid")" 2>/dev/null; then
    kill "$(cat "$STATE/server.pid")" && rm -f "$STATE/server.pid" && echo "服务已停止"
else
    echo "服务未在运行"
fi
STOP
chmod +x "$STAGE/停止${APP_NAME}服务.command"

# ---------------------------------------------------------------- 8. 签名 & dmg
echo "==> ad-hoc 签名（arm64 强制要求有效签名，内置 Python 二进制重签一遍保险）"
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || echo "   （codesign 失败，继续打包——本机可运行，他人首次右键打开即可）"
echo "==> 打包 dmg"
rm -f "$OUT"
hdiutil create -volname "${APP_NAME} ${VER}" -srcfolder "$STAGE" -ov -format UDZO "$OUT" >/dev/null
echo ""
echo "完成：$OUT"
