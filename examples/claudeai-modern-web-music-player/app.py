'''
Function:
    A modern web-based music search / download / player powered by musicdl.

    The hard, slow part of musicdl is search: for every track it resolves the real
    audio URL (network round-trips), which is why a naive blocking call feels frozen.
    This server never blocks on that. It drives musicdl's per-result `_search` itself,
    watches the shared result list grow, and streams every track to the browser the
    instant it is resolved (Server-Sent Events). A per-source watchdog abandons any
    source that hangs, so one stuck platform can never freeze the whole UI.

Author:
    Built on top of CharlesPikachu/musicdl.
'''
import os
import re
import time
import uuid
import json
import queue
import hashlib
import threading
import requests
from flask import Flask, request, Response, jsonify, send_from_directory, stream_with_context

from musicdl import musicdl


# ---------------------------------------------------------------------------
# configuration
# ---------------------------------------------------------------------------
APP_VERSION = '3.13.0'   # 每次改动 +1（功能 +0.1，修复 +0.0.1）

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, 'static')
DOWNLOAD_DIR = os.path.join(HERE, 'downloads')
os.makedirs(DOWNLOAD_DIR, exist_ok=True)

# User data lives in the home directory so it survives app restarts and works
# even when the app itself is packaged read-only (e.g. inside a .app bundle).
DATA_DIR = os.path.join(os.path.expanduser('~'), '.buchi_chaqu')
HISTORY_FILE = os.path.join(DATA_DIR, 'history.json')
FAVORITES_FILE = os.path.join(DATA_DIR, 'favorites.json')
SETTINGS_FILE = os.path.join(DATA_DIR, 'settings.json')
os.makedirs(DATA_DIR, exist_ok=True)

# migrate data from the previous app name's directory, if present
_LEGACY_DIR = os.path.join(os.path.expanduser('~'), '.wangchen_radio')
if os.path.isdir(_LEGACY_DIR):
    import shutil
    for _fn in ('history.json', 'favorites.json'):
        _src, _dst = os.path.join(_LEGACY_DIR, _fn), os.path.join(DATA_DIR, _fn)
        if os.path.exists(_src) and not os.path.exists(_dst):
            try:
                shutil.copy2(_src, _dst)
            except Exception:
                pass

# All sources we expose. Only Migu is enabled by default (per requirement);
# the others are one toggle away in the UI.
SUPPORTED_SOURCES = {
    'MiguMusicClient':    {'label': '咪咕音乐', 'short': 'Migu',    'default': True},
    'NeteaseMusicClient': {'label': '网易云音乐', 'short': 'Netease', 'default': True},
    'KuwoMusicClient':    {'label': '酷我音乐', 'short': 'Kuwo',    'default': True},
    'QQMusicClient':      {'label': 'QQ音乐',   'short': 'QQ',      'default': True},
    'SodaMusicClient':    {'label': '汽水音乐', 'short': 'Soda',    'default': True},
}
SOURCE_ORDER = ['MiguMusicClient', 'NeteaseMusicClient', 'KuwoMusicClient', 'QQMusicClient', 'SodaMusicClient']

SEARCH_SIZE_PER_SOURCE = 8       # how many tracks to try to resolve per source
PER_SOURCE_TIMEOUT = 35          # seconds before a hanging source is abandoned
RESULT_IDLE_TIMEOUT = 8          # once results are flowing, treat a source as done
                                 # after this many silent seconds (don't wait out
                                 # stragglers that keep the spinner spinning)
RESULT_EXT_TO_MIME = {
    'mp3': 'audio/mpeg', 'flac': 'audio/flac', 'wav': 'audio/wav',
    'm4a': 'audio/mp4', 'aac': 'audio/aac', 'ape': 'audio/x-ape', 'ogg': 'audio/ogg',
}


# ---------------------------------------------------------------------------
# musicdl client manager (one MusicClient, lazily built, holds all sources)
# ---------------------------------------------------------------------------
class ClientManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._mc = None

    def _build(self):
        cfg = {s: {'search_size_per_source': SEARCH_SIZE_PER_SOURCE, 'disable_print': True}
               for s in SUPPORTED_SOURCES}
        # 汽水音乐：匿名设备参数已失效（上游 issue #97 同源问题），需在
        # ~/.buchi_chaqu/settings.json 的 soda_auth 里填入自己抓包登录态才能搜到结果。
        # 格式见 musicdl docs/Clients.md#SodaMusicClient（cookies/device_id/iid/x_helios/x_medusa）。
        soda_auth = (SETTINGS.load({}) or {}).get('soda_auth') or ''
        if soda_auth and 'SodaMusicClient' in cfg:
            cfg['SodaMusicClient']['default_search_cookies'] = soda_auth
            cfg['SodaMusicClient']['default_parse_cookies'] = soda_auth
        return musicdl.MusicClient(music_sources=list(SUPPORTED_SOURCES.keys()),
                                   init_music_clients_cfg=cfg)

    def reset(self):
        with self._lock:
            self._mc = None

    def client(self, source):
        with self._lock:
            if self._mc is None:
                self._mc = self._build()
        return self._mc.music_clients[source]


