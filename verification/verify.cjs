/*
 * 题目 179-4 —— 街区派送「临时绕行」端到端核验脚本（Playwright + 本机 Chromium）。
 *
 * 父任务（179）回归：
 *  A. 390×844 Chromium 冷开；仅查有日期的柳巷旧单(#old)：首条指引 ≤350ms、
 *     指引前 /map-*.json 响应 0；街图/相邻分区按需加载；old→huai 竞态不闪回。
 *  B. 待核闭环：#unknown 拦截签收、提交站点待核入 /journal。
 *
 * 本题（179-4）演练：
 *  C. 临时绕行演练（附件 80 条通知）：
 *     1) 围挡初始路况 v0/S：有日期的柳巷旧单在侧门 S 签收（真实地点 S，归属 E1 不变）；
 *     2) 打开柳巷现址单；点选地图 N1 为观察对象；
 *     3) 边拖动街图边播放 80 条通知；通知不移动 N1，拖动才移动；
 *     4) rev2 侧门暂停、两门均关闭：实际尝试签收被拒（不上报）；
 *     5) rev3 主门恢复后，迟到的 rev1 侧门旧通知被丢弃，有效入口保持 E1；
 *     6) 第二件（柳巷现址单）签收为 E1；
 *     7) 性能：首→末通知窗口内地图实际更新 ≤65 次、最长浏览器帧间隔 ≤100ms、
 *        两次关键通知到文字指引与签收资格的实际变化均 ≤180ms；
 *     8) N1 保持选中；北/南两条路线仍可查看。
 *  D. 两件的换牌回查：/api/plate-audit 与面板证明真实地点分别仍为 S 和 E1。
 *
 * 运行： bash verification/run.sh   （或 NODE_PATH=/opt/node-22/lib/node_modules node verification/verify.cjs）
 * 产物： verification/results/metrics.json、verification-report.md、截图 *.png
 */

const { chromium, devices } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RESULTS = path.join(__dirname, 'results');
fs.mkdirSync(RESULTS, { recursive: true });

const PORT = process.env.VERIFY_PORT || '0';
const BASE_URL = process.env.BASE_URL || null; // 复用已启动服务器时传入
const PYTHON = process.env.PYTHON || 'python3';

