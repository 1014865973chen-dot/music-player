'use strict';

/* ------------------------------------------------------------------ */
/* state + refs                                                        */
/* ------------------------------------------------------------------ */
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
const tracks = new Map();          // token -> payload
let queue = [];                    // ordered tokens (play order)
let currentToken = null;
let searchES = null;
let sources = [];

/* ------------------------------------------------------------------ */
/* sources / chips                                                     */
/* ------------------------------------------------------------------ */
async function loadSources() {
  sources = await fetch('/api/sources').then(r => r.json());
  const wrap = $('#chips');
  wrap.innerHTML = '';
  sources.forEach(src => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (src.default ? ' on' : '');
    chip.dataset.id = src.id;
    chip.innerHTML = `<span class="dot"></span>${src.label}`;
    chip.onclick = () => {
      chip.classList.toggle('on');
      if (!document.querySelectorAll('.chip.on').length) chip.classList.add('on');
    };
    wrap.appendChild(chip);
  });
}
function activeSources() {
  return [...document.querySelectorAll('.chip.on')].map(c => c.dataset.id);
}

/* ------------------------------------------------------------------ */
/* search history (server-side, survives app restarts)                 */
/* ------------------------------------------------------------------ */
let historyCache = [];
async function loadHistory() {
  try { historyCache = await fetch('/api/history').then(r => r.json()); } catch { historyCache = []; }
  renderHistory();
}
function addHistory(q) {
  fetch('/api/history', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword: q })
  }).then(r => r.json()).then(list => { if (Array.isArray(list)) { historyCache = list; renderHistory(); } })
    .catch(() => {});
}
function renderHistory() {
  const list = $('#historyList');
  list.innerHTML = '';
  if (!historyCache.length) {
    list.innerHTML = '<li class="history-empty">暂无搜索历史</li>';
    return;
  }
  historyCache.forEach(q => {
    const li = document.createElement('li');
    li.className = 'history-item';
    li.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7v5l3 3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><span>${esc(q)}</span>`;
    li.onmousedown = (e) => {           // mousedown 先于 blur，保证可点击
      e.preventDefault();
      $('#searchInput').value = q;
      hideHistory();
      switchView('search');
      runSearch();
    };
    list.appendChild(li);
  });
}
function showHistory() {
  if ($('#searchInput').value.trim()) return;   // 有输入时不弹历史
  renderHistory();
  $('#historyPanel').hidden = false;
}
function hideHistory() { $('#historyPanel').hidden = true; }

$('#searchInput').addEventListener('focus', showHistory);
$('#searchInput').addEventListener('blur', () => setTimeout(hideHistory, 150));

/* 清空输入 ✕ */
$('#searchInput').addEventListener('input', () => {
  $('#searchClear').hidden = !$('#searchInput').value;
});
$('#searchClear').addEventListener('click', () => {
  $('#searchInput').value = '';
  $('#searchClear').hidden = true;
  $('#searchInput').focus();
});
$('#historyClear').onmousedown = (e) => {
  e.preventDefault();
  fetch('/api/history', { method: 'DELETE' })
    .then(r => r.json()).then(list => { historyCache = list; renderHistory(); }).catch(() => {});
};

/* ------------------------------------------------------------------ */
/* view switching: search results <-> favorites                        */
/* ------------------------------------------------------------------ */
let view = 'search';
function switchView(v) {
  if (view === v) return;
  view = v;
  $('#navSearch').classList.toggle('active', v === 'search');
  $('#navRec').classList.toggle('active', v === 'rec');
  $('#navFav').classList.toggle('active', v === 'fav');
  $('#recBar').hidden = v !== 'rec';
  if (v === 'fav') renderFavorites();
  else if (v === 'rec') openRecView();
  else renderSearchRows();
}
$('#navSearch').onclick = () => switchView('search');
$('#navRec').onclick = () => switchView('rec');
$('#navFav').onclick = () => switchView('fav');

function renderSearchRows() {
  $('#results').innerHTML = '';
  if (!queue.length) {
    $('#resultsHead').hidden = true;
    $('#placeholder').hidden = false;
    $('#placeholder').querySelector('h2').textContent = '想听点什么？';
    $('#placeholder').querySelector('p').textContent = '输入关键词，结果会随搜索逐条浮现 —— 不必等待整页加载。';
    return;
  }
  $('#resultsHead').hidden = false;
  $('#placeholder').hidden = true;
  queue.forEach(tk => { const t = tracks.get(tk); if (t) addRow(t); });
}

/* ------------------------------------------------------------------ */
/* favorites (server-side, survives app restarts)                      */
/* ------------------------------------------------------------------ */
let favs = [];
const favIds = new Set();
const favIdOf = (f) => [f.source_id || f.source || '', f.identifier || '', f.song_name || '', f.singers || ''].join('|');

async function loadFavorites() {
  try { favs = await fetch('/api/favorites').then(r => r.json()); } catch { favs = []; }
  favIds.clear();
  favs.forEach(f => favIds.add(favIdOf(f)));
  const badge = $('#favCount');
  badge.hidden = !favs.length;
  badge.textContent = favs.length;
  document.querySelectorAll('.row').forEach(syncFavBtn);
  syncNpFav();
  if (view === 'fav') renderFavorites();
}

function syncFavBtn(row) {
  const t = tracks.get(row.dataset.token);
  if (!t) return;
  const btn = row.querySelector('.a-fav');
  if (!btn) return;
  const on = favIds.has(favIdOf(t));
  btn.classList.toggle('on', on);
  btn.innerHTML = on ? ICON_FAV_SOLID : ICON_FAV;
  btn.title = on ? '取消收藏' : '收藏';
}

async function toggleFavorite(t, btn) {
  const id = favIdOf(t);
  if (favIds.has(id)) {
    favIds.delete(id);
    favs = favs.filter(f => favIdOf(f) !== id);
    fetch(`/api/favorites/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    toast('已取消收藏');
  } else {
    favIds.add(id);
    favs.unshift({ ...t });
    fetch('/api/favorites', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(t)
    }).catch(() => {});
    toast('已收藏');
  }
  const badge = $('#favCount');
  badge.hidden = !favs.length;
  badge.textContent = favs.length;
  if (btn) {
    const on = favIds.has(id);
    btn.classList.toggle('on', on);
    btn.innerHTML = on ? ICON_FAV_SOLID : ICON_FAV;
    btn.title = on ? '取消收藏' : '收藏';
  }
  if (view === 'fav') renderFavorites();
  syncNpFav();
}