MANAGER = ClientManager()


# ---------------------------------------------------------------------------
# in-memory registry: token -> resolved track (so play/download need no re-search)
# ---------------------------------------------------------------------------
class TrackRegistry:
    def __init__(self):
        self._lock = threading.Lock()
        self._tracks = {}

    def add(self, song_info, source):
        token = uuid.uuid4().hex[:16]
        client = MANAGER.client(source)
        headers = dict(getattr(client, 'default_download_headers', {}) or {})
        headers.update(dict(getattr(song_info, 'default_download_headers', {}) or {}))
        cookies = dict(getattr(client, 'default_download_cookies', {}) or {})
        cookies.update(dict(getattr(song_info, 'default_download_cookies', {}) or {}))
        with self._lock:
            self._tracks[token] = {
                'song_info': song_info,
                'source': source,
                'headers': headers,
                'cookies': cookies,
            }
        return token

    def get(self, token):
        with self._lock:
            return self._tracks.get(token)


REGISTRY = TrackRegistry()


# ---------------------------------------------------------------------------
# JSON file store: search history + favorites (persist across app restarts)
# ---------------------------------------------------------------------------
class JsonStore:
    def __init__(self, path):
        self._path = path
        self._lock = threading.Lock()

    def load(self, default=None):
        with self._lock:
            try:
                with open(self._path, 'r', encoding='utf-8') as fp:
                    return json.load(fp)
            except Exception:
                return [] if default is None else default

    def _save(self, data):
        tmp = self._path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fp:
            json.dump(data, fp, ensure_ascii=False, indent=2)
        os.replace(tmp, self._path)

    def rewrite(self, data):
        with self._lock:
            self._save(data)


HISTORY = JsonStore(HISTORY_FILE)
FAVORITES = JsonStore(FAVORITES_FILE)
SETTINGS = JsonStore(SETTINGS_FILE)
DEFAULT_SETTINGS = {'play_mode': 'list', 'tikhub_token': '', 'soda_auth': ''}   # list | one | shuffle
HISTORY_MAX = 15


class _NullProgress:
    '''A no-op stand-in for rich.Progress so we can call musicdl's `_search`
    without rendering anything to a terminal.'''
    def add_task(self, *a, **k): return 0
    def update(self, *a, **k): pass
    def advance(self, *a, **k): pass
    def __getattr__(self, _): return lambda *a, **k: None


def _track_payload(song_info, token):
    '''Serialize a SongInfo into the minimal JSON the frontend needs.'''
    def s(v):
        return '' if v is None else str(v)
    ext = s(song_info.ext).lower().lstrip('.')
    return {
        'token': token,
        'source': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('short', s(song_info.source)),
        'source_label': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('label', s(song_info.source)),
        'song_name': s(song_info.song_name) or '未知曲目',
        'singers': s(song_info.singers) or '未知艺人',
        'album': s(song_info.album),
        'ext': ext,
        'file_size': s(song_info.file_size),
        'duration': s(song_info.duration),
        'cover_url': s(song_info.cover_url),
        'identifier': s(getattr(song_info, 'identifier', '')),
        'source_id': s(song_info.source) if s(song_info.source) in SUPPORTED_SOURCES else next(
            (k for k, v in SUPPORTED_SOURCES.items() if v['short'] == s(song_info.source)), ''),
        'has_lyric': bool(getattr(song_info, 'lyric', None)),
        'lossless': ext in {'flac', 'wav', 'ape', 'alac'},
    }