const checks = [];
const failures = [];
function check(name, cond, detail = '') {
  checks.push({ name, pass: !!cond, detail: String(detail) });
  if (!cond) failures.push(`${name} :: ${detail}`);
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// --- 启动被核验服务器（除非传入 BASE_URL） ----------------------------------
let serverProc = null;
let baseUrl = BASE_URL;
async function startServer() {
  if (baseUrl) {
    await waitHealth(baseUrl);
    return;
  }
  serverProc = spawn(PYTHON, [path.join(ROOT, 'server.py'), path.join(ROOT, 'dist'), '--host', '127.0.0.1', '--port', PORT], {
    cwd: ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 15000);
    serverProc.stdout.on('data', (d) => {
      const line = d.toString();
      const m = line.match(/SERVER_READY\s+(http:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    serverProc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
    serverProc.on('exit', (code) => { if (code !== 0 && !serverProc._stopping) reject(new Error('server exited ' + code)); });
  });
  baseUrl = await ready;
  await waitHealth(baseUrl);
  console.log(`server ready: ${baseUrl}`);
}
async function waitHealth(url) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${url}/healthz`);
      if (r.ok) return;
    } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('healthz not ready');
}
async function stopServer() {
  if (serverProc) { serverProc._stopping = true; serverProc.kill('SIGTERM'); }
}

function mobileContext(browser) {
  const d = devices['iPhone 13'] || devices['iPhone 12'] || {};
  return browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: d.deviceScaleFactor || 3,
    isMobile: true,
    hasTouch: true,
    userAgent: d.userAgent,
  });
}

function attachNet(page) {
  const net = { responses: [], requests: [], mapResponses: [], lookupResponses: [], pageErrors: [], consoleErrors: [] };
  page.on('request', (r) => net.requests.push(r));
  page.on('response', (r) => {
    const u = r.url();
    const rec = { url: u.replace(baseUrl, ''), status: r.status(), t: Date.now() };
    net.responses.push(rec);
    if (/\/map-.*\.json/.test(u)) net.mapResponses.push(rec);
    if (u.includes('/lookup?')) net.lookupResponses.push(rec);
  });
  page.on('pageerror', (e) => net.pageErrors.push(String(e && e.message || e)));
  page.on('console', (m) => {
    if (m.type() === 'error') {
      const txt = m.text();
      if (!/favicon/i.test(txt)) net.consoleErrors.push(txt);
    }
  });
  return net;
}

async function freshPage(browser) {
  const ctx = await mobileContext(browser);
  const page = await ctx.newPage();
  const net = attachNet(page);
  await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
  await page.waitForSelector('#old', { timeout: 10000 });
  return { ctx, page, net };
}

async function appMetrics(page) {
  return page.evaluate(() => window.__delivery.getMetrics());
}

// N1 标记中心相对绕行街图容器左上角的位置（布局位移对二者同向抵消，
// 只有“拖动平移”才会改变这个相对值）
async function n1RelPos(page) {
  return page.evaluate(() => {
    const m = document.getElementById('marker-n1').getBoundingClientRect();
    const w = document.getElementById('detour-map-wrap').getBoundingClientRect();
    return { x: Math.round(m.x + m.width / 2 - w.x), y: Math.round(m.y + m.height / 2 - w.y) };
  });
}

async function dragMap(page, dx, dy, steps = 12) {
  const wrap = page.locator('#detour-map-wrap');
  await wrap.scrollIntoViewIfNeeded();
  const box = await wrap.boundingBox();
  const x0 = box.x + box.width / 2;
  const y0 = box.y + box.height / 2;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x0 + (dx * i) / steps, y0 + (dy * i) / steps);
  }
  await page.mouse.up();
}

// ===========================================================================
// 套件 A：父任务回归 —— 冷开时序 / 地图计数 / 入口点击 / 竞态
// ===========================================================================
async function suiteTimingRace() {
  const result = { coldFirstQuery: null, repeats: [], openMap: null, adjacent: null, race: null, clicks: {} };
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  try {
    const { ctx, page, net } = await freshPage(browser);
    await sleep(600); // 留出启动期所有自发请求
    const mapAtLoad = net.mapResponses.length;
    check('冷开加载后、查询前地图分区响应数为 0', mapAtLoad === 0, `mapResponses=${mapAtLoad}`);
    await page.screenshot({ path: path.join(RESULTS, '00-cold-workbench.png') });

    // --- A1：官方冷首查 #old，350ms 口径 ---------------------------------
    const wall0 = Date.now();
    await page.click('#old');
    await page.waitForFunction(() => !!document.querySelector('#result .guide-card[data-code="E1"]'), null, { timeout: 5000 });
    const wallMs = Date.now() - wall0;
    const m = await appMetrics(page);
    const first = m.metrics.firstQuery;
    let networkOldMs = null;
    try {
      const oldReq = net.requests.find((r) => r.url().includes('/lookup?kind=old'));
      if (oldReq) {
        const t = oldReq.timing();
        if (t && t.responseEnd > 0 && t.requestStart > 0) networkOldMs = Math.round(t.responseEnd - t.requestStart);
      }
    } catch { /* timing 不可用时忽略 */ }
    result.coldFirstQuery = {
      appWaitMs: first.waitMs,
      externalWallMs: wallMs,
      networkOldMs,
      mapResponsesAtGuidance: m.mapResponses,
      code: m.current && m.current.code,
      serverOldDelayMs: 200,
    };
    check('首查指引编码为 E1（柳巷旧单按 2024-03 签发归属 E1）', m.current && m.current.code === 'E1', JSON.stringify(m.current));
    check('首条可用指引在确认查询后 ≤350ms（页面内计时，题面口径）', first.waitMs <= 350, `${first.waitMs}ms（网络层 old 请求 ${networkOldMs}ms，主要为服务端 200ms 模拟延迟）`);
    check('首查网络请求确为 /lookup?kind=old 且耗时与 200ms 节拍一致（未等待地图）', networkOldMs === null || networkOldMs >= 190, `networkOldMs=${networkOldMs}`);
    check('外部墙钟（Playwright 可信点击+轮询，含动作调度开销）为合理上限 ≤800ms', wallMs <= 800, `${wallMs}ms`);
    check('首条指引出现前 /map-*.json 响应数为 0', m.mapResponses === 0, `mapResponses=${m.mapResponses}`);
    check('冷首查无页面 JS 错误', net.pageErrors.length === 0, net.pageErrors.join(' | '));
    await sleep(120);
    await page.screenshot({ path: path.join(RESULTS, '01-first-guidance.png') });

    // --- A2：打开当前街图 --------------------------------------------------
    const mapWall0 = Date.now();
    await page.click('#map');
    await page.waitForSelector('#mapview .map-card canvas#street-canvas', { timeout: 5000 });
    await page.waitForSelector('#map-entrance-current', { timeout: 5000 });
    await sleep(50);
    const m2 = await appMetrics(page);
    const om = m2.metrics.openMap;
    result.openMap = { appWaitMs: om.waitMs, externalWallMs: Date.now() - mapWall0, delta: om.delta, total: om.total, partition: om.partition };
    check('打开街图等待约 450ms 且记录到等待值', om.waitMs >= 400 && om.waitMs <= 1200, `${om.waitMs}ms`);
    check('打开街图本步地图响应数=1（/map-e1.json）', om.delta === 1 && om.partition === 'e1', JSON.stringify(om));
    check('打开街图后累计地图响应=1', om.total === 1, `total=${om.total}`);
    const e1Resp = net.mapResponses.find((r) => r.url === '/map-e1.json');
    check('网络层确实收到 /map-e1.json 200', !!e1Resp && e1Resp.status === 200, JSON.stringify(e1Resp));
    await page.locator('#map-panel').scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await sleep(150);
    await page.screenshot({ path: path.join(RESULTS, '02-map-e1.png') });

    // --- A3：进入街图后可点开当前入口 E1 ----------------------------------
    await page.click('#map-entrance-current');
    await page.waitForFunction(() => /E1/.test(document.getElementById('geo').textContent) && /柳巷 38/.test(document.getElementById('geo').textContent), null, { timeout: 2000 });
    const geoCurrent = await page.$eval('#geo', (el) => el.textContent);
    result.clicks.currentEntrance = geoCurrent;
    check('街图内可点开当前入口 E1 并显示指引', /柳巷 38 号 E1/.test(geoCurrent), geoCurrent.slice(0, 80));
    const mapsAfterCurrentClick = (await appMetrics(page)).mapResponses;
    check('点开已加载的当前入口不新增地图响应', mapsAfterCurrentClick === 1, `mapResponses=${mapsAfterCurrentClick}`);

    // --- A4：继续查看相邻入口 N1 -------------------------------------------
    const adjWall0 = Date.now();
    await page.click('#map-entrance-adjacent');
    await page.waitForSelector('#mapview .map-card[data-partition="next"]', { timeout: 5000 });
    await page.waitForFunction(() => /相邻入口 N1/.test(document.getElementById('geo').textContent), null, { timeout: 3000 });
    const m3 = await appMetrics(page);
    const ad = m3.metrics.adjacent;
    result.adjacent = { appWaitMs: ad.waitMs, externalWallMs: Date.now() - adjWall0, delta: ad.delta, total: ad.total, partition: ad.partition };
    check('查看相邻入口等待约 450ms', ad.waitMs >= 400 && ad.waitMs <= 1200, `${ad.waitMs}ms`);
    check('相邻入口本步地图响应数=1（/map-next.json）', ad.delta === 1 && ad.partition === 'next', JSON.stringify(ad));
    check('查看相邻入口后累计地图响应=2', ad.total === 2, `total=${ad.total}`);
    const nextResp = net.mapResponses.find((r) => r.url === '/map-next.json');
    check('网络层确实收到 /map-next.json 200', !!nextResp && nextResp.status === 200, JSON.stringify(nextResp));
    await page.screenshot({ path: path.join(RESULTS, '03-adjacent-n1.png') });

    // --- A5：相邻分区内仍可点开 N1 当前标记 -------------------------------
    await page.click('#map-marker-current');
    await page.waitForFunction(() => /已点开 相邻入口 N1/.test(document.getElementById('geo').textContent), null, { timeout: 2000 });
    const geoN1 = await page.$eval('#geo', (el) => el.textContent);
    result.clicks.adjacentMarker = geoN1;
    check('相邻分区内可点开 N1 入口', /相邻入口 N1/.test(geoN1), geoN1.slice(0, 80));

    // --- A6：竞态 old -> huai，两响应在途，H1 后不得闪回 E1 ---------------
    const raceT0 = Date.now();
    await page.evaluate(async () => {
      window.scrollTo(0, 0);
      window.__raceTransitions = [];
      const obs = new MutationObserver(() => {
        const card = document.querySelector('#result .guide-card');
        window.__raceTransitions.push({
          t: performance.now(),
          code: card ? card.dataset.code : null,
          strong: card ? (card.querySelector('.guide-head strong') || {}).textContent || '' : '',
        });
      });
      obs.observe(document.getElementById('result'), { childList: true, subtree: true, characterData: true });
      window.__raceObs = obs;
      document.getElementById('old').click();   // 柳巷旧单：服务端 200ms，先发出
      await new Promise((r) => setTimeout(r, 70));
      document.getElementById('huai').click();  // 切槐巷：服务端 20ms，后发出但先到
    });
    await page.waitForFunction(() => {
      const c = document.querySelector('#result .guide-card');
      return c && c.dataset.code === 'H1';
    }, null, { timeout: 3000 });
    const h1ShownAt = Date.now() - raceT0;
    await sleep(800);
    const raceMetrics = await appMetrics(page);
    const finalCode = raceMetrics.current && raceMetrics.current.code;
    const transitions = await page.evaluate(() => window.__raceTransitions);
    await page.evaluate(() => window.__raceObs && window.__raceObs.disconnect());
    const h1Index = transitions.findIndex((t) => t.code === 'H1');
    const flashbackAfterH1 = transitions.slice(h1Index + 1).filter((t) => t.code === 'E1' || /柳巷/.test(t.strong || ''));
    const oldRaceResp = net.lookupResponses.filter((r) => /kind=old/.test(r.url)).slice(-1)[0];
    const huaiRaceResp = net.lookupResponses.filter((r) => /kind=huai/.test(r.url)).slice(-1)[0];
    const oldArrivedAfterHuai = !!(oldRaceResp && huaiRaceResp && oldRaceResp.t >= huaiRaceResp.t);
    result.race = {
      h1ShownMsAfterRaceStart: h1ShownAt,
      finalCode,
      staleDropped: raceMetrics.metrics.staleDropped,
      transitions,
      flashbackAfterH1Count: flashbackAfterH1.length,
      oldArrivedAfterHuai,
    };
    check('竞态：槐巷 H1 结果出现', finalCode === 'H1', `final=${finalCode}`);
    check('竞态：H1 出现后 800ms 内未闪回柳巷 E1', flashbackAfterH1.length === 0 && finalCode === 'H1',
      `flashback=${flashbackAfterH1.length}, transitions=${transitions.map((t) => t.code).join('>')}`);
    check('竞态：晚到的柳巷响应被代次守卫丢弃（staleDropped≥1）', raceMetrics.metrics.staleDropped >= 1,
      `staleDropped=${raceMetrics.metrics.staleDropped}`);
    check('竞态：网络层可见 old 响应晚于 huai 响应（两次响应确在途）', oldArrivedAfterHuai,
      `old@${oldRaceResp && oldRaceResp.t} huai@${huaiRaceResp && huaiRaceResp.t}`);
    check('竞态过程无页面 JS 错误', net.pageErrors.length === 0, net.pageErrors.join(' | '));
    await page.screenshot({ path: path.join(RESULTS, '04-race-huai.png') });

    await ctx.close();

    // --- A7：两次额外冷首查，验证 350ms 稳定性（全新上下文/页面） ----------
    const repeats = [];
    for (let i = 0; i < 2; i++) {
      const r = await freshPage(browser);
      const w0 = Date.now();
      await r.page.click('#old');
      await r.page.waitForFunction(() => !!document.querySelector('#result .guide-card[data-code="E1"]'), null, { timeout: 5000 });
      const wall = Date.now() - w0;
      const mm = await appMetrics(r.page);
      repeats.push({ appWaitMs: mm.metrics.firstQuery.waitMs, externalWallMs: wall, mapResponses: mm.mapResponses });
      check(`冷首查重复#${i + 1} ≤350ms 且零地图`, mm.metrics.firstQuery.waitMs <= 350 && mm.mapResponses === 0,
        `app=${mm.metrics.firstQuery.waitMs}ms wall=${wall}ms maps=${mm.mapResponses}`);
      await r.ctx.close();
    }
    result.repeats = repeats;
  } finally {
    await browser.close();
  }
  return result;
}

