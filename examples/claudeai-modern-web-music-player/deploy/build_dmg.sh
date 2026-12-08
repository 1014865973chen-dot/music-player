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

# ---------------------------------------------------------------- 1. Python
# pywebview 需要官方 framework 构建或 Homebrew 的 Python（系统 /usr/bin/python3 无 pywebview wheel 支持）
PY="${PYTHON:-}"
pick_py() {
  for c in /Library/Frameworks/Python.framework/Versions/3.*/bin/python3.* \
           /opt/homebrew/bin/python3.* /usr/local/bin/python3.* "$(command -v python3 || true)"; do
    [ -x "$c" ] || continue
    if "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3,10) else 1)' 2>/dev/null; then
      PY="$c"; return 0
    fi
  done
  return 1
}
[ -n "$PY" ] || pick_py
[ -n "$PY" ] || { echo "未找到 Python >= 3.10，请先安装：brew install python@3.12（或从 python.org 下载）"; exit 1; }
echo "==> 解释器 $PY"

# ---------------------------------------------------------------- 2. 依赖
echo "==> 安装依赖到 site-packages（首次较慢，请耐心等待）"
"$PY" -m pip install --quiet --disable-pip-version-check --target "$RES/site-packages" \
  "musicdl==2.14.2" flask "pywebview==6.2.1"

# ---- 2.5 瘦身：只保留本项目 4 个音源用到的代码/依赖（405M -> ~137M）----
echo "==> 裁剪无用音源与重型依赖"
SP="$RES/site-packages"
# musicdl 只注册咪咕/网易云/酷我/QQ 四个客户端
cat > "$SP/musicdl/modules/sources/__init__.py" <<'PRUNED'
'''initialize — pruned for 不如吃茶去: only 4 sources'''
from .qq import QQMusicClient
from .kuwo import KuwoMusicClient
from .migu import MiguMusicClient
from .netease import NeteaseMusicClient
from ..utils import BaseModuleBuilder
from .base import BaseMusicClient, BaseMusicClientKwargs

class MusicClientBuilder(BaseModuleBuilder):
    REGISTERED_MODULES = {
        'QQMusicClient'      : QQMusicClient,
        'NeteaseMusicClient' : NeteaseMusicClient,
        'MiguMusicClient'    : MiguMusicClient,
        'KuwoMusicClient'    : KuwoMusicClient,
    }

BuildMusicClient = MusicClientBuilder().build
PRUNED
# 未被裁剪后 __init__ 引用的客户端模块与榜单/歌单聚合模块
find "$SP/musicdl/modules/sources" -name '*.py' ! -name '__init__.py' \
  ! -name 'qq.py' ! -name 'kuwo.py' ! -name 'migu.py' ! -name 'netease.py' ! -name 'base.py' -delete
rm -rf "$SP/musicdl/modules/audiobooks" "$SP/musicdl/modules/common" "$SP/musicdl/modules/thirdpartysites"
# 重依赖：nodejs_wheel(202M)/av(65M)/ytmusicapi 只在被删客户端里用到
rm -rf "$SP/nodejs_wheel" "$SP/av" "$SP/ytmusicapi" "$SP/av-"*.dist-info "$SP/nodejs_wheel-"*.dist-info "$SP/ytmusicapi-"*.dist-info
rm -f "$SP/bin/node" "$SP/bin/npm" "$SP/bin/npx" "$SP/bin/corepack" "$SP/bin/pyav" "$SP/bin/ytmusicapi"
# 清理源码 pyc 缓存，避免引用已删模块
find "$SP" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true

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
PY="__PY_PATH__"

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
    PYTHONPATH="$RES/site-packages" \
    PORT="$PORT" \
    nohup "$PY" "$RES/app/app.py" >>"$LOG" 2>&1 &
    echo $! > "$PIDFILE"
    echo "$PORT" > "$PORTFILE"
    echo "$VER" > "$VERFILE"
    STARTED=1
fi

# ---- 窗口（关窗只隐藏，由 gui.py 拦截；wait 到进程真正退出）----
PYTHONPATH="$RES/site-packages" "$PY" "$RES/app/gui.py" "$PORT" &
GUI_PID=$!
echo "$GUI_PID" > "$WINFILE"
wait "$GUI_PID"
rm -f "$WINFILE"

if [ "$STARTED" = "1" ]; then
    kill "$(cat "$PIDFILE")" 2>/dev/null
    rm -f "$PIDFILE"
fi
LAUNCHER
sed -i '' "s|__PY_PATH__|$PY|" "$APP/Contents/MacOS/launcher"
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

# ---------------------------------------------------------------- 8. dmg
echo "==> 打包 dmg"
rm -f "$OUT"
hdiutil create -volname "${APP_NAME} ${VER}" -srcfolder "$STAGE" -ov -format UDZO "$OUT" >/dev/null
echo ""
echo "完成：$OUT"