function syncNpFav() {
  const btn = $('#npFav');
  const t = currentToken && tracks.get(currentToken);
  const on = !!t && favIds.has(favIdOf(t));
  btn.classList.toggle('on', on);
  btn.innerHTML = on ? ICON_FAV_SOLID : ICON_FAV;
  btn.title = on ? '取消收藏' : '收藏';
}

$('#npFav').onclick = () => {
  const t = currentToken && tracks.get(currentToken);
  if (!t) { toast('先播放一首歌'); return; }
  toggleFavorite(t);
};

function renderFavorites() {
  const wrap = $('#results');
  wrap.innerHTML = '';
  if (!favs.length) {
    $('#resultsHead').hidden = true;
    $('#placeholder').hidden = false;
    $('#placeholder').querySelector('h2').textContent = '还没有收藏';
    $('#placeholder').querySelector('p').textContent = '在搜索结果里点击 ♡，把喜欢的歌收进来。';
    return;
  }
  $('#resultsHead').hidden = false;
  $('#placeholder').hidden = true;
  favs.forEach(f => {
    const li = document.createElement('li');
    li.className = 'row';
    const cover = f.cover_url
      ? `<img src="${esc(f.cover_url)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"><span class="ph" style="display:none">♪</span>`
      : `<span class="ph">♪</span>`;
    li.innerHTML = `
      <div class="r-cover">
        ${cover}
        <span class="eq"><i></i><i></i><i></i></span>
      </div>
      <div class="r-title">
        <div class="name">${esc(f.song_name)}</div>
        <div class="artist">${esc(f.singers)}</div>
      </div>
      <div class="r-album">${esc(f.album) || '—'}</div>
      <div class="r-dur">${esc(f.duration) || '—'}</div>
      <div class="r-size ${f.lossless ? 'lossless' : ''}">${esc(f.file_size) || '—'}</div>
      <div class="r-src"><span class="tag">${esc(f.source)}</span></div>
      <div class="r-act">
        <button class="a-play" title="播放">${ICON_PLAY}</button>
        <button class="a-dl" title="下载">${ICON_DL}</button>
        <button class="a-fav on" title="取消收藏">${ICON_FAV_SOLID}</button>
      </div>`;
    li.querySelector('.a-play').onclick = async (e) => {
      e.stopPropagation();
      const token = await resolveFavorite(f, e.currentTarget);
      if (token) play(token);
    };
    li.querySelector('.a-dl').onclick = async (e) => {
      e.stopPropagation();
      const token = await resolveFavorite(f, e.currentTarget);
      if (token) startDownload(token, e.currentTarget);
    };
    li.querySelector('.a-fav').onclick = (e) => {
      e.stopPropagation();
      toggleFavorite(f, e.currentTarget);
    };
    li.ondblclick = async () => {
      const token = await resolveFavorite(f, null);
      if (token) play(token);
    };
    wrap.appendChild(li);
  });
}

/* 收藏的播放链接会过期——点击时按 曲名+歌手 到对应源即时重新解析 */
function resolveFavorite(f, btn) {
  return new Promise((resolve) => {
    if (btn) btn.classList.add('busy');
    const src = sources.find(s => s.id === f.source_id || s.short === f.source);
    const keyword = `${f.song_name} ${f.singers}`.trim();
    const url = `/api/search?q=${encodeURIComponent(keyword)}&sources=${encodeURIComponent(src ? src.id : '')}`;
    const es = new EventSource(url);
    let best = null;   // 匹配度最高的 token
    let first = null;  // 兜底：第一条返回结果
    let settled = false;

    const finish = (token) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      es.close();
      if (btn) btn.classList.remove('busy');
      if (!token) toast('这首收藏没找到可用的播放源，试试重新搜索');
      resolve(token);
    };
    const timer = setTimeout(() => finish(best), 20000);

    const register = (t) => {
      tracks.set(t.token, t);
      if (!queue.includes(t.token)) queue.push(t.token);
      return t.token;
    };
    const norm = (s) => (s || '').replace(/\s+/g, '').toLowerCase();

    es.addEventListener('result', (ev) => {
      const t = JSON.parse(ev.data);
      if (!first) first = register(t);
      if (f.identifier && t.identifier === f.identifier) { best = t.token; finish(best); return; }
      if (!best && norm(t.song_name) === norm(f.song_name) &&
          (norm(t.singers).includes(norm(f.singers)) || norm(f.singers).includes(norm(t.singers)))) {
        best = t.token;
      }
    });
    es.addEventListener('done', () => { if (best || first) finish(best || first); });
    es.onerror = () => { if (best || first) finish(best || first); };
  });
}

