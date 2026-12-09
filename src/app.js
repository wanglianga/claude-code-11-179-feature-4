// 街区派送工作台（179-4：临时绕行 + 围挡演练）
// ---------------------------------------------------------------------------
// 父任务（179）修复要点全部保留：
//  1) 地图分区完全按需加载；查询只取 /lookup 编码，用内置公开入口目录同步渲染，
//     不等待任何地图（首条指引 ≤350ms，指引前地图响应 0）。
//  2) 查询代次令牌：只有最新代次允许落地，晚到响应只计数丢弃（槐巷不闪回柳巷）。
//  3) 签收把“真实地点”等字段 POST /sync 入站点台账；换牌复查只读比对、不改写。
// 本题（179-4）新增：
//  4) 临时绕行：柳巷 38 号主门 E1 围挡期间可改走侧门 S（多走 80 米）。路况只决定
//     “这次可走的入口”，不改写门牌归属，也不改写已签收件的真实地点。
//  5) 可拖动绕行街图：E1 / S 为可签入口，N1 为观察对象（选中保持，仅随手势移动），
//     北 / 南两条查看路线常显可点。
//  6) 演练播放器：按 atMs 回放 80 条路况通知；rev 单调生效（迟到旧版本丢弃）、
//     同状态幂等合并（不触发地图更新）；两门均关闭时实际签收尝试被拒；
//     记录地图实际更新次数、浏览器帧间隔、关键通知到指引/资格变化的实际延迟。
// 同时保留附件的全部 DOM 钩子：#old/#new/#huai/#unknown/#reused/#map/
// #adjacent/#sign、#result、#mapview、#geo、#receipt，以及 /lookup 裸字符串
// 协议与 /sync、/journal 接口，可直接配合题目 lab.py 使用。

const $ = (id) => document.getElementById(id);

// --- 站点公开入口目录（只含入口级指引，与 server/domain.py 保持一致） -------
const DIRECTORY = {
  E1: {
    code: 'E1', label: '柳巷 38 号 E1', short: '柳巷38', street: '柳巷', number: '38', map: 'e1',
    marker: 'E1 柳巷38',
    guide: '柳巷 38 号，入口 E1：街口转入柳巷前行约 120 米，门楣为 38 号牌的院门。',
    realLocation: '柳巷 38 号 E1（原柳巷旧 12 号入口，换牌后位置未变）',
  },
  E2: {
    code: 'E2', label: '柳巷 12 号 E2', short: '柳巷12', street: '柳巷', number: '12', map: 'e1',
    marker: 'E2 柳巷12',
    guide: '柳巷 12 号，入口 E2：旧号 12 重新分配后的现入口，位于柳巷中段。',
    realLocation: '柳巷 12 号 E2（2025-06 旧号重新分配后的入口）',
  },
  H1: {
    code: 'H1', label: '槐巷 12 号 H1', short: '槐巷12', street: '槐巷', number: '12', map: 'h1',
    marker: 'H1 槐巷12',
    guide: '槐巷 12 号，入口 H1：转入槐巷后第二处院门，门楣 12 号牌。',
    realLocation: '槐巷 12 号 H1',
  },
  N1: {
    code: 'N1', label: '相邻入口 N1', short: '相邻', street: '柳巷·槐巷街口', number: null, map: 'next',
    marker: 'N1 相邻',
    guide: '相邻入口 N1：与当前入口相邻，巷内步行可互通。',
    realLocation: '相邻入口 N1',
  },
  S: {
    code: 'S', label: '柳巷 38 号 侧门 S', short: '侧门S', street: '柳巷', number: '38', map: 'e1',
    marker: 'S 侧门',
    guide: '侧门 S：柳巷 38 号围挡期间的临时通行入口，较主门 E1 多走 80 米。',
    realLocation: '柳巷 38 号 侧门 S（围挡临时绕行入口，较 E1 多走 80 米）',
  },
};

// --- 五个试件（与 /lookup?kind= 的五种 kind 一一对应；日期约束见题面） -----
const SAMPLES = {
  old: {
    kind: 'old', orderId: 'PKG-LX-OLD-01', title: '柳巷旧单',
    printedAddress: '柳巷 12 号（旧门牌）', issueDate: '2024-03-12', expect: 'E1',
    basis: '签发日期 2024-03-12，在换牌与旧号重分配之前：当时柳巷 12 号即 E1；该入口后改挂 38 号牌且 E1 未变。按签发当时归属辨认 → E1（现柳巷 38 号）。',
  },
  new: {
    kind: 'new', orderId: 'PKG-LX-NEW-02', title: '柳巷现址',
    printedAddress: '柳巷 38 号', issueDate: '2025-11-08', expect: 'E1',
    basis: '签发日期 2025-11-08；面单为换牌后的现址柳巷 38 号，对应入口 E1。',
  },
  huai: {
    kind: 'huai', orderId: 'PKG-HX-OLD-03', title: '槐巷旧单',
    printedAddress: '槐巷 12 号', issueDate: '2024-05-20', expect: 'H1',
    basis: '签发日期 2024-05-20；槐巷 12 号门牌从未变更，始终通往 H1。',
  },
  unknown: {
    kind: 'unknown', orderId: 'PKG-UNKNOWN-04', title: '日期不明单',
    printedAddress: '12 号（街名与签发日期均缺失）', issueDate: null, expect: '待核',
    basis: '缺签发日期，且“12 号”在两处都说得通：柳巷旧 12 号历史归 E1（今 38 号）、旧号重分配后归 E2；槐巷 12 号归 H1。按规则须待核，不得直接指引。',
    candidates: ['E1', 'E2', 'H1'],
  },
  reused: {
    kind: 'reused', orderId: 'PKG-LX-REUSE-05', title: '旧号重新分配单',
    printedAddress: '柳巷 12 号（旧号新用）', issueDate: '2026-09-02', expect: 'E2',
    basis: '签发日期 2026-09-02，晚于 2025-06 旧号重分配：此时柳巷 12 号按当时归属辨认 → E2。',
  },
};

const PLATE_TIMELINE = [
  { date: '2024-09-01', detail: '柳巷旧 12 号换牌为 38 号；原入口 E1 位置与归属不变。' },
  { date: '2025-06-01', detail: '旧号“12”重新分配给入口 E2；此后柳巷 12 号 = E2。' },
];
const CURRENT_PLATES = [
  { street: '柳巷', number: '38', code: 'E1', label: '柳巷 38 号 E1' },
  { street: '柳巷', number: '12', code: 'E2', label: '柳巷 12 号 E2' },
  { street: '槐巷', number: '12', code: 'H1', label: '槐巷 12 号 H1' },
];