# ---------------------------------------------------------------------------
# streaming search: drive musicdl per result, emit each track as it resolves
# ---------------------------------------------------------------------------
def search_stream(keyword, sources):
    '''Generator yielding SSE messages. Every source runs concurrently; each
    resolved track is pushed the moment musicdl appends it to its result list.'''
    out = queue.Queue()
    seen_identifiers = set()
    seen_lock = threading.Lock()
    active = {'n': 0}

    def emit(event, data):
        out.put(f'event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n')

    def run_source(source):
        try:
            client = MANAGER.client(source)
            progress = _NullProgress()
            try:
                search_urls = client._constructsearchurls(keyword=keyword, rule={}, request_overrides={})
            except Exception as err:
                emit('source_error', {'source': source, 'message': str(err)})
                return
            buckets = [[] for _ in search_urls]
            threads = []
            for i, url in enumerate(search_urls):
                t = threading.Thread(
                    target=_safe_search,
                    args=(client, keyword, url, buckets[i], progress),
                    daemon=True,
                )
                t.start()
                threads.append(t)

            deadline = time.time() + PER_SOURCE_TIMEOUT
            cursors = [0] * len(buckets)
            count = 0
            last_activity = time.time()
            while True:
                drained = _drain(buckets, cursors, source, seen_identifiers, seen_lock, emit)
                if drained:
                    count += drained
                    last_activity = time.time()
                alive = any(t.is_alive() for t in threads)
                if not alive or time.time() > deadline:
                    break
                if count and time.time() - last_activity > RESULT_IDLE_TIMEOUT:
                    break  # results have settled; stop waiting for slow stragglers
                time.sleep(0.12)
            # final flush of anything that landed at the very end
            count += _drain(buckets, cursors, source, seen_identifiers, seen_lock, emit)
            timed_out = any(t.is_alive() for t in threads)
            emit('source_done', {'source': source, 'count': count, 'timed_out': timed_out})
        except Exception as err:
            emit('source_error', {'source': source, 'message': str(err)})
        finally:
            with seen_lock:
                active['n'] -= 1
                if active['n'] == 0:
                    out.put(None)  # sentinel: all sources finished

    valid = [s for s in SOURCE_ORDER if s in sources]
    if not valid:
        yield 'event: done\ndata: {"count": 0}\n\n'
        return

    active['n'] = len(valid)
    for source in valid:
        emit('source_start', {'source': source,
                              'label': SUPPORTED_SOURCES[source]['label']})
        threading.Thread(target=run_source, args=(source,), daemon=True).start()

    total = 0
    while True:
        msg = out.get()
        if msg is None:
            break
        if msg.startswith('event: result'):
            total += 1
        yield msg
    yield f'event: done\ndata: {{"count": {total}}}\n\n'


def _safe_search(client, keyword, url, bucket, progress):
    try:
        client._search(keyword=keyword, search_url=url, request_overrides={},
                        song_infos=bucket, progress=progress)
    except Exception:
        pass


def _drain(buckets, cursors, source, seen, lock, emit):
    '''Emit every newly-appeared track across all page buckets; dedup by id.'''
    emitted = 0
    for i, bucket in enumerate(buckets):
        while cursors[i] < len(bucket):
            song_info = bucket[cursors[i]]
            cursors[i] += 1
            try:
                ident = str(getattr(song_info, 'identifier', None))
                with lock:
                    if ident in seen:
                        continue
                    seen.add(ident)
                token = REGISTRY.add(song_info, source)
                emit('result', _track_payload(song_info, token))
                emitted += 1
            except Exception:
                continue
    return emitted


# ---------------------------------------------------------------------------
# downloads: chunked, with live progress, using the musicdl-resolved URL
# ---------------------------------------------------------------------------
DOWNLOADS = {}
DL_LOCK = threading.Lock()


def _safe_name(name):
    name = re.sub(r'[\\/:*?"<>|]', '_', name or 'track').strip()
    return name[:120] or 'track'