/* ------------------------------------------------------------------ */
/* 今日推荐：抖音热歌榜 + 口味种子 → 即时搜出一批歌（每次打开换一批）      */
/* ------------------------------------------------------------------ */
const REC_SEEDS = ['周杰伦', '陈奕迅', '林俊杰', '王菲', '张学友', '孙燕姿', '五月天',
  '梁静茹', '莫文蔚', '刘若英', '李荣浩', '邓紫棋', '薛之谦', '毛不易', '华晨宇',
  '朴树', '李宗盛', '邓丽君', 'Beyond', '告五人', '房东的猫', '陈绮贞'];
const REC_TARGET = 24;
let recTracks = [];
let recLoading = false;

const shuffleArr = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

function openRecView() {
  $('#recBar').hidden = false;
  if (!recTracks.length && !recLoading) generateRecommend();
  else renderRecommend();
}

function searchCollect(q, limit, timeoutMs) {
  return new Promise((resolve) => {
    const out = [];
    let done = false;
    const srcs = activeSources();
    if (!srcs.length) { resolve(out); return; }
    const es = new EventSource(`/api/search?q=${encodeURIComponent(q)}&sources=${encodeURIComponent(srcs.join(','))}`);
    const finish = () => { if (done) return; done = true; clearTimeout(timer); es.close(); resolve(out); };
    const timer = setTimeout(finish, timeoutMs);
    es.addEventListener('result', (ev) => {
      out.push(JSON.parse(ev.data));
      if (out.length >= limit) finish();
    });
    es.addEventListener('done', finish);
    es.onerror = finish;
  });
}

async function generateRecommend() {
  if (recLoading) return;
  recLoading = true;
  $('#recSub').textContent = '正在为你挑选…';
  $('#results').innerHTML = '';
  $('#resultsHead').hidden = true;
  $('#placeholder').hidden = true;

  // 1) 热门榜单（汽水/QQ/抖音多源合并）：取前 16 首，各搜 1 条
  let hot = [];
  try { hot = await fetch('/api/hot').then(r => r.json()); } catch { hot = []; }
  hot = (Array.isArray(hot) ? hot : []).slice(0, 16);
  const hotGroups = await Promise.all(
    hot.map(h => searchCollect(`${h.name} ${h.artist || ''}`.trim(), 1, 12000)));

  // 2) 口味种子：收藏艺人 + 搜索历史，不足补内置池
  const personal = [];
  favs.forEach(f => (f.singers || '').split(/[,、/&/]+/).forEach(s => s.trim() && personal.push(s.trim())));
  historyCache.slice(0, 5).forEach(q => personal.push(q));
  const seeds = [...new Set(shuffleArr(personal))].slice(0, 2);
  for (const s of shuffleArr([...REC_SEEDS])) {
    if (seeds.length >= 5) break;
    if (!seeds.includes(s)) seeds.push(s);
  }
  const seedGroups = await Promise.all(seeds.map(s => searchCollect(s, 6, 12000)));

  // 3) 合并去重：热歌优先，随机口味补足
  const seen = new Set();
  const picked = [];
  const push = (t) => {
    const id = favIdOf(t);
    if (seen.has(id)) return;
    seen.add(id);
    picked.push(t);
  };
  hotGroups.flat().forEach(push);
  shuffleArr(seedGroups.flat()).forEach(push);
  recTracks = picked.slice(0, REC_TARGET);

  recLoading = false;
  if (view === 'rec') renderRecommend();
}

function renderRecommend() {
  const wrap = $('#results');
  wrap.innerHTML = '';
  $('#recSub').textContent = recTracks.length ? `${recTracks.length} 首 · 热门榜单 + 你的口味` : '';
  if (!recTracks.length) {
    $('#resultsHead').hidden = true;
    $('#placeholder').hidden = false;
    $('#placeholder').querySelector('h2').textContent = '没挑到歌';
    $('#placeholder').querySelector('p').textContent = '网络或音源暂时不可用，点右上角「换一批」再试。';
    return;
  }
  $('#resultsHead').hidden = false;
  $('#placeholder').hidden = true;
  recTracks.forEach(f => {
    const li = document.createElement('li');
    li.className = 'row';
    const on = favIds.has(favIdOf(f));
    const cover = f.cover_url
      ? `<img src="${esc(f.cover_url)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"><span class="ph" style="display:none">♪</span>`
      : `<span class="ph">♪</span>`;
    li.innerHTML = `
      <div class="r-cover">
        ${cover}
        <span class="eq"><i></i><i></i><i></i></span>
      </div>
      <div class="r-title">
        <div class="name">${esc(f.song_name)}</div>
        <div class="artist">${esc(f.singers)}</div>
      </div>
      <div class="r-album">${esc(f.album) || '—'}</div>
      <div class="r-dur">${esc(f.duration) || '—'}</div>
      <div class="r-size ${f.lossless ? 'lossless' : ''}">${esc(f.file_size) || '—'}</div>
      <div class="r-src"><span class="tag">${esc(f.source)}</span></div>
      <div class="r-act">
        <button class="a-play" title="播放">${ICON_PLAY}</button>
        <button class="a-dl" title="下载">${ICON_DL}</button>
        <button class="a-fav${on ? ' on' : ''}" title="${on ? '取消收藏' : '收藏'}">${on ? ICON_FAV_SOLID : ICON_FAV}</button>
      </div>`;
    li.querySelector('.a-play').onclick = async (e) => {
      e.stopPropagation();
      const token = await resolveFavorite(f, e.currentTarget);
      if (token) play(token);
    };
    li.querySelector('.a-dl').onclick = async (e) => {
      e.stopPropagation();
      const token = await resolveFavorite(f, e.currentTarget);
      if (token) startDownload(token, e.currentTarget);
    };
    li.querySelector('.a-fav').onclick = (e) => {
      e.stopPropagation();
      toggleFavorite(f, e.currentTarget);
      li.querySelector('.a-fav').innerHTML = favIds.has(favIdOf(f)) ? ICON_FAV_SOLID : ICON_FAV;
      li.querySelector('.a-fav').classList.toggle('on', favIds.has(favIdOf(f)));
    };
    li.ondblclick = async () => {
      const token = await resolveFavorite(f, null);
      if (token) play(token);
    };
    wrap.appendChild(li);
  });
}
$('#recRefresh').onclick = () => { recTracks = []; generateRecommend(); };