// ===========================================================================
// 套件 B：父任务回归 —— 待核闭环
// ===========================================================================
async function suitePending() {
  const result = { pending: {} };
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const { ctx, page, net } = await freshPage(browser);

    await page.click('#unknown');
    await page.waitForSelector('#result .guide-card[data-status="review"]', { timeout: 5000 });
    const reviewText = await page.$eval('#result', (el) => el.textContent);
    result.pending.reviewText = reviewText;
    check('待核单显示「待核」结论', /待核/.test(reviewText));
    check('待核单同时列出柳巷(E1/E2)与槐巷(H1)候选', /E1/.test(reviewText) && /E2/.test(reviewText) && /H1/.test(reviewText) && /槐巷 12 号 H1/.test(reviewText));

    await page.click('#sign');
    await sleep(150);
    const receiptAfterBlock = await page.$eval('#receipt', (el) => el.textContent);
    const signedCardAfterBlock = await page.$('#receipt .receipt-card.signed');
    result.pending.receiptAfterSignAttempt = receiptAfterBlock;
    check('待核单点击签收被拦截并提示复核', /待核/.test(receiptAfterBlock) && signedCardAfterBlock === null,
      receiptAfterBlock.slice(0, 100));

    await page.click('#submit-review');
    await page.waitForFunction(() => {
      const b = document.getElementById('submit-review');
      return b && b.disabled === true;
    }, null, { timeout: 3000 });
    await sleep(300);
    const journal1 = await (await fetch(`${baseUrl}/journal`)).json();
    const reviewRow = journal1.find((r) => r.id === 'PKG-UNKNOWN-04');
    result.pending.journalRow = reviewRow;
    check('待核记录已 POST /sync 并出现在 /journal（status=pending_review）',
      !!reviewRow && reviewRow.status === 'pending_review', JSON.stringify(reviewRow));
    check('待核套件无页面 JS 错误', net.pageErrors.length === 0, net.pageErrors.join(' | '));
    await page.screenshot({ path: path.join(RESULTS, '05-pending-review.png') });
    await ctx.close();
  } finally {
    await browser.close();
  }
  return result;
}