def run_download(download_id, token):
    entry = REGISTRY.get(token)
    if not entry:
        _set_dl(download_id, status='error', message='曲目已过期，请重新搜索')
        return
    song = entry['song_info']
    url = getattr(song, 'download_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        _set_dl(download_id, status='error', message='该曲目没有可用的下载地址')
        return

    source = entry['source']
    sub = os.path.join(DOWNLOAD_DIR, SUPPORTED_SOURCES.get(source, {}).get('short', source))
    os.makedirs(sub, exist_ok=True)
    ext = (str(song.ext) or 'mp3').lstrip('.')
    fname = f"{_safe_name(str(song.song_name))} - {_safe_name(str(song.singers))}.{ext}"
    path = os.path.join(sub, fname)

    try:
        with requests.get(url, headers=entry['headers'], cookies=entry['cookies'],
                          stream=True, timeout=(10, 30), verify=False) as resp:
            resp.raise_for_status()
            total = int(float(resp.headers.get('Content-Length', 0) or 0))
            if total <= 0:
                total = int(getattr(song, 'file_size_bytes', 0) or 0)
            _set_dl(download_id, status='downloading', total=total, downloaded=0,
                    name=fname, path=path)
            done = 0
            last = time.time()
            last_bytes = 0
            tmp = path + '.part'
            with open(tmp, 'wb') as fp:
                for chunk in resp.iter_content(chunk_size=256 * 1024):
                    if not chunk:
                        continue
                    fp.write(chunk)
                    done += len(chunk)
                    now = time.time()
                    if now - last >= 0.25:
                        speed = (done - last_bytes) / (now - last)
                        _set_dl(download_id, downloaded=done, total=total, speed=speed)
                        last, last_bytes = now, done
            os.replace(tmp, path)
            _set_dl(download_id, status='done', downloaded=done,
                    total=total or done, speed=0, name=fname, path=path)
    except Exception as err:
        _set_dl(download_id, status='error', message=str(err))


def _set_dl(download_id, **fields):
    with DL_LOCK:
        rec = DOWNLOADS.setdefault(download_id, {})
        rec.update(fields)
        rec['updated'] = time.time()


def _get_dl(download_id):
    with DL_LOCK:
        return dict(DOWNLOADS.get(download_id, {}))


# ---------------------------------------------------------------------------
# Flask app + routes
# ---------------------------------------------------------------------------
app = Flask(__name__, static_folder=None)
requests.packages.urllib3.disable_warnings()


@app.route('/')
def index():
    '''Serve index.html with the version token rendered server-side, so the
    displayed version always matches the running server (no fetch needed).'''
    with open(os.path.join(STATIC_DIR, 'index.html'), 'r', encoding='utf-8') as fp:
        html = fp.read()
    return html.replace('__APP_VERSION__', APP_VERSION)


@app.route('/static/<path:fname>')
def static_files(fname):
    return send_from_directory(STATIC_DIR, fname)


@app.route('/api/version')
def api_version():
    return jsonify({'version': APP_VERSION})


@app.route('/api/sources')
def api_sources():
    return jsonify([
        {'id': sid, 'label': SUPPORTED_SOURCES[sid]['label'],
         'short': SUPPORTED_SOURCES[sid]['short'], 'default': SUPPORTED_SOURCES[sid]['default']}
        for sid in SOURCE_ORDER
    ])


@app.route('/api/settings', methods=['GET'])
def api_settings_get():
    merged = dict(DEFAULT_SETTINGS)
    saved = SETTINGS.load({})
    if isinstance(saved, dict):
        merged.update(saved)
    return jsonify(merged)


@app.route('/api/settings', methods=['POST'])
def api_settings_set():
    merged = dict(DEFAULT_SETTINGS)
    saved = SETTINGS.load({})
    if isinstance(saved, dict):
        merged.update(saved)
    body = request.get_json(silent=True) or {}
    for k, v in body.items():
        if k in DEFAULT_SETTINGS:
            merged[k] = v
    if merged.get('play_mode') not in ('list', 'one', 'shuffle'):
        merged['play_mode'] = 'list'
    SETTINGS.rewrite(merged)
    if 'soda_auth' in body:
        MANAGER.reset()   # 让汽水登录态变更立即生效
    return jsonify(merged)


# 热门歌单数据源（内存缓存 1 小时），多源合并、按权重交叉排列：
#   1. 汽水音乐（抖音系）热歌榜 / 新歌榜 —— 免登录，每周更新，短视频神曲浓度最高
#   2. QQ 音乐热歌榜 / 新歌榜 —— 免登录，每日更新，主流热门
#   3. TikHub 抖音热搜榜（需 tikhub_token）/ douyin-hot-hub 音乐榜（含素人翻唱）
# 全部失败时返回旧缓存或空列表。
_HOT_TTL = 3600
_hot_cache = {'ts': 0, 'list': []}
_HOT_HUB_URL = 'https://raw.githubusercontent.com/lonnyzhang423/douyin-hot-hub/main/README.md'
_HOT_TIKHUB_URL = 'https://api.tikhub.io/api/v1/douyin/app/v3/fetch_music_hot_search_list'
_QQ_TOPLIST_URL = 'https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg'
_QISHUI_CHART_URL = 'https://api.qishui.com/luna/pc/charts'
_QISHUA_UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
              '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36')