/* ------------------------------------------------------------------ */
/* search (real-time SSE stream) — 搜索/停止 同一个按钮                  */
/* ------------------------------------------------------------------ */
let searching = false;
function setSearchUI(on) {
  searching = on;
  const btn = $('#searchBtn');
  btn.textContent = on ? '停止' : '搜索';
  btn.classList.toggle('stopping', on);
}

$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (searching) stopSearch();
  else runSearch();
});

function stopSearch() {
  if (searchES) { searchES.close(); searchES = null; }
  setSearchUI(false);
  const n = tracks.size;
  setStatus(false, n ? `已停止 · 共 ${n} 首` : '已停止');
  if (!n) {
    $('#resultsHead').hidden = true;
    $('#placeholder').hidden = false;
  }
}

function runSearch() {
  const q = $('#searchInput').value.trim();
  if (!q) return;
  if (searchES) { searchES.close(); searchES = null; }
  if (view !== 'search') switchView('search');
  addHistory(q);
  hideHistory();
  $('#searchInput').blur();
  setSearchUI(true);

  tracks.clear(); queue = [];
  $('#results').innerHTML = '';
  $('#placeholder').hidden = true;
  $('#resultsHead').hidden = false;

  const srcs = activeSources();
  const pending = new Set(srcs);
  let count = 0;
  let finished = false;
  setStatus(true, '搜索中…');

  const url = `/api/search?q=${encodeURIComponent(q)}&sources=${srcs.join(',')}`;
  const es = new EventSource(url);
  searchES = es;

  es.addEventListener('result', (ev) => {
    const t = JSON.parse(ev.data);
    tracks.set(t.token, t);
    queue.push(t.token);
    addRow(t);
    count++;
    setStatus(true, `已找到 ${count} 首…`);
  });
  es.addEventListener('source_start', () => {});
  es.addEventListener('source_done', (ev) => {
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
  });
  es.addEventListener('source_error', (ev) => {
    const d = JSON.parse(ev.data);
    pending.delete(d.source);
  });
  es.addEventListener('done', () => {
    finished = true;
    es.close(); searchES = null;
    setSearchUI(false);
    if (count === 0) {
      $('#resultsHead').hidden = true;
      $('#placeholder').hidden = false;
      $('#placeholder').querySelector('h2').textContent = '没有找到结果';
      $('#placeholder').querySelector('p').textContent = '换个关键词，或在上方启用更多音乐源。';
      setStatus(false, '');
    } else {
      setStatus(false, `共 ${count} 首`);
    }
  });
  es.onerror = () => {
    if (finished) return;
    es.close(); searchES = null;
    setSearchUI(false);
    setStatus(false, count ? `共 ${count} 首` : '');
    if (count === 0) toast('搜索连接中断，请重试');
  };
}

function setStatus(busy, text) {
  const el = $('#searchStatus');
  el.innerHTML = (busy ? '<span class="spin"></span>' : '') + (text || '');
}

/* ------------------------------------------------------------------ */
/* result rows                                                         */
/* ------------------------------------------------------------------ */
function addRow(t) {
  const li = document.createElement('li');
  li.className = 'row';
  li.dataset.token = t.token;
  const cover = t.cover_url
    ? `<img src="/api/cover/${t.token}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'"><span class="ph" style="display:none">♪</span>`
    : `<span class="ph">♪</span>`;
  li.innerHTML = `
    <div class="r-cover">
      ${cover}
      <span class="eq"><i></i><i></i><i></i></span>
    </div>
    <div class="r-title">
      <div class="name">${esc(t.song_name)}</div>
      <div class="artist">${esc(t.singers)}</div>
    </div>
    <div class="r-album">${esc(t.album) || '—'}</div>
    <div class="r-dur">${esc(t.duration) || '—'}</div>
    <div class="r-size ${t.lossless ? 'lossless' : ''}">${esc(t.file_size) || '—'}</div>
    <div class="r-src"><span class="tag">${esc(t.source)}</span></div>
    <div class="r-act">
      <button class="a-play" title="播放">${ICON_PLAY}</button>
      <button class="a-dl" title="下载">${ICON_DL}</button>
      <button class="a-fav${favIds.has(favIdOf(t)) ? ' on' : ''}" title="${favIds.has(favIdOf(t)) ? '取消收藏' : '收藏'}">${favIds.has(favIdOf(t)) ? ICON_FAV_SOLID : ICON_FAV}</button>
    </div>`;
  li.querySelector('.a-play').onclick = (e) => {
    e.stopPropagation();
    if (currentToken === t.token) { if (audio.paused) audio.play(); else audio.pause(); }
    else play(t.token);
  };
  li.querySelector('.r-cover').onclick = (e) => {
    e.stopPropagation();
    if (currentToken !== t.token) play(t.token);
    openCoverModal(t.token);
  };
  li.querySelector('.a-dl').onclick = (e) => { e.stopPropagation(); startDownload(t.token, e.currentTarget); };
  li.querySelector('.a-fav').onclick = (e) => { e.stopPropagation(); toggleFavorite(t, e.currentTarget); };
  li.ondblclick = () => play(t.token);
  $('#results').appendChild(li);
}