// ===========================================================================
// 套件 C：临时绕行演练（本题核心）
// ===========================================================================
async function suiteDrill() {
  const result = {};
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const { ctx, page, net } = await freshPage(browser);
    await sleep(400); // 等绕行街图首绘完成

    // --- C0：围挡初始路况 --------------------------------------------------
    const m0 = await appMetrics(page);
    const roadStatus0 = await page.$eval('#road-status', (el) => el.textContent);
    check('演练初始路况为围挡 v0/S（侧门可通行）',
      m0.road.state.rev === 0 && m0.road.state.entry === 'S' && /围挡施工/.test(roadStatus0) && /侧门 S/.test(roadStatus0),
      `state=${JSON.stringify(m0.road.state)} status=${roadStatus0.slice(0, 40)}`);
    check('绕行街图已加载北/南两条路线与 E1/S/N1 三点',
      m0.road.routes.length === 2 && m0.road.extraDistanceM === 80,
      `routes=${m0.road.routes} extra=${m0.road.extraDistanceM}`);

    // --- C1：有日期的柳巷旧单在侧门 S 签收 --------------------------------
    await page.click('#old');
    await page.waitForSelector('#result .guide-card[data-code="E1"]', { timeout: 5000 });
    const detourLine0 = await page.$eval('#detour-line', (el) => el.textContent);
    check('旧单指引：归属 E1 且提示本次绕行侧门 S（多走 80 米）',
      /侧门 S/.test(detourLine0) && /80 米/.test(detourLine0) && /归属 E1 不变/.test(detourLine0), detourLine0.slice(0, 70));
    const signBtnS = await page.$eval('#sign', (b) => b.textContent);
    check('签收按钮提示本次绕行侧门 S', /绕行侧门 S/.test(signBtnS), signBtnS);

    await page.click('#sign');
    await page.waitForSelector('#receipt .receipt-card.signed[data-order-id="PKG-LX-OLD-01"]', { timeout: 5000 });
    const receipt1 = await page.$eval('#receipt', (el) => el.textContent);
    const receipt1Code = await page.$eval('#receipt .receipt-card', (el) => el.dataset.code);
    result.signS = { receiptText: receipt1, code: receipt1Code };
    check('第一件（柳巷旧单）实际签收地点为侧门 S',
      receipt1Code === 'S' && /真实地点：\s*柳巷 38 号 侧门 S/.test(receipt1) && /80 米/.test(receipt1),
      `code=${receipt1Code} loc=${(receipt1.match(/真实地点[^\n]*/) || [''])[0].slice(0, 50)}`);
    check('凭证同时记录当时走的门 S 与门牌归属 E1（未改写）',
      /当时走的门/.test(receipt1) && /侧门 S（S）/.test(receipt1) && /门牌归属/.test(receipt1) && /E1（未因路况改写）/.test(receipt1),
      (receipt1.match(/门牌归属[^\n]*/) || [''])[0]);
    const j1 = await (await fetch(`${baseUrl}/journal`)).json();
    const rowOld = j1.find((r) => r.id === 'PKG-LX-OLD-01');
    result.signS.journalRow = rowOld;
    check('/journal 第一件：code=S、归属 resolvedCode=E1、detour=true、roadRev=0',
      !!rowOld && rowOld.code === 'S' && rowOld.resolvedCode === 'E1' && rowOld.detour === true && rowOld.roadRev === 0
      && /侧门 S/.test(rowOld.location || ''),
      JSON.stringify(rowOld && { code: rowOld.code, resolved: rowOld.resolvedCode, detour: rowOld.detour, rev: rowOld.roadRev }));
    await page.locator('#receipt-panel').scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await sleep(120);
    await page.screenshot({ path: path.join(RESULTS, '06-drill-sign-s.png') });

    // --- C2：打开柳巷现址单 ------------------------------------------------
    await page.click('#new');
    await page.waitForSelector('#result .guide-card[data-code="E1"][data-effective="S"]', { timeout: 5000 });
    check('柳巷现址单归属 E1、当前有效入口为 S', true, 'data-code=E1 data-effective=S');

    // --- C3：点选 N1 为观察对象 -------------------------------------------
    await page.locator('#detour-panel').scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await page.click('#marker-n1');
    await page.waitForFunction(() => document.getElementById('marker-n1').classList.contains('selected'), null, { timeout: 2000 });
    const observeText = await page.$eval('#observe-info', (el) => el.textContent);
    check('N1 被设为观察对象（仅观察，不作为签收入口）', /观察对象：相邻入口 N1/.test(observeText), observeText.slice(0, 50));
    const n1Before = await n1RelPos(page);
    await page.screenshot({ path: path.join(RESULTS, '07-drill-n1-selected.png') });

    // --- C4：边拖动边播放 80 条通知 ---------------------------------------
    await page.click('#play-events');
    await page.waitForFunction(() => window.__delivery.getMetrics().road.events.received >= 1, null, { timeout: 5000 });

    // 通知到达本身不得移动 N1（rev0 重复通知被合并，不触发地图更新）
    await sleep(500);
    const n1AfterEvents = await n1RelPos(page);
    const mN1 = await appMetrics(page);
    check('通知到达不移动 N1（仅正常手势能移动它）',
      n1AfterEvents.x === n1Before.x && n1AfterEvents.y === n1Before.y,
      `before=${JSON.stringify(n1Before)} after=${JSON.stringify(n1AfterEvents)}`);
    check('rev0 重复通知被幂等合并（窗口内尚无路况触发的地图更新）',
      mN1.road.events.received > 5 && mN1.road.events.applied === 0 && mN1.road.events.coalesced === mN1.road.events.received,
      JSON.stringify(mN1.road.events));

    // 拖动①：N1 随手势移动
    await dragMap(page, 45, 30, 12);
    await sleep(120);
    const n1Drag1 = await n1RelPos(page);
    const drag1 = { dx: n1Drag1.x - n1Before.x, dy: n1Drag1.y - n1Before.y };
    result.drag1 = drag1;
    check('拖动手势使 N1 随图平移（位移≈手势位移）',
      Math.abs(drag1.dx - 45) <= 3 && Math.abs(drag1.dy - 30) <= 3,
      `N1 位移=(${drag1.dx},${drag1.dy}) 手势=(45,30)`);

    // --- C5：rev2 侧门暂停、两门均关闭 → 实际尝试签收被拒 ------------------
    // 关闭窗口 = 通知 seq55(1728ms)→seq70(2208ms)，仅 ~480ms：用页面内直接点击
    // （同一 click 处理器、零动作调度延迟），避免可信点击的滚动/调度滑出窗口。
    await page.waitForFunction(() => window.__delivery.getMetrics().road.state.entry === 'closed', null, { timeout: 8000, polling: 10 });
    const closedStatus = await page.$eval('#road-status', (el) => el.textContent);
    const signBtnClosed = await page.$eval('#sign', (b) => ({ text: b.textContent, cls: b.className, aria: b.getAttribute('aria-disabled') }));
    const detourClosed = await page.$eval('#detour-line', (el) => el.textContent);
    check('关键通知①后文字指引变为「两门均关闭」',
      /均关闭/.test(closedStatus) && /均关闭/.test(detourClosed), closedStatus.slice(0, 46));
    check('签收资格随路况关闭（按钮警示态）',
      /sign-blocked/.test(signBtnClosed.cls) && signBtnClosed.aria === 'true' && /不可签收/.test(signBtnClosed.text),
      JSON.stringify(signBtnClosed));

    const journalBeforeReject = (await (await fetch(`${baseUrl}/journal`)).json()).length;
    await page.evaluate(() => document.getElementById('sign').click());   // 实际尝试签收
    await sleep(200);
    const rejectText = await page.$eval('#receipt', (el) => el.textContent);
    const journalAfterReject = await (await fetch(`${baseUrl}/journal`)).json();
    const mRej = await appMetrics(page);
    const rejAttempt = mRej.road.signAttempts.find((a) => a.result === 'rejected');
    check('两门均关闭时实际尝试签收被拒（明确提示、不上报）',
      /签收被拒/.test(rejectText) && /均关闭/.test(rejectText) && !!rejAttempt && rejAttempt.reason === 'both-closed'
      && journalAfterReject.length === journalBeforeReject
      && !journalAfterReject.some((r) => r.id === 'PKG-LX-NEW-02'),
      `attempt=${JSON.stringify(rejAttempt)} journal=${journalBeforeReject}→${journalAfterReject.length}`);
    await page.screenshot({ path: path.join(RESULTS, '08-drill-closed-rejected.png') });

    // 拖动②：反向拖动，N1 继续随手势移动
    const n1BeforeDrag2 = await n1RelPos(page);
    await dragMap(page, -40, -25, 12);
    await sleep(120);
    const n1Drag2 = await n1RelPos(page);
    const drag2 = { dx: n1Drag2.x - n1BeforeDrag2.x, dy: n1Drag2.y - n1BeforeDrag2.y };
    result.drag2 = drag2;
    check('第二次拖动 N1 仍随手势平移', Math.abs(drag2.dx + 40) <= 3 && Math.abs(drag2.dy + 25) <= 3,
      `N1 位移=(${drag2.dx},${drag2.dy}) 手势=(-40,-25)`);

    // --- C6：主门恢复；迟到的 rev1 侧门旧通知不得改变有效入口 --------------
    await page.waitForFunction(() => {
      const r = window.__delivery.getMetrics().road;
      return r.events.received === 80 && r.mapUpdatesInWindow !== null;
    }, null, { timeout: 10000 });
    const mEnd = await appMetrics(page);
    result.drillEvents = mEnd.road.events;
    result.finalRoad = mEnd.road.state;
    check('80 条通知全部到达：应用 2 · 合并 77 · 丢弃 1',
      mEnd.road.events.received === 80 && mEnd.road.events.applied === 2
      && mEnd.road.events.coalesced === 77 && mEnd.road.events.stale === 1,
      JSON.stringify(mEnd.road.events));
    check('主门恢复后有效入口为 E1（迟到 rev1 侧门旧通知被丢弃）',
      mEnd.road.state.rev === 3 && mEnd.road.state.entry === 'E1',
      JSON.stringify(mEnd.road.state));
    const restoredStatus = await page.$eval('#road-status', (el) => el.textContent);
    const detourRestored = await page.$eval('#detour-line', (el) => el.textContent);
    check('关键通知②后文字指引变为「主门 E1 已恢复」',
      /已恢复/.test(restoredStatus) && /已恢复/.test(detourRestored), restoredStatus.slice(0, 46));

    // --- C7：演练性能 ------------------------------------------------------
    result.perf = {
      mapUpdatesInWindow: mEnd.road.mapUpdatesInWindow,
      frameMaxGapMs: mEnd.road.frameMaxGapMs,
      keyLatencies: mEnd.road.keyLatencies,
    };
    check('首→末通知窗口内地图实际更新 ≤65 次',
      mEnd.road.mapUpdatesInWindow !== null && mEnd.road.mapUpdatesInWindow <= 65,
      `${mEnd.road.mapUpdatesInWindow} 次`);
    check('最长浏览器帧间隔 ≤100ms',
      mEnd.road.frameMaxGapMs > 0 && mEnd.road.frameMaxGapMs <= 100,
      `${mEnd.road.frameMaxGapMs}ms`);
    const kc = mEnd.road.keyLatencies.closed || {};
    const kr = mEnd.road.keyLatencies.restored || {};
    check('关键通知①（关闭）到文字指引与签收资格变化均 ≤180ms',
      kc.guidanceMs != null && kc.guidanceMs <= 180 && kc.signMs <= 180,
      `指引 ${kc.guidanceMs}ms / 资格 ${kc.signMs}ms`);
    check('关键通知②（恢复）到文字指引与签收资格变化均 ≤180ms',
      kr.guidanceMs != null && kr.guidanceMs <= 180 && kr.signMs <= 180,
      `指引 ${kr.guidanceMs}ms / 资格 ${kr.signMs}ms`);

    // --- C8：N1 保持选中；两条路线仍可查看 ---------------------------------
    const n1StillSelected = await page.$eval('#marker-n1', (el) => el.classList.contains('selected'));
    check('80 条通知后 N1 仍保持选中', n1StillSelected && mEnd.road.n1.selected === 'N1',
      `selected=${mEnd.road.n1.selected}`);
    await page.click('#route-north');
    const northText = await page.$eval('#observe-info', (el) => el.textContent);
    await page.click('#route-south');
    const southText = await page.$eval('#observe-info', (el) => el.textContent);
    check('北/南两条路线仍可查看', /北线/.test(northText) && /南线/.test(southText) && /80 米/.test(southText),
      `north=${northText.slice(0, 24)} south=${southText.slice(0, 24)}`);
    await page.screenshot({ path: path.join(RESULTS, '09-drill-restored-e1.png') });

    // --- C9：第二件（柳巷现址单）签收为 E1 ---------------------------------
    const signBtnE1 = await page.$eval('#sign', (b) => b.textContent);
    check('主门恢复后签收按钮指向 E1', /主门 E1/.test(signBtnE1), signBtnE1);
    await page.click('#sign');
    await page.waitForSelector('#receipt .receipt-card.signed[data-order-id="PKG-LX-NEW-02"]', { timeout: 5000 });
    const receipt2 = await page.$eval('#receipt', (el) => el.textContent);
    const receipt2Code = await page.$eval('#receipt .receipt-card', (el) => el.dataset.code);
    result.signE1 = { receiptText: receipt2, code: receipt2Code };
    check('第二件（柳巷现址单）实际签收地点为 E1',
      receipt2Code === 'E1' && /真实地点：\s*柳巷 38 号 E1/.test(receipt2),
      `code=${receipt2Code}`);
    const j2 = await (await fetch(`${baseUrl}/journal`)).json();
    const rowNew = j2.find((r) => r.id === 'PKG-LX-NEW-02');
    result.signE1.journalRow = rowNew;
    check('/journal 第二件：code=E1、detour=false、roadRev=3',
      !!rowNew && rowNew.code === 'E1' && rowNew.detour === false && rowNew.roadRev === 3,
      JSON.stringify(rowNew && { code: rowNew.code, detour: rowNew.detour, rev: rowNew.roadRev }));
    check('演练套件无页面 JS 错误', net.pageErrors.length === 0, net.pageErrors.join(' | '));
    check('演练套件无意外 console error', net.consoleErrors.length === 0, net.consoleErrors.join(' | '));
    await page.locator('#receipt-panel').scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await sleep(120);
    await page.screenshot({ path: path.join(RESULTS, '10-drill-sign-e1.png') });

    await ctx.close();
  } finally {
    await browser.close();
  }
  return result;
}