def _clean_song_name(s):
    s = re.sub(r'[（(][^）)]*[）)]', '', s or '')
    s = re.sub(r'\[[^\]]*\]', '', s)
    s = re.sub(r'(feat|ft)\..*$', '', s, flags=re.I)
    return s.replace('Cover', ' ').strip(' .·-—@/').strip()


def _hot_from_hub():
    '''解析 douyin-hot-hub README 的「音乐榜」markdown 列表'''
    txt = requests.get(_HOT_HUB_URL, timeout=15).text
    m = re.search(r'## 音乐榜\n(.*?)(?:\n## |\Z)', txt, re.S)
    if not m:
        return []
    items = []
    for line in m.group(1).splitlines():
        mm = re.match(r'\s*\d+\.\s*\[([^\]]+)\]\([^)]*\)\s*-\s*(.+)', line)
        if not mm:
            continue
        raw = mm.group(1)
        name = _clean_song_name(raw)
        artist = _clean_song_name(mm.group(2).split('/')[0])
        if name and len(items) < 20:
            items.append({'name': name, 'artist': artist})
    return items


def _hot_from_qq(topid, limit=20):
    '''QQ 音乐公开榜单：topid 26=热歌榜 4=新歌榜（每日更新）'''
    data = requests.get(
        _QQ_TOPLIST_URL,
        params={'topid': topid, 'format': 'json'},
        headers={'Referer': 'https://y.qq.com/', 'User-Agent': _QISHUA_UA},
        timeout=15,
    ).json()
    items = []
    for s in (data.get('songlist') or []):
        x = s.get('data') or {}
        name = _clean_song_name(x.get('songname'))
        artist = _clean_song_name('、'.join(
            i.get('name', '') for i in (x.get('singer') or [])))
        if name and len(items) < limit:
            items.append({'name': name, 'artist': artist})
    return items


def _hot_from_qishui(chart_id, limit=20):
    '''汽水音乐官方榜单（免登录）：热歌榜 / 新歌榜，每周四更新'''
    now = int(time.time() * 1000)
    params = {
        'aid': '386088', 'app_name': 'luna_pc', 'region': 'cn',
        'geo_region': 'cn', 'os_region': 'cn', 'sim_region': '',
        'device_id': str(now), 'cdid': '', 'iid': str(now + 1),
        'version_name': '3.3.0', 'version_code': '30030000',
        'channel': 'official', 'build_mode': 'master', 'network_carrier': '',
        'ac': 'wifi', 'tz_name': 'Asia/Shanghai', 'resolution': '',
        'device_platform': 'windows', 'device_type': 'Windows',
        'os_version': 'Windows 11', 'fp': str(now),
    }
    headers = {'User-Agent': _QISHUA_UA, 'x-luna-background-type': 'foreground',
               'x-luna-is-background-req': '0', 'x-luna-is-local-user': '1'}
    data = requests.get(f'{_QISHUI_CHART_URL}/{chart_id}', params=params,
                        headers=headers, timeout=15).json()
    items = []
    for r in ((data.get('chart') or {}).get('track_ranks') or []):
        t = r.get('track') or {}
        name = _clean_song_name(t.get('name') or (t.get('album') or {}).get('name'))
        artist = _clean_song_name('、'.join(
            a.get('name', '') for a in (t.get('authors') or t.get('artists') or [])))
        if name and len(items) < limit:
            items.append({'name': name, 'artist': artist})
    return items


def _hot_from_tikhub(token):
    data = requests.get(
        _HOT_TIKHUB_URL,
        headers={'Authorization': f'Bearer {token}'},
        params={'count': 20, 'offset': 0},
        timeout=15,
    ).json()
    # 响应层级不固定：深度找到第一个“歌名+歌手”字段齐备的 dict 列表
    def walk(node):
        if isinstance(node, list):
            if node and all(isinstance(x, dict) for x in node):
                keys = set().union(*(set(x.keys()) for x in node[:3]))
                if keys & {'song_name', 'title', 'name', 'music_name'}:
                    return node
            for x in node:
                r = walk(x)
                if r:
                    return r
        elif isinstance(node, dict):
            for v in node.values():
                r = walk(v)
                if r:
                    return r
        return None

    lst = walk(data) or []
    items = []
    for it in lst[:20]:
        name = _clean_song_name(it.get('song_name') or it.get('title')
                                or it.get('music_name') or it.get('name'))
        artist = _clean_song_name(str(it.get('author') or it.get('singer')
                                      or it.get('artist') or it.get('author_name') or '').split('/')[0])
        if name:
            items.append({'name': name, 'artist': artist})
    return items