const ICON_PAUSE = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor"/></svg>`;
const ICON_PLAY_BIG = `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>`;
const ICON_PAUSE_BIG = `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor"/></svg>`;
const ICON_VOL = `<svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 9v6h4l5 5V4L8 9H4z" fill="currentColor"/><path d="M17 8.5a5 5 0 0 1 0 7M19.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const ICON_MUTE = `<svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 9v6h4l5 5V4L8 9H4z" fill="currentColor"/><path d="M17 9l5 6M22 9l-5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const ICON_FAV = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 20s-7.5-4.7-9.7-9.2C1 7.9 2.6 5 5.6 5c1.9 0 3.4 1.1 4.4 2.6C11 6.1 12.5 5 14.4 5c3 0 4.6 2.9 3.3 5.8C15.5 15.3 12 20 12 20z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>`;
const ICON_FAV_SOLID = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 20s-7.5-4.7-9.7-9.2C1 7.9 2.6 5 5.6 5c1.9 0 3.4 1.1 4.4 2.6C11 6.1 12.5 5 14.4 5c3 0 4.6 2.9 3.3 5.8C15.5 15.3 12 20 12 20z" fill="currentColor"/></svg>`;
const ICON_PLAY = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>`;
const ICON_DL = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 3v10m0 0l-4-4m4 4l4-4M5 19h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const esc = (s) => (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ------------------------------------------------------------------ */
/* playback + Web Audio visualizer                                     */
/* ------------------------------------------------------------------ */
let audioCtx = null, analyser = null, srcNode = null, gainNode = null, vizData = null, vizRAF = null;

function ensureAudioGraph() {
  if (audioCtx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AC();
  srcNode = audioCtx.createMediaElementSource(audio);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 128;
  analyser.smoothingTimeConstant = 0.8;
  gainNode = audioCtx.createGain();
  srcNode.connect(analyser);
  analyser.connect(gainNode);
  gainNode.connect(audioCtx.destination);
  gainNode.gain.value = vol;
  vizData = new Uint8Array(analyser.frequencyBinCount);
  drawViz();
}

/* 音量：音频走 WebAudio 图后 audio.volume 会被旁路，统一经 GainNode 控制 */
let vol = 0.75;
function setVolume(v) {
  v = Math.min(1, Math.max(0, v));
  vol = v;
  audio.volume = v;              // 图未建立前（首帧）仍靠元素音量
  if (gainNode) gainNode.gain.value = v;
  if (v > 0) lastVol = v;
  setVolUI(v);
}

function play(token) {
  const t = tracks.get(token);
  if (!t) return;
  currentToken = token;
  ensureAudioGraph();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  audio.src = `/api/stream/${token}`;
  audio.play().catch(() => toast('无法播放该曲目'));

  // now-playing meta
  $('#player').dataset.empty = 'false';
  $('#npTitle').textContent = t.song_name;
  $('#npArtist').textContent = t.singers;
  const cv = $('#npCover');
  cv.innerHTML = `<div class="np-cover-fallback">♪</div>`;
  if (t.cover_url) {
    const img = new Image();
    img.onload = () => { cv.innerHTML = ''; cv.appendChild(img); };
    img.src = `/api/cover/${token}`;
  }

  document.querySelectorAll('.row.playing').forEach(r => r.classList.remove('playing'));
  const row = document.querySelector(`.row[data-token="${token}"]`);
  if (row) row.classList.add('playing');

  syncNpFav();
  updateMediaSession(token);
  loadLyrics(token);
}

function step(dir) {
  if (!currentToken) return;
  const i = queue.indexOf(currentToken);
  const next = queue[i + dir];
  if (next) play(next);
}

/* 播放模式：列表循环 / 单曲循环 / 无序（服务端持久化） */
const MODE_ORDER = ['list', 'one', 'shuffle'];
const MODE_LABEL = { list: '列表循环', one: '单曲循环', shuffle: '无序播放' };
const ICON_MODE = {
  list: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>`,
  one: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11 10h1v4"/></svg>`,
  shuffle: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.8-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.3c-1.3 0-2.5-.6-3.3-1.7l-.5-.7"/><path d="m18 14 4 4-4 4"/></svg>`,
};
let playMode = 'list';

function renderModeBtn() {
  const icon = ICON_MODE[playMode], label = MODE_LABEL[playMode];
  $('#modeBtn').innerHTML = icon; $('#modeBtn').title = label;
  $('#cmModeBtn').innerHTML = icon; $('#cmModeBtn').title = label;
}

function cycleMode() {
  playMode = MODE_ORDER[(MODE_ORDER.indexOf(playMode) + 1) % MODE_ORDER.length];
  renderModeBtn();
  toast(MODE_LABEL[playMode]);
  fetch('/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ play_mode: playMode })
  }).catch(() => {});
}
$('#modeBtn').onclick = cycleMode;
$('#cmModeBtn').onclick = cycleMode;

function loadSettings() {
  fetch('/api/settings').then(r => r.json()).then(s => {
    if (s && MODE_ORDER.includes(s.play_mode)) playMode = s.play_mode;
    renderModeBtn();
  }).catch(renderModeBtn);
}

function onEnded() {
  if (!queue.length) return;
  if (playMode === 'one') { audio.currentTime = 0; audio.play().catch(() => {}); return; }
  if (playMode === 'shuffle' && queue.length > 1) {
    const i = queue.indexOf(currentToken);
    let n = i;
    while (n === i) n = Math.floor(Math.random() * queue.length);
    play(queue[n]);
    return;
  }
  const i = queue.indexOf(currentToken);
  const next = queue[i + 1] !== undefined ? queue[i + 1] : queue[0];   // 列表循环：尾首相接
  if (next) play(next);
}