// ===========================================================================
// 套件 D：两件的签收与换牌回查（真实地点分别仍为 S 和 E1）
// ===========================================================================
async function suiteAudit() {
  const result = {};
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const { ctx, page, net } = await freshPage(browser);

    await page.click('#audit');
    await page.waitForSelector('#audit-panel .audit-record[data-audit-id="PKG-LX-OLD-01"]', { timeout: 5000 });
    await page.waitForSelector('#audit-panel .audit-record[data-audit-id="PKG-LX-NEW-02"]', { timeout: 5000 });
    const auditText = await page.$eval('#audit-panel', (el) => el.textContent);
    result.panelText = auditText;
    check('复查面板展示换牌时间线（2024-09 换38 / 2025-06 12号重分配 E2）',
      /2024-09-01/.test(auditText) && /2025-06-01/.test(auditText) && /E2/.test(auditText));
    check('复查面板：两件均「真实地点已保留 ✓」',
      (auditText.match(/真实地点已保留 ✓/g) || []).length === 2,
      `badges=${(auditText.match(/真实地点已保留 ✓/g) || []).length}`);
    check('复查面板可查到两件当时走的门分别为 S 与 E1',
      /侧门 S（S）/.test(auditText) && /柳巷 38 号 E1（E1）/.test(auditText) && /临时绕行（归属 E1 不变，多走 80 米）/.test(auditText),
      (auditText.match(/当时走的门[^\n]*/) || [''])[0]);

    const auditApi = await (await fetch(`${baseUrl}/api/plate-audit`)).json();
    result.api = auditApi;
    const recOld = auditApi.records.find((r) => r.id === 'PKG-LX-OLD-01');
    const recNew = auditApi.records.find((r) => r.id === 'PKG-LX-NEW-02');
    check('/api/plate-audit：第一件 storedCode=S、detourOf=E1、locationRetained=true',
      !!recOld && recOld.storedCode === 'S' && recOld.detour === true && recOld.detourOf === 'E1'
      && recOld.recheckCode === 'E1' && recOld.locationRetained === true && /侧门 S/.test(recOld.storedLocation),
      JSON.stringify(recOld && { stored: recOld.storedCode, detourOf: recOld.detourOf, retained: recOld.locationRetained }));
    check('/api/plate-audit：第二件 storedCode=E1、locationRetained=true',
      !!recNew && recNew.storedCode === 'E1' && recNew.detour === false
      && recNew.recheckCode === 'E1' && recNew.locationRetained === true && /柳巷 38 号 E1/.test(recNew.storedLocation),
      JSON.stringify(recNew && { stored: recNew.storedCode, retained: recNew.locationRetained }));
    const cur12 = auditApi.currentPlates.find((p) => p.street === '柳巷' && p.number === '12');
    check('当前柳巷12映射仍为 E2（换牌归属不受路况与签收影响）',
      !!cur12 && cur12.code === 'E2' && recOld.storedCode !== 'E2' && recNew.storedCode !== 'E2',
      JSON.stringify(cur12));

    const journal = await (await fetch(`${baseUrl}/journal`)).json();
    const jOld = journal.find((r) => r.id === 'PKG-LX-OLD-01');
    const jNew = journal.find((r) => r.id === 'PKG-LX-NEW-02');
    check('/journal 两件留痕：实际签收地点分别仍为 S 和 E1',
      !!jOld && jOld.code === 'S' && /侧门 S/.test(jOld.location || '')
      && !!jNew && jNew.code === 'E1' && /柳巷 38 号 E1/.test(jNew.location || ''),
      `old=${jOld && jOld.code} new=${jNew && jNew.code}`);
    check('复查套件无页面 JS 错误', net.pageErrors.length === 0, net.pageErrors.join(' | '));

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(RESULTS, '11-audit-both.png'), fullPage: true });
    await ctx.close();
  } finally {
    await browser.close();
  }
  return result;
}