def _norm_key(name, artist):
    return re.sub(r'\s+', '', ((name or '') + (artist or '')).lower())


@app.route('/api/hot')
def api_hot():
    now = time.time()
    if now - _hot_cache['ts'] < _HOT_TTL and _hot_cache['list']:
        return jsonify(_hot_cache['list'])

    def _try(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except Exception as e:
            app.logger.warning('hot source failed (%s): %s', fn.__name__, e)
            return []

    token = os.environ.get('TIKHUB_TOKEN') or (SETTINGS.load({}) or {}).get('tikhub_token')
    douyin = _try(_hot_from_tikhub, token) if token else (_try(_hot_from_hub) or [])
    pools = [
        (_try(_hot_from_qishui, '7036274230471712007', 20), 2),   # 汽水热歌榜（抖音系）
        (_try(_hot_from_qq, 26, 20), 2),                          # QQ 热歌榜
        (douyin, 1),                                              # 抖音热搜/热歌
        (_try(_hot_from_qishui, '7060812597884869927', 10), 1),   # 汽水新歌榜
        (_try(_hot_from_qq, 4, 10), 1),                           # QQ 新歌榜
    ]
    # 加权轮转：每轮从各池按权重取，交叉排列保证来源多样
    iters = [(iter(p), w) for p, w in pools if p]
    seen, items = set(), []
    while iters and len(items) < 40:
        progressed = False
        for it, w in iters:
            for _ in range(w):
                try:
                    song = next(it)
                except StopIteration:
                    break
                progressed = True
                k = _norm_key(song['name'], song['artist'])
                if k and k not in seen:
                    seen.add(k)
                    items.append(song)
        if not progressed:
            break
    if items:
        _hot_cache['ts'] = now
        _hot_cache['list'] = items
    return jsonify(_hot_cache['list'])


@app.route('/api/history', methods=['GET'])
def api_history_get():
    return jsonify(HISTORY.load())


@app.route('/api/history', methods=['POST'])
def api_history_add():
    keyword = ((request.get_json(silent=True) or {}).get('keyword') or '').strip()
    if not keyword:
        return jsonify({'error': 'keyword 不能为空'}), 400
    items = [k for k in HISTORY.load() if k != keyword]
    items.insert(0, keyword)
    HISTORY.rewrite(items[:HISTORY_MAX])
    return jsonify(items[:HISTORY_MAX])


@app.route('/api/history', methods=['DELETE'])
def api_history_clear():
    HISTORY.rewrite([])
    return jsonify([])


def _fav_id(f):
    return '|'.join([f.get('source_id') or f.get('source') or '',
                     f.get('identifier') or '',
                     f.get('song_name') or '', f.get('singers') or ''])


@app.route('/api/favorites', methods=['GET'])
def api_favorites_get():
    return jsonify(FAVORITES.load())


@app.route('/api/favorites', methods=['POST'])
def api_favorites_add():
    f = request.get_json(silent=True) or {}
    if not f.get('song_name'):
        return jsonify({'error': '缺少曲目信息'}), 400
    keep = ('source', 'source_label', 'source_id', 'identifier', 'song_name',
            'singers', 'album', 'ext', 'file_size', 'duration', 'cover_url',
            'has_lyric', 'lossless')
    fav = {k: f.get(k, '') for k in keep}
    fav['added_at'] = int(time.time())
    fav_id = _fav_id(fav)
    items = [x for x in FAVORITES.load() if _fav_id(x) != fav_id]
    items.insert(0, fav)
    FAVORITES.rewrite(items)
    return jsonify({'ok': True, 'id': fav_id})


@app.route('/api/favorites/<path:fav_id>', methods=['DELETE'])
def api_favorites_remove(fav_id):
    items = [x for x in FAVORITES.load() if _fav_id(x) != fav_id]
    FAVORITES.rewrite(items)
    return jsonify({'ok': True})


@app.route('/api/search')
def api_search():
    keyword = (request.args.get('q') or '').strip()
    raw_sources = (request.args.get('sources') or '').strip()
    sources = [s for s in raw_sources.split(',') if s in SUPPORTED_SOURCES]
    if not sources:
        sources = [s for s in SOURCE_ORDER if SUPPORTED_SOURCES[s]['default']]
    if not keyword:
        return jsonify({'error': '请输入搜索关键词'}), 400

    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        for msg in search_stream(keyword, sources):
            yield msg

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


# ---------------------------------------------------------------------------
# play cache: stream-through a song to disk; replay the same song from local
# ---------------------------------------------------------------------------
PLAY_CACHE_DIR = os.path.join(DATA_DIR, 'play_cache')
PLAY_CACHE_MAX = 2 * 1024 ** 3   # 2GB，超过按最旧淘汰
os.makedirs(PLAY_CACHE_DIR, exist_ok=True)


def _cache_path(song, source):
    ident = '|'.join(str(getattr(song, a, '') or '')
                     for a in ('identifier', 'song_name', 'singers'))
    key = hashlib.md5(f'{source}|{ident}'.encode('utf-8')).hexdigest()[:16]
    ext = (str(getattr(song, 'ext', '') or 'mp3')).lstrip('.').lower()
    if ext not in RESULT_EXT_TO_MIME:
        ext = 'mp3'
    return os.path.join(PLAY_CACHE_DIR, f'{key}.{ext}')


def _cache_evict():
    """最旧优先删，直到总大小回到上限内（尽力而为，出错忽略）。"""
    try:
        entries = []
        total = 0
        for fn in os.listdir(PLAY_CACHE_DIR):
            p = os.path.join(PLAY_CACHE_DIR, fn)
            try:
                if fn.endswith('.part') or not os.path.isfile(p):
                    continue
                st = os.stat(p)
                entries.append((st.st_mtime, st.st_size, p))
                total += st.st_size
            except OSError:
                continue
        entries.sort()  # 最旧在前
        i = 0
        while total > PLAY_CACHE_MAX and i < len(entries):
            _, size, p = entries[i]
            i += 1
            try:
                os.remove(p)
                total -= size
            except OSError:
                pass
    except Exception:
        pass


def _local_file_response(path, content_type):
    '''Serve a cached file with Range support (for seeking).'''
    size = os.path.getsize(path)
    range_header = request.headers.get('Range')
    m = re.match(r'bytes=(\d*)-(\d*)', (range_header or '').strip()) if range_header else None
    if m:
        start = int(m.group(1)) if m.group(1) else 0
        end = int(m.group(2)) if m.group(2) else size - 1
        if start >= size or end >= size or start > end:
            return Response(status=416, headers={'Content-Range': f'bytes */{size}'})
        length = end - start + 1

        def gen():
            with open(path, 'rb') as fp:
                fp.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fp.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk

        return Response(gen(), status=206, headers={
            'Content-Type': content_type, 'Content-Length': str(length),
            'Content-Range': f'bytes {start}-{end}/{size}',
            'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache',
        })

    def gen_full():
        with open(path, 'rb') as fp:
            while True:
                chunk = fp.read(64 * 1024)
                if not chunk:
                    break
                yield chunk

    return Response(gen_full(), status=200, headers={
        'Content-Type': content_type, 'Content-Length': str(size),
        'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache',
    })


@app.route('/api/stream/<token>')
def api_stream(token):
    '''Proxy the upstream audio with Range support so <audio> can seek.

    播放时同步把整首歌落到本地缓存（play_cache），下次播放同一首歌直接走本地，
    不再经过网络。只有"从头完整拉完"的才会入库；中途拖动/关闭的不缓存。
    '''
    entry = REGISTRY.get(token)
    if not entry:
        return 'expired', 404
    song = entry['song_info']
    url = getattr(song, 'download_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        return 'no audio url', 404

    ext = (str(song.ext) or 'mp3').lstrip('.').lower()
    mime = RESULT_EXT_TO_MIME.get(ext, 'application/octet-stream')

    cpath = _cache_path(song, entry['source'])
    if os.path.isfile(cpath) and os.path.getsize(cpath) > 0:
        return _local_file_response(cpath, mime)

    upstream_headers = dict(entry['headers'])
    range_header = request.headers.get('Range')
    if range_header:
        upstream_headers['Range'] = range_header

    try:
        up = requests.get(url, headers=upstream_headers, cookies=entry['cookies'],
                          stream=True, timeout=(10, 30), verify=False)
    except Exception as err:
        return f'upstream error: {err}', 502

    # 只有从头开始的整首请求才写缓存；拖动产生的分段 Range 不缓存
    cacheable = (range_header is None or range_header.strip() == 'bytes=0-') and up.status_code == 200
    total = 0
    if cacheable:
        try:
            total = int(up.headers.get('Content-Length') or 0)
        except ValueError:
            total = 0
        if total <= 0:
            cacheable = False

    resp_headers = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
    }
    for h in ('Content-Length', 'Content-Range'):
        if h in up.headers:
            resp_headers[h] = up.headers[h]

    def generate():
        tmp = f'{cpath}.{uuid.uuid4().hex[:8]}.part' if cacheable else None
        fp = None
        got = 0
        ok = True
        try:
            if tmp:
                try:
                    fp = open(tmp, 'wb')
                except OSError:
                    fp = None
                    ok = False
            for chunk in up.iter_content(chunk_size=64 * 1024):
                if chunk:
                    if fp:
                        try:
                            fp.write(chunk)
                            got += len(chunk)
                        except OSError:
                            ok = False
                    yield chunk
        finally:
            up.close()
            if fp:
                try:
                    fp.close()
                except OSError:
                    pass
                if ok and got >= total and total > 0:
                    try:
                        os.replace(tmp, cpath)
                        threading.Thread(target=_cache_evict, daemon=True).start()
                    except OSError:
                        pass
                try:
                    os.remove(tmp)
                except OSError:
                    pass

    return Response(stream_with_context(generate()), status=up.status_code,
                    headers=resp_headers)


@app.route('/api/cache')
def api_cache_get():
    total, count = 0, 0
    try:
        for fn in os.listdir(PLAY_CACHE_DIR):
            p = os.path.join(PLAY_CACHE_DIR, fn)
            if fn.endswith('.part') or not os.path.isfile(p):
                continue
            total += os.path.getsize(p)
            count += 1
    except OSError:
        pass
    return jsonify({'bytes': total, 'count': count, 'max': PLAY_CACHE_MAX})


@app.route('/api/cache/clear', methods=['POST'])
def api_cache_clear():
    freed = 0
    try:
        for fn in os.listdir(PLAY_CACHE_DIR):
            p = os.path.join(PLAY_CACHE_DIR, fn)
            if not os.path.isfile(p):
                continue
            try:
                freed += os.path.getsize(p)
                os.remove(p)
            except OSError:
                pass
    except OSError:
        pass
    return jsonify({'ok': True, 'freed': freed})


@app.route('/api/cover/<token>')
def api_cover(token):
    '''Proxy cover art (some hosts block hotlinking / need referer).'''
    entry = REGISTRY.get(token)
    if not entry:
        return '', 404
    url = getattr(entry['song_info'], 'cover_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        return '', 404
    try:
        up = requests.get(url, headers={'User-Agent': entry['headers'].get('User-Agent', 'Mozilla/5.0')},
                          timeout=(10, 20), verify=False)
        return Response(up.content, status=up.status_code,
                        headers={'Content-Type': up.headers.get('Content-Type', 'image/jpeg'),
                                 'Cache-Control': 'public, max-age=86400'})
    except Exception:
        return '', 502


@app.route('/api/lyric/<token>')
def api_lyric(token):
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'lyric': ''})
    return jsonify({'lyric': getattr(entry['song_info'], 'lyric', '') or ''})


