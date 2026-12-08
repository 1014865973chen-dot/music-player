'''不如吃茶去 — 原生窗口入口（pywebview / WKWebView）

关窗不退出：点红叉只是隐藏窗口，音乐继续播放，菜单栏「显示主界面」找回。
菜单栏（macOS 顶部）：显示主界面 / 播放暂停 / 上一曲 / 下一曲 / 退出程序。
'''
import os
import signal
import sys
import time

import requests
import webview
from webview.menu import Menu, MenuAction, MenuSeparator

STATE_DIR = os.path.join(os.path.expanduser('~/Library/Application Support'), '不如吃茶去')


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

    def show_main():
        if window:
            window.show()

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
    webview.start()


if __name__ == '__main__':
    main()
