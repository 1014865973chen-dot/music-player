# 不如吃茶去

一个 macOS 原生音乐播放器（个人项目）。搜索、试听、收藏、歌词、下载一条龙，
打包成 dmg 双击即装。底层多平台音源能力由开源项目
[musicdl](https://github.com/CharlesPikachu/musicdl) 提供。

![界面](examples/claudeai-modern-web-music-player/screenshot.png)

## 功能

- 🔍 **多源流式搜索**：结果随搜随出，不必等整页加载；一键停止
- ▶️ **即搜即播**：底部播放条 + QQ 音乐式全屏封面海报（歌词滚动 / 黑胶转盘 / 取色渐变）
- ❤️ **收藏 & 历史**：服务端持久化，重启不丢；收藏的歌链接过期会自动重新解析
- 🎲 **今日推荐**：每次打开自动换一批，抖音热歌 + 你的口味（收藏艺人 / 搜索历史）混合生成
- 🔁 **播放模式**：列表循环 / 单曲循环 / 无序，设置记忆
- ⬇️ **下载管理**：无损优先，落盘 `~/Music/不如吃茶去/`
- 📴 **听歌缓存**：播放时自动把整首歌落盘（上限 2GB，超限自动淘汰最旧），重听不走网络；用量与清空在「下载管理」面板底部
- 🖥 **原生窗口**：pywebview 壳；关窗不退出、音乐继续放；macOS 菜单栏与系统「正在播放」可控

## 小白安装：给 AI 一句话

把下面这句话发给任何能执行命令的 AI（Claude Code、Cursor 等）：

> 克隆 https://github.com/1014865973chen-dot/music-player.git ，进入仓库后执行
> `bash examples/claudeai-modern-web-music-player/deploy/build_dmg.sh`，
> 等桌面上的 dmg 生成后挂载安装到应用程序并打开；如遇到权限或 Python 缺失问题就自行解决。

## 手动打包安装

```bash
git clone https://github.com/1014865973chen-dot/music-player.git
cd music-player
bash examples/claudeai-modern-web-music-player/deploy/build_dmg.sh
```

产物在 `~/Desktop/不如吃茶去-<版本>.dmg`：双击 → 把 app 拖进「应用程序」→ 打开。
若提示"无法验证开发者"：右键 app → 打开，或
`xattr -dr com.apple.quarantine /Applications/不如吃茶去.app`。

要求：macOS 11+，Apple Silicon 与 Intel 通用；app 内置 Python 运行时，**收到 dmg 的人不需要装任何东西**。
打包机需要网络（首次会下载内置 Python 与依赖，之后走缓存）。

## 目录

```
examples/claudeai-modern-web-music-player/
├── app.py            # Flask 服务端（SSE 流式搜索、收藏/历史/设置、抖音热歌接口）
├── gui.py            # pywebview 原生窗口（菜单栏、关窗拦截、MediaSession）
├── static/           # 前端（index.html / app.js / style.css / logo.jpg）
├── deploy/
│   └── build_dmg.sh  # 一键打包 dmg
└── INSTALL.md        # 安装说明（给 AI 的一句话也在这里）
```

## 本地数据

- 配置与数据：`~/.buchi_chaqu/`（history / favorites / settings）
- 下载歌曲：`~/Music/不如吃茶去/`
- 可选：TikHub token 写入 `~/.buchi_chaqu/settings.json` 的 `"tikhub_token"`，
  今日推荐会优先用实时抖音热歌数据，失败自动回落到 douyin-hot-hub

## 声明

仅供个人本地学习使用，请勿用于任何商业用途或分发。
感谢 [musicdl](https://github.com/CharlesPikachu/musicdl)（CharlesPikachu）提供的多平台音乐搜索能力，
仓库内保留其源码与许可相关文件。
