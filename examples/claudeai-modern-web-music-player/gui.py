'''不如吃茶去 — 原生窗口入口（pywebview / WKWebView）

关窗不退出：点红叉只是隐藏窗口，音乐继续播放。重新打开方式（任选其一）：
- 再次双击 app / 点 Dock 图标 → watchdog + reopen 处理器会把窗口重新显示
- 菜单栏「音乐 → 显示主界面」
菜单栏（macOS 顶部）：显示主界面 / 播放暂停 / 上一曲 / 下一曲 / 退出程序。
'''
import os
import signal
import sys
import threading
import time

import requests
import webview
from webview.menu import Menu, MenuAction, MenuSeparator

STATE_DIR = os.path.join(os.path.expanduser('~/Library/Application Support'), '不如吃茶去')
REOPEN_FILE = os.path.join(STATE_DIR, 'show.requested')  # launcher 重开时 touch 此文件


def main():
    port = sys.argv[1] if len(sys.argv) > 1 else '8080'
    url = f'http://127.0.0.1:{port}'
    for _ in range(60):  # 等服务就绪
        try:
            requests.get(url, timeout=1)
            break
        except Exception:
            time.sleep(0.5)

    window = None
    state = {'hidden': False}
    holder = {'delegate': None}  # 强引用：setDelegate_ 不 retain 我们动态创建的 delegate

    def show_main():
        if window:
            window.show()
            state['hidden'] = False

    def _reopen_mtime():
        try:
            return os.path.getmtime(REOPEN_FILE)
        except OSError:
            return 0.0

    def _watchdog():
        # 窗口被 X 隐藏后：launcher 重开（touch show.requested）或 app 重新激活
        # （点 Dock 图标）都能把窗口找回来。orderOut 的窗口 osascript frontmost 是叫不醒的。
        try:
            from AppKit import NSApplication
        except Exception:
            NSApplication = None
        last_mtime = _reopen_mtime()
        prev_active = True
        while True:
            time.sleep(0.5)
            try:
                _install_app_delegate()  # 幂等：防止 pywebview 在我们之后又把 delegate 换回去
                m = _reopen_mtime()
                active = bool(NSApplication.sharedApplication().isActive()) if NSApplication else False
                if state['hidden'] and window and (m > last_mtime or (active and not prev_active)):
                    state['hidden'] = False
                    window.show()
                last_mtime = max(last_mtime, m)
                prev_active = active
            except Exception:
                pass

    def _install_app_delegate(force=False):
        # 替换 pywebview 的 AppDelegate：
        # 1. Cmd+Q / Dock「退出」不再被 closing 拦截（pywebview 原生 terminate 会走
        #    closing 事件，我们的 X 拦截逻辑会把它一起取消掉，导致退不出去）
        # 2. 补上 reopen 回调：点 Dock 图标重新显示被隐藏的窗口
        # pywebview 创建窗口时会 setDelegate_ 回自己的 AppDelegate，
        # 所以要提前塞进它的 _shared_app_delegate，并在窗口 shown 后再强制覆盖一次。
        try:
            import Foundation
            from AppKit import NSApplication

            if holder['delegate'] is None:
                class RadioAppDelegate(Foundation.NSObject):
                    def applicationShouldTerminate_(self, sender):
                        return Foundation.YES

                    def applicationSupportsSecureRestorableState_(self, app):
                        return Foundation.YES

                    def applicationShouldHandleReopen_hasVisibleWindows_(self, app, visible):
                        if state['hidden'] and window:
                            state['hidden'] = False
                            window.show()
                        return Foundation.YES

                holder['delegate'] = RadioAppDelegate.alloc().init()
                try:  # 让 pywebview 后续 create 时直接复用我们的 delegate
                    from webview.platforms import cocoa
                    cocoa.BrowserView._shared_app_delegate = holder['delegate']
                except Exception:
                    pass
            app = NSApplication.sharedApplication()
            if force or app.delegate() is not holder['delegate']:
                app.setDelegate_(holder['delegate'])
        except Exception:
            pass

    def js(expr):
        def handler():
            try:
                if window:
                    window.evaluate_js(expr)
            except Exception:
                pass
        return handler

    def quit_app():
        # 退出程序 = 杀掉窗口进程 + 后台服务
        try:
            pidfile = os.path.join(STATE_DIR, 'server.pid')
            with open(pidfile) as fp:
                os.kill(int(fp.read().strip()), signal.SIGTERM)
            os.remove(pidfile)
        except Exception:
            pass
        os._exit(0)

    def on_closing(event=None):
        # 拦截关窗：只隐藏，让音乐继续放。
        # pywebview 语义：closing 处理器返回 False 才取消关闭（见 event.py）
        if window:
            window.hide()
            state['hidden'] = True
        return False

    window = webview.create_window(
        '不如吃茶去', url,
        width=1200, height=800, min_size=(860, 560),
        background_color='#0f1014',
        menu=[Menu('音乐', items=[
            MenuAction('显示主界面', show_main),
            MenuSeparator(),
            MenuAction('播放 / 暂停', js('menuToggle()')),
            MenuAction('上一曲', js('menuStep(-1)')),
            MenuAction('下一曲', js('menuStep(1)')),
            MenuSeparator(),
            MenuAction('退出程序', quit_app),
        ])],
    )
    window.events.closing += on_closing

    def _on_started():
        # GUI 循环已起，此时才碰得到 AppKit
        _install_app_delegate()
        threading.Thread(target=_watchdog, daemon=True).start()

    webview.start(_on_started)


if __name__ == '__main__':
    main()