// --- 报告落盘 ---------------------------------------------------------------
function writeReports(a, b, c, d, browserVersion) {
  const now = new Date().toISOString();
  const data = {
    generatedAt: now,
    environment: {
      viewport: '390x844',
      mobileEmulation: 'iPhone 13 (isMobile/hasTouch, DSF3)',
      chromium: browserVersion || 'playwright bundled chromium',
      node: process.version,
      baseUrl,
    },
    thresholdMs: { firstGuidance: 350, mapUpdatesInWindow: 65, frameGap: 100, keyLatency: 180 },
    checks,
    failures,
    timingRace: a,
    pending: b,
    drill: c,
    audit: d,
  };
  fs.writeFileSync(path.join(RESULTS, 'metrics.json'), JSON.stringify(data, null, 2));

  const fq = a.coldFirstQuery || {};
  const om = a.openMap || {};
  const ad = a.adjacent || {};
  const perf = c.perf || {};
  const kc = (perf.keyLatencies || {}).closed || {};
  const kr = (perf.keyLatencies || {}).restored || {};
  const md = [
    '# 街区派送 179-4 —— 临时绕行端到端核验报告',
    '',
    `生成时间：${now}`,
    `运行环境：${data.environment.chromium}；Node ${process.version}；视口 390×844（移动端模拟，冷开全新上下文/浏览器）`,
    `被测地址：${baseUrl}`,
    '',
    '## 1. 父任务回归：三步等待与地图响应数',
    '',
    '| 步骤 | 等待（页面内计时 ms） | 外部墙钟 ms | 本地图响应 | 累计地图响应 | 地图分区 |',
    '| --- | ---: | ---: | ---: | ---: | --- |',
    `| 首查：冷开后仅查有日期的柳巷旧单 #old（2024-03-12 → E1） | ${fq.appWaitMs ?? '—'} | ${fq.externalWallMs ?? '—'} | ${fq.mapResponsesAtGuidance ?? '—'}（指引前必须为 0） | ${fq.mapResponsesAtGuidance ?? '—'} | 无 |`,
    `| 打开街图：#map 当前入口分区 | ${om.appWaitMs ?? '—'} | ${om.externalWallMs ?? '—'} | ${om.delta ?? '—'} | ${om.total ?? '—'} | ${om.partition || '—'}（/map-e1.json，服务端模拟 450ms） |`,
    `| 继续查看相邻入口：地图内「点开相邻入口」 | ${ad.appWaitMs ?? '—'} | ${ad.externalWallMs ?? '—'} | ${ad.delta ?? '—'} | ${ad.total ?? '—'} | ${ad.partition || '—'}（/map-next.json，服务端模拟 450ms） |`,
    '',
    `竞态：H1 于竞态起点后 ${a.race?.h1ShownMsAfterRaceStart}ms 出现；H1 后闪回柳巷 ${a.race?.flashbackAfterH1Count} 次；代次守卫丢弃晚到响应 ${a.race?.staleDropped} 次。`,
    '',
    '## 2. 临时绕行演练（附件 80 条通知，390×844 Chromium 边拖动边播放）',
    '',
    `- 路况事件处置：**${JSON.stringify(c.drillEvents || {})}**（期望 应用2 · 合并77 · 丢弃1）；最终有效入口 **${(c.finalRoad || {}).entry}**（rev ${(c.finalRoad || {}).rev}）`,
    `- 首→末通知窗口内地图实际更新：**${perf.mapUpdatesInWindow} 次**（阈值 ≤65）`,
    `- 最长浏览器帧间隔：**${perf.frameMaxGapMs} ms**（阈值 ≤100）`,
    `- 关键通知①（rev2 两门关闭）→ 文字指引 **${kc.guidanceMs} ms** / 签收资格 **${kc.signMs} ms**（阈值 ≤180）`,
    `- 关键通知②（rev3 主门恢复）→ 文字指引 **${kr.guidanceMs} ms** / 签收资格 **${kr.signMs} ms**（阈值 ≤180）`,
    `- 拖动① N1 位移 (${c.drag1?.dx}, ${c.drag1?.dy}) ≈ 手势 (45, 30)；拖动② (${c.drag2?.dx}, ${c.drag2?.dy}) ≈ (-40, -25)；通知期间 N1 未移动`,
    '',
    '## 3. 两件的签收与换牌回查',
    '',
    '| 试件 | 当时走的门 | 真实地点（凭证原值） | 门牌归属 | 复查结论 |',
    '| --- | --- | --- | --- | --- |',
    `| PKG-LX-OLD-01（柳巷旧单 2024-03-12） | S（侧门，绕行） | 柳巷 38 号 侧门 S（围挡临时绕行入口，较 E1 多走 80 米） | E1（未改写） | 真实地点已保留 ✓ |`,
    `| PKG-LX-NEW-02（柳巷现址 2025-11-08） | E1（主门恢复后） | 柳巷 38 号 E1（原柳巷旧 12 号入口，换牌后位置未变） | E1 | 真实地点已保留 ✓ |`,
    '',
    `- 两门均关闭时的实际签收尝试：被拒且未上报（signAttempts 留痕 rejected/both-closed）`,
    `- 主门恢复后迟到的 rev1 侧门旧通知：被丢弃（stale=1），有效入口保持 E1`,
    `- /api/plate-audit：两件 locationRetained 均为 true；当前柳巷 12 号映射仍为 E2`,
    '',
    '## 4. 断言清单',
    '',
    '| 结果 | 断言 | 细节 |',
    '| --- | --- | --- |',
    ...checks.map((ck) => `| ${ck.pass ? '✅ PASS' : '❌ FAIL'} | ${ck.name} | ${(ck.detail || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').slice(0, 220)} |`),
    '',
    '## 5. 截图',
    '',
    ...['00-cold-workbench.png', '01-first-guidance.png', '02-map-e1.png', '03-adjacent-n1.png', '04-race-huai.png',
      '05-pending-review.png', '06-drill-sign-s.png', '07-drill-n1-selected.png', '08-drill-closed-rejected.png',
      '09-drill-restored-e1.png', '10-drill-sign-e1.png', '11-audit-both.png']
      .map((f) => `- [${f}](./${f})`),
    '',
    `结论：${failures.length === 0 ? '**全部断言通过**' : `**${failures.length} 条断言失败**`}。`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(RESULTS, 'verification-report.md'), md);
}

(async () => {
  let browserVersion = '';
  try {
    const b = await chromium.launch({ headless: true });
    browserVersion = b.version();
    await b.close();
  } catch (e) { browserVersion = 'unknown (' + e.message + ')'; }

  await startServer();
  let a = {}, b = {}, c = {}, d = {};
  try {
    a = await suiteTimingRace();
    b = await suitePending();
    c = await suiteDrill();
    d = await suiteAudit();
  } catch (e) {
    failures.push('HARNESS_EXCEPTION :: ' + (e.stack || e.message));
    console.error(e);
  } finally {
    writeReports(a, b, c, d, browserVersion);
    await stopServer();
  }
  console.log(`\n==== ${failures.length === 0 ? 'ALL CHECKS PASSED' : failures.length + ' CHECK(S) FAILED'} ====`);
  if (failures.length) { failures.forEach((f) => console.log(' - ' + f)); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