@app.route('/api/download', methods=['POST'])
def api_download():
    data = request.get_json(force=True, silent=True) or {}
    token = data.get('token')
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'error': '曲目已过期，请重新搜索'}), 404
    download_id = uuid.uuid4().hex[:16]
    _set_dl(download_id, status='starting', downloaded=0, total=0,
            name=str(entry['song_info'].song_name))
    threading.Thread(target=run_download, args=(download_id, token), daemon=True).start()
    return jsonify({'download_id': download_id})


@app.route('/api/download/<download_id>/progress')
def api_download_progress(download_id):
    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        while True:
            rec = _get_dl(download_id)
            if not rec:
                yield 'event: error\ndata: {"message":"unknown download"}\n\n'
                return
            yield f'event: progress\ndata: {json.dumps(rec, ensure_ascii=False)}\n\n'
            if rec.get('status') in ('done', 'error'):
                return
            time.sleep(0.3)

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


@app.route('/api/file/<download_id>')
def api_file(download_id):
    rec = _get_dl(download_id)
    if not rec or rec.get('status') != 'done' or not rec.get('path'):
        return 'not ready', 404
    path = rec['path']
    return send_from_directory(os.path.dirname(path), os.path.basename(path), as_attachment=True)


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    print(f'\n  🎵  Music player running at  http://127.0.0.1:{port}\n')
    app.run(host='127.0.0.1', port=port, threaded=True, debug=False)