$('#playBtn').onclick = () => {
  if (!currentToken) { if (queue.length) play(queue[0]); return; }
  if (audio.paused) { if (audioCtx?.state === 'suspended') audioCtx.resume(); audio.play(); }
  else audio.pause();
};
$('#prevBtn').onclick = () => step(-1);
$('#nextBtn').onclick = () => step(1);

/* 海报页控制条（QQ 音乐式） */
let lastVol = 0.75;
function setVolUI(v) {
  $('#volFill').style.width = (v * 100) + '%';
  $('#cmVolFill').style.width = (v * 100) + '%';
  $('#cmMuteBtn').innerHTML = v === 0 ? ICON_MUTE : ICON_VOL;
}
$('#cmPlayBtn').onclick = () => {
  if (!currentToken) return;
  if (audio.paused) { if (audioCtx?.state === 'suspended') audioCtx.resume(); audio.play(); }
  else audio.pause();
};
$('#cmPrevBtn').onclick = () => step(-1);
$('#cmNextBtn').onclick = () => step(1);
$('#cmMuteBtn').onclick = () => {
  setVolume(vol > 0 ? 0 : (lastVol || 0.75));
};
audio.addEventListener('ended', onEnded);
audio.addEventListener('play', () => syncPlayIcon(true));
audio.addEventListener('pause', () => syncPlayIcon(false));

function syncPlayIcon(playing) {
  $('.ic-play').style.display = playing ? 'none' : 'block';
  $('.ic-pause').style.display = playing ? 'block' : 'none';
  $('.ic-pause').toggleAttribute('hidden', !playing);
  $('#coverModal').classList.toggle('playing', !!playing);
  document.body.classList.toggle('audio-playing', !!playing);
  $('#cmPlayBtn').innerHTML = playing ? ICON_PAUSE_BIG : ICON_PLAY_BIG;
  syncRowPlayIcons(playing);
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'; } catch {}
  }
}

/* macOS 顶部栏“正在播放”：MediaSession 元数据 + 控制动作 */
function updateMediaSession(token) {
  if (!('mediaSession' in navigator)) return;
  const t = tracks.get(token);
  if (!t) return;
  try {
    const artwork = [{ src: '/static/logo.jpg', sizes: '512x512', type: 'image/jpeg' }];
    if (t.cover_url) artwork.unshift({ src: `/api/cover/${token}`, sizes: '512x512', type: 'image/jpeg' });
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.song_name || '', artist: t.singers || '', album: t.album || '', artwork,
    });
  } catch {}
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  try {
    ms.setActionHandler('play', () => { if (audioCtx?.state === 'suspended') audioCtx.resume(); audio.play().catch(() => {}); });
    ms.setActionHandler('pause', () => audio.pause());
    ms.setActionHandler('previoustrack', () => step(-1));
    ms.setActionHandler('nexttrack', () => step(1));
  } catch {}
}

/* 结果行的播放按钮：当前曲目播放中显示暂停图标 */
function syncRowPlayIcons(playing) {
  document.querySelectorAll('.row[data-token] .a-play').forEach(btn => {
    const token = btn.closest('.row').dataset.token;
    const active = token === currentToken && playing !== false;
    btn.innerHTML = active ? ICON_PAUSE : ICON_PLAY;
    btn.title = active ? '暂停' : '播放';
  });
}