// --- 临时绕行：路况状态机（与 domain.py 同构；只决定本次可走的入口） ---------
const ROAD_ENTRY_EFFECT = { S: 'S', closed: null, E1: 'E1' };
const ROAD_ENTRY_TEXT = {
  S: '围挡施工：主门 E1 临时关闭，请改走侧门 S（较 E1 多走 80 米）。',
  closed: '侧门暂停：主门 E1 与侧门 S 均关闭，本次不可签收。',
  E1: '主门 E1 已恢复通行，临时绕行结束。',
};
const DETOUR_OF = { S: 'E1' };

const road = {
  state: { rev: 0, entry: 'S' },   // 演练初始路况：围挡进行中（对应通知 rev 0）
  events: { received: 0, applied: 0, coalesced: 0, stale: 0 },
  arrivals: [],            // 每条通知的到达时刻（performance.now）
  firstArrival: null,
  lastArrival: null,
  playing: false,
  keyLatencies: {},        // closed / restored -> {arrival, guidanceMs, signMs}
  signAttempts: [],        // 签收尝试（含被拒）留痕
  mapUpdatesInWindow: null,
};

function applyRoadEvent(ev) {
  const rev = Number(ev.rev);
  const entry = ev.entry;
  if (!(entry in ROAD_ENTRY_EFFECT)) return 'stale';
  if (rev < road.state.rev) return 'stale';                    // 迟到旧版本：丢弃
  if (rev === road.state.rev && entry === road.state.entry) return 'coalesced';
  const changed = ROAD_ENTRY_EFFECT[entry] !== ROAD_ENTRY_EFFECT[road.state.entry];
  road.state = { rev, entry };
  return changed ? 'applied' : 'coalesced';
}

function effectiveEntrance(resolvedCode) {
  if (resolvedCode !== 'E1') return resolvedCode;   // 绕行只覆盖柳巷 38 号围挡
  return ROAD_ENTRY_EFFECT[road.state.entry];
}

// --- 绕行街图（可拖动）运行态 ------------------------------------------------
const dmap = {
  data: null,              // /road-map.json：points/routes/extraDistanceMeters
  pan: { x: 0, y: 0 },     // 逻辑单位平移（仅随拖动手势变化）
  paints: 0,
  paintLog: [],            // 每次实际绘制的时间戳（“地图实际更新”计数口径）
  selected: null,          // 观察对象（'N1'）
  n1Moves: [],             // N1 标记屏幕位置变化日志（应只随拖动手势产生）
  highlighted: null,       // 被强调查看的路线 'north' | 'south'
};
const VIEW = { w: 200, h: 150 };            // road-map.json 的逻辑坐标空间
const PAN_LIMIT = { x: 60, y: 40 };
const frames = { sampling: false, max: 0, gaps: 0 };

// --- 运行态与核验计量（父任务口径保留） ---------------------------------------
const net = { mapResponses: 0, mapEvents: [] };
const metrics = {
  firstQuery: null,   // {waitMs, delta, total, code}
  openMap: null,      // {waitMs, delta, total, partition}
  adjacent: null,     // {waitMs, delta, total, partition}
  staleDropped: 0,
  queryCount: 0,
};
let queryEpoch = 0;        // 查询代次：只允许最新一次查询落地
let mapEpoch = 0;          // 街图代次：防止快速切换分区时旧图覆盖新图
let current = null;        // 当前已落地的指引
const receipts = new Map(); // orderId -> 签收行（本地凭证缓存）

