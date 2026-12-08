# 不如吃茶去 — Mac 音乐播放器 · 小白安装指南

一个基于 [musicdl](https://github.com/CharlesPikachu/musicdl) 的 macOS 原生音乐播放器：
多平台搜索、边搜边播、歌词、封面海报、收藏、搜索历史、今日推荐（含抖音热歌）、下载管理，
打包成 dmg 双击即装。仅供个人本地使用。

## 一句话让 AI 帮你装好（推荐）

把下面这句话发给任何能执行命令的 AI（Claude Code、Cursor 等）：

> 克隆 https://github.com/1014865973chen-dot/music-player.git ，进入仓库后执行
> `bash examples/claudeai-modern-web-music-player/deploy/build_dmg.sh`，
> 等桌面上的 dmg 生成后挂载安装到应用程序并打开；如遇到权限或 Python 缺失问题就自行解决。

AI 需要做的全部事情脚本都自动化了：选 Python → 装依赖 → 生成图标 → 组 .app → 出 dmg。

## 手动安装（不依赖 AI）

```bash
git clone https://github.com/1014865973chen-dot/music-player.git
cd music-player
bash examples/claudeai-modern-web-music-player/deploy/build_dmg.sh
```

产物在 `~/Desktop/不如吃茶去-<版本>.dmg`：

1. 双击 dmg，把 **不如吃茶去.app** 拖进「应用程序」
2. 首次打开如果提示"无法验证开发者"：右键 app → 打开（或终端执行
   `xattr -dr com.apple.quarantine /Applications/不如吃茶去.app`）
3. 完成。数据存在 `~/.buchi_chaqu/`，下载的歌在 `~/Music/不如吃茶去/`

### 前置要求

- **拿到 dmg 的人**：macOS 11+ 即可，无需安装 Python——app 已内置双架构（Apple Silicon / Intel）Python 运行时
- **打包的人**：macOS + 网络（首次构建会联网下载内置 Python 与依赖，之后走缓存）

## 使用要点

- **关窗不退出**：点红叉只是隐藏窗口，音乐继续播放；从菜单栏「音乐 → 显示主界面」找回窗口
- **菜单栏「音乐」**：播放/暂停、上一曲、下一曲、退出程序（这个才会杀掉后台服务）
- **顶部系统"正在播放"**：点歌后菜单栏的媒体控件会显示歌名并可控制播放
- **今日推荐**：每次打开自动换一批；数据源默认用开源 douyin-hot-hub 的抖音音乐榜；
  如有 TikHub token，写入 `~/.buchi_chaqu/settings.json` 的 `"tikhub_token"` 字段即可优先使用实时数据
- **可选环境变量**：`TIKHUB_TOKEN`（同上，环境变量优先级更高）

## 目录结构

```
examples/claudeai-modern-web-music-player/
├── app.py            # Flask 服务端（SSE 流式搜索、收藏/历史/设置持久化、抖音热歌接口）
├── gui.py            # pywebview 原生窗口（菜单栏、关窗拦截）
├── static/           # 前端（index.html / app.js / style.css / logo.jpg）
└── deploy/
    └── build_dmg.sh  # 一键打包 dmg
```