/* time + seek */
audio.addEventListener('loadedmetadata', () => {
  $('#durTime').textContent = fmt(audio.duration);
  $('#cmDurTime').textContent = fmt(audio.duration);
});
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0, c = audio.currentTime || 0;
  $('#curTime').textContent = fmt(c);
  $('#cmCurTime').textContent = fmt(c);
  const p = d ? (c / d) * 100 : 0;
  $('#seekFill').style.width = p + '%';
  $('#seekKnob').style.left = p + '%';
  $('#cmSeekFill').style.width = p + '%';
  $('#cmSeekKnob').style.left = p + '%';
  syncLyric(c);
});
function fmt(s) { if (!isFinite(s)) return '0:00'; s = Math.floor(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

dragControl($('#seekTrack'), (ratio) => { if (audio.duration) audio.currentTime = ratio * audio.duration; });
dragControl($('#cmSeekTrack'), (ratio) => { if (audio.duration) audio.currentTime = ratio * audio.duration; });
const volFill = $('#volFill');
dragControl($('#volTrack'), setVolume);
dragControl($('#cmVolTrack'), setVolume);

function dragControl(track, onSet) {
  const handle = (e) => {
    const rect = track.getBoundingClientRect();
    const x = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
    onSet(Math.min(1, Math.max(0, x / rect.width)));
  };
  let dragging = false;
  const down = (e) => { dragging = true; handle(e); e.preventDefault(); };
  track.addEventListener('mousedown', down);
  track.addEventListener('touchstart', down, { passive: false });
  window.addEventListener('mousemove', (e) => dragging && handle(e));
  window.addEventListener('touchmove', (e) => dragging && handle(e), { passive: false });
  window.addEventListener('mouseup', () => dragging = false);
  window.addEventListener('touchend', () => dragging = false);
}

/* visualizer */
function drawViz() {
  const canvas = $('#viz'), ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.width = 220 * dpr, H = canvas.height = 44 * dpr;
  const render = () => {
    vizRAF = requestAnimationFrame(render);
    ctx.clearRect(0, 0, W, H);
    const bars = 40;
    let data;
    if (analyser && !audio.paused) { analyser.getByteFrequencyData(vizData); data = vizData; }
    const grad = ctx.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, '#FFB46B'); grad.addColorStop(1, '#FF6B9D');
    ctx.fillStyle = grad;
    const gap = 2 * dpr, bw = (W - gap * (bars - 1)) / bars;
    for (let i = 0; i < bars; i++) {
      let v;
      if (data) { v = (data[Math.floor(i * data.length / bars)] / 255); }
      else { v = 0.06 + 0.04 * Math.abs(Math.sin(Date.now() / 600 + i)); }
      const bh = Math.max(2 * dpr, v * H);
      const x = i * (bw + gap), y = (H - bh) / 2;
      const r = Math.min(bw / 2, 2 * dpr);
      roundRect(ctx, x, y, bw, bh, r); ctx.fill();
    }
  };
  render();
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ------------------------------------------------------------------ */
/* lyrics (synced LRC)                                                 */
/* ------------------------------------------------------------------ */
let lyricLines = [];   // {t, text}
let lyricActive = -1;

async function loadLyrics(token) {
  lyricLines = []; lyricActive = -1;
  const scroll = $('#lyricsScroll');
  scroll.innerHTML = '<div class="empty">加载歌词…</div>';
  try {
    const { lyric } = await fetch(`/api/lyric/${token}`).then(r => r.json());
    lyricLines = parseLRC(lyric);
    if ($('#coverModal').hidden === false) renderCmLyrics();   // 大图页同步刷新歌词
    if (!lyricLines.length) { scroll.innerHTML = '<div class="empty">暂无歌词</div>'; return; }
    scroll.innerHTML = '';
    lyricLines.forEach((l, i) => {
      const d = document.createElement('div');
      d.className = 'lr'; d.dataset.i = i; d.textContent = l.text;
      d.onclick = () => { if (audio.duration) audio.currentTime = l.t; };
      scroll.appendChild(d);
    });
  } catch { scroll.innerHTML = '<div class="empty">暂无歌词</div>'; }
}
function parseLRC(text) {
  if (!text) return [];
  const out = [];
  for (const line of text.split('\n')) {
    const times = [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    const content = line.replace(/\[[^\]]*\]/g, '').trim();
    if (!content) continue;
    for (const m of times) {
      const t = (+m[1]) * 60 + (+m[2]) + (m[3] ? (+('0.' + m[3])) : 0);
      out.push({ t, text: content });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}
function syncLyric(c) {
  if (!lyricLines.length) return;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= c + 0.2) idx = i; else break; }
  if (idx === lyricActive) return;
  lyricActive = idx;
  syncCmLyric(idx);
  const scroll = $('#lyricsScroll');
  scroll.querySelectorAll('.lr.active').forEach(e => e.classList.remove('active'));
  const el = scroll.querySelector(`.lr[data-i="${idx}"]`);
  if (el) {
    el.classList.add('active');
    if ($('#lyricsPanel').classList.contains('open')) {
      const top = el.offsetTop - scroll.clientHeight / 2 + el.clientHeight / 2;
      scroll.scrollTo({ top, behavior: 'smooth' });
    }
  }
}
/* ------------------------------------------------------------------ */
/* cover mode（封面大图 + 毛玻璃歌词）                                   */
/* ------------------------------------------------------------------ */
let cmToken = null;

function openCoverModal(token) {
  const t = tracks.get(token);
  if (!t) return;
  cmToken = token;
  const modal = $('#coverModal');
  modal.hidden = false;
  modal.classList.toggle('playing', !audio.paused);

  const disc = $('#cmDisc');
  disc.querySelectorAll('img').forEach(i => i.remove());
  if (t.cover_url) {
    const img = document.createElement('img');
    img.src = `/api/cover/${token}`;
    disc.appendChild(img);
    $('#cmBg').src = `/api/cover/${token}`;
    $('#cmBg').style.display = 'block';
  } else {
    $('#cmBg').style.display = 'none';
  }
  $('#cmTitle').textContent = t.song_name;
  $('#cmArtist').textContent = t.singers;
  renderCmLyrics();
}

function closeCoverModal() {
  $('#coverModal').hidden = true;
  cmToken = null;
}

function renderCmLyrics() {
  const box = $('#cmLyrics');
  box.innerHTML = '';
  if (cmToken !== currentToken || !lyricLines.length) {
    box.className = 'cm-lyrics empty';
    box.innerHTML = '<div class="cl-none">暂无歌词</div>';
    return;
  }
  box.className = 'cm-lyrics';
  lyricLines.forEach((l, i) => {
    const d = document.createElement('div');
    d.className = 'cl'; d.dataset.i = i; d.textContent = l.text;
    d.onclick = () => { if (audio.duration) audio.currentTime = l.t; };
    box.appendChild(d);
  });
  if (lyricActive >= 0) {
    const el = box.querySelector(`.cl[data-i="${lyricActive}"]`);
    if (el) { el.classList.add('active'); scrollCm(el); }
  }
}

function scrollCm(el) {
  const box = $('#cmLyrics');
  box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2, behavior: 'smooth' });
}

function syncCmLyric(idx) {
  if (cmToken === null || cmToken !== currentToken) return;
  const box = $('#cmLyrics');
  box.querySelectorAll('.cl.active').forEach(e => e.classList.remove('active'));
  const el = box.querySelector(`.cl[data-i="${idx}"]`);
  if (el) { el.classList.add('active'); scrollCm(el); }
}

$('#cmClose').onclick = closeCoverModal;
$('#coverModal').addEventListener('click', (e) => {
  if (e.target.id === 'coverModal' || e.target.id === 'cmBg' || e.target.className === 'cm-shade') closeCoverModal();
});
/* 播放栏封面：委托监听，避免 innerHTML 重建后失效 */
$('#player').addEventListener('click', (e) => {
  if (e.target.closest('#npCover') && currentToken) openCoverModal(currentToken);
});