// 供 Playwright 验证脚本读取的权威页面内指标
window.__delivery = {
  version: '179.4.0',
  getMetrics() {
    return {
      metrics: JSON.parse(JSON.stringify(metrics)),
      mapResponses: net.mapResponses,
      mapEvents: net.mapEvents.map((e) => ({ ...e })),
      queryEpoch,
      current: current
        ? { orderId: current.sample.orderId, kind: current.sample.kind, code: current.code,
            pending: current.pending, latencyMs: Math.round(current.latencyMs),
            effective: effectiveEntrance(current.code) }
        : null,
      receipts: [...receipts.values()],
      road: {
        state: { ...road.state },
        events: { ...road.events },
        arrivals: [...road.arrivals],
        firstArrival: road.firstArrival,
        lastArrival: road.lastArrival,
        playing: road.playing,
        keyLatencies: JSON.parse(JSON.stringify(road.keyLatencies)),
        signAttempts: road.signAttempts.map((a) => ({ ...a })),
        mapUpdatesInWindow: road.mapUpdatesInWindow,
        frameMaxGapMs: Math.round(frames.max * 10) / 10,
        paintLog: [...dmap.paintLog],
        pan: { ...dmap.pan },
        n1: { selected: dmap.selected, moves: dmap.n1Moves.map((m) => ({ ...m })) },
        routes: dmap.data ? Object.keys(dmap.data.routes) : [],
        highlighted: dmap.highlighted,
        extraDistanceM: dmap.data ? dmap.data.extraDistanceMeters : null,
      },
    };
  },
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function renderMetrics() {
  const set = (id, v) => { $(id).textContent = v; };
  const f = metrics.firstQuery, m = metrics.openMap, a = metrics.adjacent;
  set('m-first-wait', f ? f.waitMs : '—');
  set('m-first-delta', f ? f.delta : '—');
  set('m-first-total', f ? f.total : '0');
  set('m-map-wait', m ? m.waitMs : '—');
  set('m-map-delta', m ? m.delta : '—');
  set('m-map-total', m ? m.total : '0');
  set('m-adj-wait', a ? a.waitMs : '—');
  set('m-adj-delta', a ? a.delta : '—');
  set('m-adj-total', a ? a.total : '0');
  $('metrics-note').textContent =
    '考核口径：冷开 390×844 Chromium，仅查有日期的柳巷旧单时，确认查询后首条可用指引须 ≤ 350ms，' +
    '且指引出现前 /map-*.json 响应数为 0。' +
    (metrics.staleDropped ? ` 已拦截 ${metrics.staleDropped} 次晚到旧响应（代次守卫生效）。` : '');
}

function renderDrillMetrics() {
  const ev = road.events;
  $('d-events').textContent = ev.received
    ? `${ev.received} 条（应用 ${ev.applied} · 合并 ${ev.coalesced} · 丢弃 ${ev.stale}）` : '—';
  $('d-updates').textContent = road.mapUpdatesInWindow == null ? '—' : `${road.mapUpdatesInWindow} 次`;
  $('d-framegap').textContent = frames.max ? `${frames.max.toFixed(1)} ms` : '—';
  const fmt = (k) => {
    const v = road.keyLatencies[k];
    return v ? `指引 ${v.guidanceMs.toFixed(1)} ms / 资格 ${v.signMs.toFixed(1)} ms` : '—';
  };
  $('d-key-closed').textContent = fmt('closed');
  $('d-key-restored').textContent = fmt('restored');
}

// --- 查询：即时指引，不等待地图 ---------------------------------------------
function setQueryStatus(msg, cls = '') {
  const el = $('query-status');
  el.textContent = msg || '';
  el.className = 'query-status' + (cls ? ' ' + cls : '');
}

async function queryKind(kind) {
  const sample = SAMPLES[kind];
  if (!sample) return;
  const epoch = ++queryEpoch;
  metrics.queryCount += 1;
  const t0 = performance.now();
  setQueryStatus(`正在确认查询：${sample.title}…`);

  let code;
  try {
    // 附件实验室协议：GET /lookup?kind=... 返回裸 JSON 字符串；old 服务端延迟 200ms。
    const resp = await fetch(`/lookup?kind=${encodeURIComponent(kind)}`, { cache: 'no-store' });
    code = await resp.json();
  } catch (err) {
    if (epoch === queryEpoch) setQueryStatus('查询请求失败，请检查演示服务器后重试。', 'err');
    return;
  }
  const latencyMs = performance.now() - t0;

  // 关键修复：非最新代次的响应（典型：柳巷 old 慢响应晚于槐巷 huai 快响应）
  // 一律丢弃，绝不写入 #result / current，杜绝“槐巷结果闪回柳巷”。
  if (epoch !== queryEpoch) {
    metrics.staleDropped += 1;
    renderMetrics();
    return;
  }

  const pending = code === '待核' || sample.issueDate === null;
  const entry = pending ? null : DIRECTORY[code] || null;
  current = { sample, code: pending ? null : code, pending, entry, latencyMs };

  renderGuidance(current);
  setQueryStatus('');

  // 首查考核行：页面会话内第一次“柳巷旧单（有日期）”查询
  if (kind === 'old' && !metrics.firstQuery) {
    const total = net.mapResponses;
    metrics.firstQuery = { waitMs: Math.round(latencyMs), delta: total, total, code: code };
  }
  renderMetrics();
  updateSignButton();
}

function detourLineText() {
  const v = road.state.rev;
  if (road.state.entry === 'closed') {
    return `路况 v${v} · 侧门暂停：E1 与 S 均关闭，本次不可签收；门牌归属 E1 不变。`;
  }
  if (road.state.entry === 'S') {
    return `路况 v${v} · 围挡绕行：本次请走侧门 S（较 E1 多走 80 米）；门牌归属 E1 不变。`;
  }
  return `路况 v${v} · 主门 E1 已恢复：本次走 E1；临时绕行结束。`;
}

function renderGuidance(cur) {
  const out = $('result');
  if (cur.pending) {
    const chips = cur.sample.candidates
      .map((c) => `<span class="chip" data-code="${c}">${esc(DIRECTORY[c].label)}</span>`).join('');
    out.innerHTML = `
      <div class="guide-card review" data-status="review" data-code="pending">
        <div class="guide-head">
          <span class="code-badge warn">待核</span>
          <strong>${esc(cur.sample.title)}</strong>
          <span class="pill pill-warn">须站点待核</span>
        </div>
        <p class="guide-addr">面单：${esc(cur.sample.printedAddress)} ｜ 签发日期：${cur.sample.issueDate ? esc(cur.sample.issueDate) : '缺失'}</p>
        <p class="guide-basis">${esc(cur.sample.basis)}</p>
        <div class="candidates" aria-label="候选入口">${chips}</div>
        <p class="guide-meta">确认查询 → 待核结论 ${cur.latencyMs.toFixed(0)} ms ｜ 指引出现前地图响应 ${net.mapResponses} 次</p>
        <button id="submit-review" class="btn-warn" type="button">提交站点待核</button>
      </div>`;
    $('submit-review').addEventListener('click', submitReview);
    return;
  }
  const e = cur.entry;
  const isE1 = e.code === 'E1';
  const eff = effectiveEntrance(e.code);
  const detourCls = road.state.entry === 'closed' ? 'closed' : road.state.entry === 'E1' ? 'open' : '';
  out.innerHTML = `
    <div class="guide-card ok" data-status="guidance" data-code="${esc(e.code)}"
         data-effective="${esc(eff == null ? 'none' : eff)}">
      <div class="guide-head">
        <span class="code-badge">${esc(e.code)}</span>
        <strong>${esc(e.label)}</strong>
        <span class="pill pill-ok">首个可用指引</span>
      </div>
      <p class="guide-text">${esc(e.guide)}</p>
      <p class="guide-basis">归属辨认：${esc(cur.sample.basis)}</p>
      <p class="guide-addr">试件 ${esc(cur.sample.orderId)} ｜ 面单「${esc(cur.sample.printedAddress)}」｜ 签发 ${esc(cur.sample.issueDate || '—')}</p>
      ${isE1 ? `<p class="detour-line ${detourCls}" id="detour-line">${esc(detourLineText())}</p>` : ''}
      <p class="guide-meta">确认查询 → 指引渲染 ${cur.latencyMs.toFixed(0)} ms ｜ 指引出现前地图响应 ${net.mapResponses} 次</p>
    </div>`;
}

// --- 街图：按需加载分区 + canvas 道路 + 可点开的入口标记（父任务保留） --------
async function fetchMapPartition(partition) {
  const url = `/map-${partition}.json`;
  const t0 = performance.now();
  const resp = await fetch(url, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`map ${partition} HTTP ${resp.status}`);
  const data = await resp.json();
  const ms = performance.now() - t0;
  net.mapResponses += 1; // 一次 /map-*.json 响应计一次地图响应
  net.mapEvents.push({ partition, ms: Math.round(ms), at: Math.round(performance.now()) });
  return { data, ms };
}

async function openMap(partition, stepKey) {
  const p = partition || (current && !current.pending && current.entry ? current.entry.map : 'e1');
  const epoch = ++mapEpoch;
  const before = net.mapResponses;
  $('mapview').innerHTML = `<div class="map-loading">街图分区 /map-${esc(p)}.json 加载中…（题目服务器对地图分区模拟 450ms 响应）</div>`;
  let data, ms;
  try {
    ({ data, ms } = await fetchMapPartition(p));
  } catch (err) {
    if (epoch === mapEpoch) $('mapview').innerHTML = `<div class="map-error">街图分区 ${esc(p)} 加载失败：${esc(err.message)}</div>`;
    return;
  }
  if (epoch !== mapEpoch) return; // 旧分区晚到，不覆盖当前街图
  renderMap(data, p, ms);
  // 与旧版行为一致：打开街图即把分区 label 同步到 #geo
  $('geo').textContent = data.label;

  const waitMs = Math.round(ms);
  const delta = net.mapResponses - before;
  if (stepKey === 'openMap' || (!metrics.openMap && stepKey !== 'adjacent')) {
    metrics.openMap = { waitMs, delta, total: net.mapResponses, partition: p };
  }
  if (stepKey === 'adjacent') {
    metrics.adjacent = { waitMs, delta, total: net.mapResponses, partition: p };
  }
  renderMetrics();
}

function markerPositions(partition) {
  // 标记位置为画布百分比坐标；与分区公开入口对应
  if (partition === 'h1') {
    return { primary: { code: 'H1', x: 50, y: 56 }, adjacent: { code: 'N1', x: 80, y: 26 } };
  }
  if (partition === 'next') {
    return { primary: { code: 'N1', x: 62, y: 40 }, adjacent: { code: 'E1', x: 26, y: 66 } };
  }
  return { primary: { code: 'E1', x: 54, y: 60 }, adjacent: { code: 'N1', x: 80, y: 24 } };
}

function renderMap(data, partition, ms) {
  const pos = markerPositions(partition);
  const primary = DIRECTORY[pos.primary.code];
  const adjacent = DIRECTORY[pos.adjacent.code];
  $('mapview').innerHTML = `
    <div class="map-card" data-partition="${esc(partition)}">
      <div class="map-head">
        <strong>${esc(data.label || primary.label)}</strong>
        <span class="map-meta">分区 ${esc(partition)} ｜ 道路记录 ${Array.isArray(data.roads) ? data.roads.length : 0} 条 ｜ 本次加载 ${Math.round(ms)} ms ｜ 累计地图响应 ${net.mapResponses}</span>
      </div>
      <div class="canvas-wrap">
        <canvas id="street-canvas" width="720" height="460" aria-label="街区道路示意图"></canvas>
        <button type="button" id="map-marker-current" class="map-marker marker-current"
                style="left:${pos.primary.x}%;top:${pos.primary.y}%" data-code="${primary.code}"
                aria-label="点开当前入口 ${esc(primary.label)}">${esc(primary.marker)}</button>
        <button type="button" id="map-marker-adjacent" class="map-marker marker-adjacent"
                style="left:${pos.adjacent.x}%;top:${pos.adjacent.y}%" data-code="${adjacent.code}"
                aria-label="点开相邻入口 ${esc(adjacent.label)}">${esc(adjacent.marker)}</button>
      </div>
      <div class="map-entrance-list">
        <button type="button" id="map-entrance-current" class="entrance-btn primary" data-code="${primary.code}">
          点开当前入口：${esc(primary.label)}
        </button>
        <button type="button" id="map-entrance-adjacent" class="entrance-btn" data-code="${adjacent.code}">
          点开相邻入口：${esc(adjacent.label)}
        </button>
      </div>
    </div>`;
  drawRoads($('street-canvas'), data, partition);

  const openDetail = (code) => showEntranceDetail(code);
  const currentBtns = [$('map-marker-current'), $('map-entrance-current')];
  const adjacentBtns = [$('map-marker-adjacent'), $('map-entrance-adjacent')];
  currentBtns.forEach((b) => b && b.addEventListener('click', () => openDetail(pos.primary.code)));
  adjacentBtns.forEach((b) => b && b.addEventListener('click', () => {
    // 在 next 分区上，“相邻”指回 E1 柳巷分区；其余分区的相邻入口是 N1（加载 next 分区）
    if (partition === 'next') {
      openMap('e1');
      showEntranceDetail('E1');
    } else {
      openMap('next', 'adjacent');
    }
  }));
}

// 把分区 roads（40 条 × 100 个 0..99 坐标序列的道路记录）绘制成示意街图
function drawRoads(canvas, data, partition) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#f4f6f9';
  ctx.fillRect(0, 0, W, H);

  const roads = Array.isArray(data.roads) ? data.roads : [];
  ctx.lineCap = 'round';
  roads.forEach((road, ri) => {
    if (!Array.isArray(road) || road.length < 2) return;
    const yBase = 26 + (ri / Math.max(1, roads.length - 1)) * (H - 52);
    ctx.beginPath();
    road.forEach((v, i) => {
      const x = 18 + (Number(v) / 99) * (W - 36);
      const y = yBase + Math.sin(i * 0.35 + ri * 0.7) * 2.2;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = ri % 5 === 0 ? '#b9c6d4' : '#d3dce6';
    ctx.lineWidth = ri % 5 === 0 ? 4 : 2.4;
    ctx.stroke();
  });

  // 几条纵向连通街
  ctx.strokeStyle = '#c4d0dd';
  ctx.lineWidth = 3.5;
  [0.24, 0.52, 0.78].forEach((fx) => {
    ctx.beginPath();
    ctx.moveTo(W * fx, 18);
    ctx.lineTo(W * fx + 14, H - 18);
    ctx.stroke();
  });

  // 街巷名
  ctx.fillStyle = 'rgba(31,78,121,.55)';
  ctx.font = '600 22px system-ui, sans-serif';
  const streetName = partition === 'h1' ? '槐 巷' : partition === 'next' ? '街 口' : '柳 巷';
  ctx.fillText(streetName, 20, 30);
  ctx.font = '13px system-ui, sans-serif';
  ctx.fillStyle = 'rgba(93,107,122,.8)';
  ctx.fillText('历史门牌地图分区（道路记录由 /map-' + partition + '.json 提供）', 20, H - 12);
}

function showEntranceDetail(code) {
  const e = DIRECTORY[code];
  if (!e) return;
  $('geo').textContent = `已点开 ${e.label}：${e.guide}`;
}

// --- 临时绕行街图：可拖动、E1/S 可签入口、N1 观察、北/南查看路线 --------------
async function initDetourMap() {
  try {
    const resp = await fetch('/road-map.json', { cache: 'no-store' });
    dmap.data = await resp.json();
  } catch (err) {
    $('observe-info').textContent = '绕行街图数据 /road-map.json 加载失败。';
    return;
  }
  paintDetourMap();
  renderRoadStatus();
}

function schedulePaint() {
  if (schedulePaint.queued || !dmap.data) return;
  schedulePaint.queued = true;
  requestAnimationFrame(() => {
    schedulePaint.queued = false;
    paintDetourMap();
  });
}

// 唯一的“地图实际更新”出口：canvas 重绘 + 标记重定位，每次调用计一次
function paintDetourMap() {
  const canvas = $('detour-canvas');
  if (!canvas || !dmap.data) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const sx = W / VIEW.w, sy = H / VIEW.h;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#eef2f6';
  ctx.fillRect(0, 0, W, H);

  ctx.setTransform(sx, 0, 0, sy, dmap.pan.x * sx, dmap.pan.y * sy);

  // 参考网格
  ctx.strokeStyle = '#dde5ec';
  ctx.lineWidth = 0.6;
  for (let gx = 0; gx <= VIEW.w; gx += 20) {
    ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, VIEW.h); ctx.stroke();
  }
  for (let gy = 0; gy <= VIEW.h; gy += 20) {
    ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(VIEW.w, gy); ctx.stroke();
  }

  // 柳巷 38 号地块（E1 主门与 S 侧门之间）
  ctx.fillStyle = 'rgba(31,78,121,.08)';
  ctx.strokeStyle = 'rgba(31,78,121,.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.rect(88, 52, 24, 96);
  ctx.fill(); ctx.stroke();
  ctx.fillStyle = 'rgba(31,78,121,.75)';
  ctx.font = '600 9px system-ui, sans-serif';
  ctx.fillText('柳巷38号', 84, 48);

  // 两条查看路线：北线（街口→E1→N1）、南线（街口→侧门 S）
  drawRoute(ctx, dmap.data.routes.south, '#1a7f4b', dmap.highlighted === 'south');
  drawRoute(ctx, dmap.data.routes.north, '#1f4e79', dmap.highlighted === 'north');

  // 入口锚点（HTML 标记按钮叠在其上）
  const pts = dmap.data.points;
  const entry = road.state.entry;
  drawAnchor(ctx, pts.E1, '#1f4e79', entry === 'E1');
  drawAnchor(ctx, pts.S, '#1a7f4b', entry === 'S');
  drawAnchor(ctx, pts.N1, '#6b46c1', false);

  // 路况覆盖：围挡/关闭可视化
  if (entry === 'S') drawBarrier(ctx, pts.E1, '#b3541e');        // 主门围挡
  if (entry === 'closed') {
    drawBarrier(ctx, pts.E1, '#b42318');
    drawBarrier(ctx, pts.S, '#b42318');
  }

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  positionMarkers();
  dmap.paints += 1;
  dmap.paintLog.push(Math.round(performance.now()));
}

function drawRoute(ctx, pts, color, highlighted) {
  if (!Array.isArray(pts) || pts.length < 2) return;
  ctx.beginPath();
  pts.forEach(([x, y], i) => { if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.strokeStyle = color;
  ctx.globalAlpha = highlighted ? 1 : 0.55;
  ctx.lineWidth = highlighted ? 4.2 : 2.4;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.globalAlpha = 1;
}

function drawAnchor(ctx, [x, y], color, active) {
  ctx.beginPath();
  ctx.arc(x, y, active ? 5 : 3.4, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.globalAlpha = active ? 1 : 0.75;
  ctx.fill();
  if (active) {
    ctx.beginPath();
    ctx.arc(x, y, 8.5, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function drawBarrier(ctx, [x, y], color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(x - 7, y - 7); ctx.lineTo(x + 7, y + 7);
  ctx.moveTo(x + 7, y - 7); ctx.lineTo(x - 7, y + 7);
  ctx.stroke();
}

// 标记重定位：只随平移手势改变屏幕位置；路况通知不改变任何标记坐标
function positionMarkers() {
  const pts = dmap.data.points;
  for (const code of ['E1', 'S', 'N1']) {
    const el = $('marker-' + code.toLowerCase());
    if (!el || !pts[code]) continue;
    const [x, y] = pts[code];
    el.style.left = ((x + dmap.pan.x) / VIEW.w * 100) + '%';
    el.style.top = ((y + dmap.pan.y) / VIEW.h * 100) + '%';
    if (code === 'N1') {
      const r = el.getBoundingClientRect();
      const mx = Math.round(r.x + r.width / 2), my = Math.round(r.y + r.height / 2);
      const last = dmap.n1Moves[dmap.n1Moves.length - 1];
      if (!last || last.x !== mx || last.y !== my) {
        dmap.n1Moves.push({ t: Math.round(performance.now()), x: mx, y: my });
      }
    }
  }
}

function initDrag() {
  const wrap = $('detour-map-wrap');
  let startX = 0, startY = 0, panStart = null, activeId = null, moved = 0;
  // 拖动手势（位移超阈值）不是点选：抑制随之而来的 click，保证
  // “N1 保持选中并仅随正常手势移动”——拖动只平移街图，不改变选中态。
  wrap.addEventListener('click', (e) => {
    if (initDrag.suppressClick) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  wrap.addEventListener('pointerdown', (e) => {
    activeId = e.pointerId;
    startX = e.clientX; startY = e.clientY;
    panStart = { ...dmap.pan };
    moved = 0;
    wrap.classList.add('dragging');
  });
  window.addEventListener('pointermove', (e) => {
    if (activeId === null || e.pointerId !== activeId || !panStart) return;
    const rect = wrap.getBoundingClientRect();
    const dx = e.clientX - startX, dy = e.clientY - startY;
    moved = Math.max(moved, Math.abs(dx) + Math.abs(dy));
    const nx = clamp(panStart.x + dx / rect.width * VIEW.w, -PAN_LIMIT.x, PAN_LIMIT.x);
    const ny = clamp(panStart.y + dy / rect.height * VIEW.h, -PAN_LIMIT.y, PAN_LIMIT.y);
    if (nx !== dmap.pan.x || ny !== dmap.pan.y) {
      dmap.pan = { x: nx, y: ny };
      schedulePaint();
    }
  });
  const end = (e) => {
    if (activeId === null || (e && e.pointerId !== activeId)) return;
    activeId = null;
    panStart = null;
    wrap.classList.remove('dragging');
    if (moved > 8) {
      initDrag.suppressClick = true;
      setTimeout(() => { initDrag.suppressClick = false; }, 80);
    }
  };
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

function selectObserve(code) {
  dmap.selected = code;
  for (const c of ['e1', 's', 'n1']) $('marker-' + c).classList.toggle('selected', c === code.toLowerCase());
  const stateTxt = { S: '围挡中可通行', closed: '已关闭', E1: '已恢复通行' }[road.state.entry];
  if (code === 'N1') {
    $('observe-info').textContent =
      '观察对象：相邻入口 N1 — 与 E1 / S 相邻，巷内步行互通（仅观察，不作为本次签收入口）。';
  } else {
    $('observe-info').textContent =
      `可签入口 ${code}（${code === 'S' ? '侧门，较 E1 多走 80 米' : '主门'}）：${DIRECTORY[code].guide}（当前 ${stateTxt}）`;
  }
}

function viewRoute(name) {
  dmap.highlighted = name;
  $('route-north').classList.toggle('active', name === 'north');
  $('route-south').classList.toggle('active', name === 'south');
  $('observe-info').textContent = name === 'north'
    ? '北线：街口 → E1（主门）→ N1 方向；用于查看主门与相邻入口 N1。'
    : `南线：街口 → 侧门 S；围挡期间实际送达路线，较 E1 多走 ${dmap.data ? dmap.data.extraDistanceMeters : 80} 米。`;
  schedulePaint();
}

// --- 路况渲染：文字指引 + 签收资格（关键通知后须 ≤180ms 实际变化） ------------
function renderRoadStatus() {
  const { rev, entry } = road.state;
  const el = $('road-status');
  el.textContent = `路况 v${rev} · ${ROAD_ENTRY_TEXT[entry]}`;
  el.dataset.entry = entry;
  const wrap = $('detour-map-wrap');
  wrap.classList.remove('road-S', 'road-closed', 'road-E1');
  wrap.classList.add('road-' + entry);
  const line = $('detour-line');
  if (line) {
    line.textContent = detourLineText();
    line.className = 'detour-line' + (entry === 'closed' ? ' closed' : entry === 'E1' ? ' open' : '');
  }
  updateSignButton();
}

// --- 演练播放器：按 atMs 回放 80 条路况通知 -----------------------------------
async function playEvents() {
  if (road.playing) return;
  let events;
  try {
    const resp = await fetch('/road-events.json', { cache: 'no-store' });
    events = await resp.json();
  } catch (err) {
    $('drill-progress').textContent = '路况通知脚本 /road-events.json 加载失败。';
    return;
  }
  road.playing = true;
  $('play-events').disabled = true;
  road.events = { received: 0, applied: 0, coalesced: 0, stale: 0 };
  road.arrivals = [];
  road.firstArrival = null;
  road.lastArrival = null;
  road.keyLatencies = {};
  road.mapUpdatesInWindow = null;
  frames.max = 0; frames.gaps = 0;
  startFrameSampler();
  const t0 = performance.now();
  events.forEach((ev) => {
    const delay = Math.max(0, t0 + Number(ev.atMs || 0) - performance.now());
    setTimeout(() => arriveEvent(ev, events.length), delay);
  });
  updateDrillProgress();
}

function arriveEvent(ev, total) {
  const now = performance.now();
  road.events.received += 1;
  road.arrivals.push(Math.round(now));
  if (road.firstArrival === null) road.firstArrival = now;
  road.lastArrival = now;

  const how = applyRoadEvent(ev);
  road.events[how] += 1;
  if (how === 'applied') {
    renderRoadStatus();   // 文字指引 + 签收资格同步落地
    schedulePaint();      // 路况变化 → 一次地图实际更新
    measureKeyLatency(ev, now);
  }
  updateDrillProgress(total);
  if (road.events.received === total) setTimeout(() => finishDrill(total), 320);
}

// 关键通知（首次进入 closed / 恢复 E1）：到文字指引与签收资格实际变化的延迟
function measureKeyLatency(ev, arrivalT) {
  const key = ev.entry === 'closed' ? 'closed' : ev.entry === 'E1' ? 'restored' : null;
  if (!key || road.keyLatencies[key]) return;
  const confirm = () => {
    const txt = $('road-status').textContent;
    const guidanceOk = key === 'closed' ? /均关闭/.test(txt) : /已恢复/.test(txt);
    const signOk = key === 'closed' ? !signEligible() : signEligible();
    if (guidanceOk && signOk) {
      const ms = Math.round((performance.now() - arrivalT) * 10) / 10;
      road.keyLatencies[key] = { arrival: Math.round(arrivalT), guidanceMs: ms, signMs: ms };
      renderDrillMetrics();
    } else if (performance.now() - arrivalT < 500) {
      requestAnimationFrame(confirm);
    }
  };
  requestAnimationFrame(confirm);
}

function startFrameSampler() {
  if (frames.sampling) return;
  frames.sampling = true;
  let last = null;
  const tick = (t) => {
    if (!frames.sampling) return;
    if (last !== null) {
      const gap = t - last;
      frames.gaps += 1;
      if (gap > frames.max) frames.max = gap;
    }
    last = t;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function finishDrill(total) {
  frames.sampling = false;
  road.playing = false;
  // 首→末条通知到达窗口内的地图实际更新次数
  const lo = road.firstArrival, hi = road.lastArrival;
  road.mapUpdatesInWindow = dmap.paintLog.filter((t) => t >= lo && t <= hi).length;
  renderDrillMetrics();
  updateDrillProgress(total);
}

function updateDrillProgress(total = 80) {
  const ev = road.events;
  const st = road.state;
  $('drill-progress').textContent = !ev.received
    ? `演练播放中：当前路况 v${st.rev}（${st.entry}）…`
    : `通知 ${ev.received}/${total} ｜ 路况 v${st.rev}（${st.entry}）｜ 应用 ${ev.applied} · 合并 ${ev.coalesced} · 丢弃 ${ev.stale}` +
      (road.mapUpdatesInWindow != null ? ` ｜ 窗口内地图更新 ${road.mapUpdatesInWindow} 次 · 最大帧间隔 ${frames.max.toFixed(1)}ms` : '');
}

// --- 签收：真实地点随 /sync 上报并在凭证中保留；路况只决定本次可走的入口 -------
function signEligible() {
  if (!current || current.pending) return false;
  if (receipts.has(current.sample.orderId)) return false;
  return effectiveEntrance(current.code) != null;
}

function updateSignButton() {
  const btn = $('sign');
  btn.classList.remove('sign-blocked');
  btn.removeAttribute('aria-disabled');
  if (!current) { btn.disabled = false; btn.textContent = '确认签收'; return; }
  if (current.pending) { btn.disabled = false; btn.textContent = '待核单不可签收'; return; }
  if (receipts.has(current.sample.orderId)) { btn.disabled = true; btn.textContent = '已签收 ✓'; return; }
  const eff = effectiveEntrance(current.code);
  if (eff == null) {
    // 两门均关闭：按钮保持可点（允许“实际尝试”），由 onSign 拒绝并留痕
    btn.disabled = false;
    btn.setAttribute('aria-disabled', 'true');
    btn.classList.add('sign-blocked');
    btn.textContent = '两门关闭 · 不可签收';
    return;
  }
  if (eff !== current.code) { btn.textContent = `确认签收（绕行${DIRECTORY[eff].short === '侧门S' ? '侧门 S' : eff}）`; return; }
  btn.textContent = current.code === 'E1' && road.state.entry === 'E1' ? '确认签收（主门 E1）' : '确认签收';
}

function receiptBlocked(message) {
  $('receipt').innerHTML = `<div class="receipt-blocked">${esc(message)}</div>`;
}

function renderReceipt(row) {
  const syncText = row.offline
    ? '本地凭证（/sync 不可达，未同步）'
    : row.syncAck
      ? `已上报站点 /sync，站点确认单号：${esc((row.syncAck || []).join(', ') || row.id)}`
      : '已写入本地凭证';
  const detourHtml = row.detour ? `
      <div class="receipt-detour" data-detour>临时绕行：${esc(row.detourReason)}（路况 v${esc(row.roadRev)}）；
        门牌归属 ${esc(row.resolvedCode)} 不变。</div>` : '';
  $('receipt').innerHTML = `
    <div class="receipt-card signed" data-order-id="${esc(row.id)}" data-code="${esc(row.code)}">
      <h3>✓ 现场签收凭证 <span class="pill pill-ok">已签收</span></h3>
      <div class="receipt-row"><span class="k">试件单号</span><span class="v">${esc(row.id)}</span></div>
      <div class="receipt-row"><span class="k">试件</span><span class="v">${esc(row.orderTitle)}（${esc(row.kind)}）</span></div>
      <div class="receipt-row"><span class="k">面单地址</span><span class="v">${esc(row.printedAddress)}</span></div>
      <div class="receipt-row"><span class="k">签发日期</span><span class="v">${esc(row.issueDate || '缺失')}</span></div>
      <div class="receipt-row"><span class="k">当时走的门</span><span class="v" data-door>${esc(row.entranceName)}（${esc(row.code)}）</span></div>
      <div class="receipt-row"><span class="k">门牌归属</span><span class="v">${esc(row.resolvedCode)}（未因路况改写）</span></div>
      <div class="receipt-row"><span class="k">签收员</span><span class="v">${esc(row.signedBy)}</span></div>
      <div class="receipt-row"><span class="k">签收时间</span><span class="v">${esc(row.signedAt)}</span></div>
      <div class="receipt-location" data-real-location>真实地点：${esc(row.location)}</div>
      ${detourHtml}
      <div class="receipt-row"><span class="k">站点同步</span><span class="v">${esc(syncText)}</span></div>
      <p class="receipt-hint" style="margin:8px 0 0">真实地点按签收时归属永久留痕；后续换牌/旧号重分配与临时路况只影响当前判定，不改写本凭证。</p>
    </div>`;
}

async function onSign() {
  if (!current) { receiptBlocked('请先查询一件试件并得到确定入口指引，再办理签收。'); return; }
  if (current.pending) {
    receiptBlocked('该单缺签发日期且柳巷 / 槐巷两处都说得通，已置「待核」，须站点复核确认后才能签收。');
    return;
  }
  const orderId = current.sample.orderId;
  if (receipts.has(orderId)) { renderReceipt(receipts.get(orderId)); return; }

  const eff = effectiveEntrance(current.code);
  if (eff == null) {
    // 侧门暂停且两门均关闭：实际尝试签收 → 拒绝，绝不上报、不留台账
    road.signAttempts.push({
      t: Math.round(performance.now()), orderId, result: 'rejected',
      reason: 'both-closed', rev: road.state.rev,
    });
    receiptBlocked(`签收被拒：侧门暂停且主门 E1 与侧门 S 均关闭（路况 v${road.state.rev}）。本次未签收、未上报；待主门恢复后再办理。`);
    return;
  }

  const e = DIRECTORY[eff];
  const detour = eff !== current.code;
  const row = {
    id: orderId,
    kind: current.sample.kind,
    orderTitle: current.sample.title,
    printedAddress: current.sample.printedAddress,
    issueDate: current.sample.issueDate,
    code: eff,                       // 当时实际走的门（真实地点）
    resolvedCode: current.code,      // 门牌归属（签发日期判定，路况不改写）
    detour,
    detourReason: detour ? `围挡期间 ${current.code} 临时关闭，改走 ${e.label}` : null,
    roadRev: road.state.rev,
    entranceName: e.label,
    location: e.realLocation,        // 真实地点：签收时的物理入口，不随换牌/路况改变
    status: 'signed',
    signedBy: 'D179（派送员）',
    signedAt: new Date().toISOString(),
  };
  road.signAttempts.push({
    t: Math.round(performance.now()), orderId, result: 'signed',
    entrance: eff, rev: road.state.rev, detour,
  });
  const btn = $('sign');
  btn.disabled = true;
  btn.textContent = '同步中…';
  try {
    const resp = await fetch('/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([row]),
    });
    row.syncAck = await resp.json();
  } catch (err) {
    row.offline = true;
  }
  receipts.set(orderId, row);
  renderReceipt(row);
  updateSignButton();
  await refreshJournal();
}

async function submitReview() {
  const s = SAMPLES.unknown;
  const row = {
    id: s.orderId,
    kind: 'unknown',
    orderTitle: s.title,
    printedAddress: s.printedAddress,
    issueDate: null,
    candidates: s.candidates,
    status: 'pending_review',
    submittedBy: 'D179（派送员）',
    submittedAt: new Date().toISOString(),
  };
  const btn = $('submit-review');
  if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
  try {
    await fetch('/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([row]),
    });
  } catch (err) { /* 台账刷新会暴露不可达 */ }
  if (btn) { btn.disabled = true; btn.textContent = '已提交站点待核 ✓'; }
  await refreshJournal();
}

// --- 站点台账与换牌复查 ------------------------------------------------------
async function refreshJournal() {
  const panel = $('journal-panel');
  let rows = [];
  try {
    const resp = await fetch('/journal', { cache: 'no-store' });
    rows = await resp.json();
  } catch (err) {
    panel.innerHTML = '<p class="muted">/journal 暂不可达（使用题目 lab.py 以外的静态服务时属正常）。</p>';
    return;
  }
  if (!rows.length) { panel.innerHTML = '<p class="muted">暂无上报记录。</p>'; return; }
  panel.innerHTML = rows.map((r) => `
    <div class="journal-row" data-journal-id="${esc(r.id)}">
      <span><span class="j-id">${esc(r.id)}</span> · ${esc(r.status || 'booked')}${r.code ? ' · ' + esc(r.code) : ''}${r.detour ? ' · 绕行' : ''}${r.location ? ' · ' + esc(r.location) : ''}</span>
      <span class="j-status ${esc(r.status || '')}">${r.status === 'signed' ? '已签收' : r.status === 'pending_review' ? '待核' : '已入账'}</span>
    </div>`).join('');
}

// 旧 lab.py 无 /api/plate-audit 时的前端兜底：与 domain.plate_audit 同规则
function renderAuditFallback(rows) {
  return {
    timeline: PLATE_TIMELINE,
    currentPlates: CURRENT_PLATES,
    records: rows.filter((r) => r.status === 'signed' || r.location).map((r) => {
      const sample = Object.values(SAMPLES).find((s) => s.orderId === r.id) || SAMPLES[r.kind];
      const recheckCode = sample && sample.expect !== '待核' ? sample.expect : null;
      const resolvedAtSign = r.resolvedCode || recheckCode;
      const detourOf = DETOUR_OF[r.code];
      const isDetour = !!(r.detour && detourOf && detourOf === recheckCode && resolvedAtSign === recheckCode);
      const isNormal = !!(r.code && recheckCode && r.code === recheckCode);
      return {
        id: r.id, kind: r.kind, orderTitle: r.orderTitle, printedAddress: r.printedAddress,
        issueDate: r.issueDate, signedAt: r.signedAt,
        storedCode: r.code, storedLocation: r.location, storedLabel: r.entranceName,
        recheckCode,
        doorAtSignTime: r.code,
        detour: isDetour,
        detourOf: isDetour ? detourOf : null,
        roadRev: r.roadRev,
        locationRetained: !!(r.code && r.location && (isNormal || isDetour)),
      };
    }),
    policy: '已签收件保留签收时真实地点；换牌复查只比对、不改写。',
  };
}

function renderAudit(audit) {
  const timelineHtml = (audit.timeline || []).map((e) => `
    <li><span class="t-date">${esc(e.date)}</span> · ${esc(e.detail || e.desc || '')}</li>`).join('');
  const platesHtml = `
    <table class="plate-table">
      <thead><tr><th>街巷</th><th>当前门牌</th><th>公开入口</th></tr></thead>
      <tbody>${(audit.currentPlates || []).map((p) => `
        <tr><td>${esc(p.street)}</td><td>${esc(p.number)} 号</td><td><strong>${esc(p.code)}</strong> · ${esc(p.label || '')}</td></tr>`).join('')}
      </tbody>
    </table>`;
  const recordsHtml = (audit.records || []).length ? audit.records.map((r) => `
    <div class="audit-record" data-audit-id="${esc(r.id)}">
      <div class="ar-head">
        <span>${esc(r.id)} · ${esc(r.orderTitle || r.kind || '')}</span>
        <span class="retain-badge ${r.locationRetained ? '' : 'bad'}">${r.locationRetained ? '真实地点已保留 ✓' : '需人工核对'}</span>
      </div>
      <p>签发日期：${esc(r.issueDate || '缺失')} ｜ 面单：${esc(r.printedAddress || '—')}${r.signedAt ? ` ｜ 签收于 ${esc(r.signedAt)}` : ''}</p>
      <p>当时走的门（签收真实入口）：<strong>${esc(r.storedLabel || '—')}（${esc(r.storedCode || '—')}）</strong>${r.detour ? ` · 临时绕行（归属 ${esc(r.detourOf)} 不变，多走 80 米）` : ''}</p>
      <p>签收真实地点（凭证原值）：<strong>${esc(r.storedLocation || '—')}</strong></p>
      <p>按签发日期复查的当时归属：<strong>${esc(r.recheckCode || '待核')}</strong>${r.recheckCode && r.storedCode && r.recheckCode === r.storedCode ? ' —— 与签收地点一致，换牌未改写。' : r.detour ? ' —— 围挡绕行件：归属未变，实际走的门为临时入口，真实地点保留。' : ' —— 存在差异，需站点复核。'}</p>
    </div>`).join('') : '<p class="muted">台账中还没有已签收记录：请先完成一次现场签收。</p>';
  $('audit-panel').innerHTML = `
    <ul class="timeline">${timelineHtml}</ul>
    ${platesHtml}
    ${recordsHtml}
    <p class="audit-policy">${esc(audit.policy || '已签收件保留签收时真实地点，复查只读不改写。')}</p>`;
}

async function runAudit() {
  const panel = $('audit-panel');
  panel.innerHTML = '<p class="muted">正在调取台账与门牌时间线进行复查…</p>';
  let audit = null;
  try {
    const resp = await fetch('/api/plate-audit', { cache: 'no-store' });
    if (resp.ok) audit = await resp.json();
  } catch (err) { /* 走兜底 */ }
  if (!audit) {
    let rows = [];
    try { rows = await (await fetch('/journal', { cache: 'no-store' })).json(); } catch (err) { rows = []; }
    audit = renderAuditFallback(rows);
  }
  renderAudit(audit);
}

// --- 事件绑定（保留附件按钮 id 与行为语义） ----------------------------------
function init() {
  ['old', 'new', 'huai', 'unknown', 'reused'].forEach((kind) => {
    $(kind).addEventListener('click', () => queryKind(kind));
  });
  $('map').addEventListener('click', () => openMap(undefined, 'openMap'));
  $('adjacent').addEventListener('click', () => openMap('next', 'adjacent'));
  $('sign').addEventListener('click', onSign);
  $('audit').addEventListener('click', runAudit);
  $('refresh-journal').addEventListener('click', refreshJournal);
  // 临时绕行：街图拖动、观察对象、查看路线、演练播放
  initDrag();
  $('marker-n1').addEventListener('click', () => selectObserve('N1'));
  $('marker-e1').addEventListener('click', () => selectObserve('E1'));
  $('marker-s').addEventListener('click', () => selectObserve('S'));
  $('route-north').addEventListener('click', () => viewRoute('north'));
  $('route-south').addEventListener('click', () => viewRoute('south'));
  $('play-events').addEventListener('click', playEvents);
  renderMetrics();
  renderDrillMetrics();
  updateSignButton();
  renderRoadStatus();
  refreshJournal();
  initDetourMap();
}

init();