$('#lyricsToggle').onclick = () => {
  const p = $('#lyricsPanel');
  p.classList.toggle('open');
  $('#lyricsToggle').classList.toggle('on', p.classList.contains('open'));
  if (p.classList.contains('open')) $('#dlDrawer').classList.remove('open');
};
$('#lyricsClose').onclick = () => { $('#lyricsPanel').classList.remove('open'); $('#lyricsToggle').classList.remove('on'); };

/* ------------------------------------------------------------------ */
/* downloads                                                           */
/* ------------------------------------------------------------------ */
let dlCount = 0;
const fab = document.createElement('button');
fab.className = 'dl-fab'; fab.title = '下载列表';
fab.innerHTML = `${ICON_DL}<span>下载管理</span><span class="badge">0</span>`;
fab.onclick = () => {
  $('#dlDrawer').classList.toggle('open');
  $('#lyricsPanel').classList.remove('open');
  if ($('#dlDrawer').classList.contains('open')) refreshCacheFoot();
};
$('#sidebar').appendChild(fab);
$('#dlClose').onclick = () => $('#dlDrawer').classList.remove('open');

async function startDownload(token, btn) {
  const t = tracks.get(token);
  if (!t) return;
  if (btn) btn.classList.add('busy');
  try {
    const res = await fetch('/api/download', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    }).then(r => r.json());
    if (res.error) { toast(res.error); if (btn) btn.classList.remove('busy'); return; }
    const item = addDlItem(t);
    trackDownload(res.download_id, item, btn);
  } catch {
    toast('下载启动失败'); if (btn) btn.classList.remove('busy');
  }
}

function addDlItem(t) {
  const list = $('#dlList');
  const empty = list.querySelector('.dl-empty'); if (empty) empty.remove();
  const li = document.createElement('li');
  li.className = 'dl-item';
  li.innerHTML = `
    <div class="dl-name">${esc(t.song_name)} · ${esc(t.singers)}</div>
    <div class="dl-bar"><i></i></div>
    <div class="dl-stat"><span class="prog">准备中…</span><span class="s"></span></div>`;
  list.prepend(li);
  dlCount++; fab.classList.add('has'); fab.querySelector('.badge').textContent = dlCount;
  return li;
}

function trackDownload(id, item, btn) {
  const es = new EventSource(`/api/download/${id}/progress`);
  es.addEventListener('progress', (ev) => {
    const d = JSON.parse(ev.data);
    const bar = item.querySelector('.dl-bar i');
    const prog = item.querySelector('.prog');
    const s = item.querySelector('.s');
    if (d.status === 'error') {
      item.classList.add('error'); prog.textContent = '失败';
      s.textContent = (d.message || '').slice(0, 24);
      es.close(); if (btn) btn.classList.remove('busy'); return;
    }
    const total = d.total || 0, done = d.downloaded || 0;
    const pct = total ? Math.min(100, done / total * 100) : 0;
    bar.style.width = (total ? pct : 8) + '%';
    prog.textContent = mb(done) + (total ? ' / ' + mb(total) : '');
    if (d.status === 'downloading' && d.speed) s.textContent = mb(d.speed) + '/s';
    if (d.status === 'done') {
      item.classList.add('done');
      bar.style.width = '100%';
      prog.textContent = mb(d.total || done);
      s.textContent = '完成';
      const a = document.createElement('a');
      a.className = 'dl-save'; a.href = `/api/file/${id}`; a.textContent = '↓ 保存到本地';
      a.setAttribute('download', '');
      item.appendChild(a);
      es.close(); if (btn) btn.classList.remove('busy');
      toast('下载完成：' + (d.name || ''));
    }
  });
  es.onerror = () => { es.close(); if (btn) btn.classList.remove('busy'); };
}
function mb(b) { return (b / 1048576).toFixed(1) + 'MB'; }

/* 播放缓存（听过的歌落盘，下次不走网络）：下载面板底部显示用量 + 清空 */
function renderCacheFoot(info) {
  const el = $('#dlFoot');
  if (!info) { el.innerHTML = ''; return; }
  const sizeText = info.bytes >= 1073741824
    ? (info.bytes / 1073741824).toFixed(2) + 'GB' : mb(info.bytes);
  el.innerHTML = `<span class="cache-txt">播放缓存 ${info.count} 首 · ${sizeText}</span>` +
    (info.count ? '<button type="button" class="cache-clear">清空缓存</button>' : '');
  const btn = el.querySelector('.cache-clear');
  if (btn) btn.onclick = async () => {
    btn.disabled = true;
    const r = await fetch('/api/cache/clear', { method: 'POST' }).then(x => x.json()).catch(() => null);
    if (r && r.ok) { toast(`已释放 ${mb(r.freed || 0)}`); refreshCacheFoot(); }
    else { btn.disabled = false; toast('清空失败'); }
  };
}
function refreshCacheFoot() {
  fetch('/api/cache').then(r => r.json()).then(renderCacheFoot).catch(() => renderCacheFoot(null));
}

/* ------------------------------------------------------------------ */
/* misc                                                                */
/* ------------------------------------------------------------------ */
let toastTimer = null;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#coverModal').hidden) { closeCoverModal(); return; }
  if (e.target.tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); $('#playBtn').click(); }
  if (e.code === 'ArrowRight' && e.altKey) step(1);
  if (e.code === 'ArrowLeft' && e.altKey) step(-1);
});

/* macOS 菜单栏入口（gui.py evaluate_js 调用） */
window.menuToggle = () => $('#playBtn').click();
window.menuStep = (n) => step(n);

syncPlayIcon(false);   // 初始化：只显示播放图标
setVolume(vol);
loadSettings();
loadSources();
loadHistory();
loadFavorites();
