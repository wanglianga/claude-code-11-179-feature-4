# 街区派送 179-4 —— 临时绕行端到端核验报告

生成时间：2026-12-09T08:58:33.465Z
运行环境：159.0.8154.6；Node v22.14.0；视口 390×844（移动端模拟，冷开全新上下文/浏览器）
被测地址：http://127.0.0.1:44359

## 1. 父任务回归：三步等待与地图响应数

| 步骤 | 等待（页面内计时 ms） | 外部墙钟 ms | 本地图响应 | 累计地图响应 | 地图分区 |
| --- | ---: | ---: | ---: | ---: | --- |
| 首查：冷开后仅查有日期的柳巷旧单 #old（2024-03-12 → E1） | 204 | 239 | 0（指引前必须为 0） | 0 | 无 |
| 打开街图：#map 当前入口分区 | 476 | 868 | 1 | 1 | e1（/map-e1.json，服务端模拟 450ms） |
| 继续查看相邻入口：地图内「点开相邻入口」 | 463 | 819 | 1 | 2 | next（/map-next.json，服务端模拟 450ms） |

竞态：H1 于竞态起点后 108ms 出现；H1 后闪回柳巷 0 次；代次守卫丢弃晚到响应 1 次。

## 2. 临时绕行演练（附件 80 条通知，390×844 Chromium 边拖动边播放）

- 路况事件处置：**{"received":80,"applied":2,"coalesced":77,"stale":1}**（期望 应用2 · 合并77 · 丢弃1）；最终有效入口 **E1**（rev 3）
- 首→末通知窗口内地图实际更新：**25 次**（阈值 ≤65）
- 最长浏览器帧间隔：**16.8 ms**（阈值 ≤100）
- 关键通知①（rev2 两门关闭）→ 文字指引 **15.8 ms** / 签收资格 **15.8 ms**（阈值 ≤180）
- 关键通知②（rev3 主门恢复）→ 文字指引 **10.4 ms** / 签收资格 **10.4 ms**（阈值 ≤180）
- 拖动① N1 位移 (44, 30) ≈ 手势 (45, 30)；拖动② (-39, -25) ≈ (-40, -25)；通知期间 N1 未移动

## 3. 两件的签收与换牌回查

| 试件 | 当时走的门 | 真实地点（凭证原值） | 门牌归属 | 复查结论 |
| --- | --- | --- | --- | --- |
| PKG-LX-OLD-01（柳巷旧单 2024-03-12） | S（侧门，绕行） | 柳巷 38 号 侧门 S（围挡临时绕行入口，较 E1 多走 80 米） | E1（未改写） | 真实地点已保留 ✓ |
| PKG-LX-NEW-02（柳巷现址 2025-11-08） | E1（主门恢复后） | 柳巷 38 号 E1（原柳巷旧 12 号入口，换牌后位置未变） | E1 | 真实地点已保留 ✓ |

- 两门均关闭时的实际签收尝试：被拒且未上报（signAttempts 留痕 rejected/both-closed）
- 主门恢复后迟到的 rev1 侧门旧通知：被丢弃（stale=1），有效入口保持 E1
- /api/plate-audit：两件 locationRetained 均为 true；当前柳巷 12 号映射仍为 E2

## 4. 断言清单

| 结果 | 断言 | 细节 |
| --- | --- | --- |
| ✅ PASS | 冷开加载后、查询前地图分区响应数为 0 | mapResponses=0 |
| ✅ PASS | 首查指引编码为 E1（柳巷旧单按 2024-03 签发归属 E1） | {"orderId":"PKG-LX-OLD-01","kind":"old","code":"E1","pending":false,"latencyMs":204,"effective":"S"} |
| ✅ PASS | 首条可用指引在确认查询后 ≤350ms（页面内计时，题面口径） | 204ms（网络层 old 请求 202ms，主要为服务端 200ms 模拟延迟） |
| ✅ PASS | 首查网络请求确为 /lookup?kind=old 且耗时与 200ms 节拍一致（未等待地图） | networkOldMs=202 |
| ✅ PASS | 外部墙钟（Playwright 可信点击+轮询，含动作调度开销）为合理上限 ≤800ms | 239ms |
| ✅ PASS | 首条指引出现前 /map-*.json 响应数为 0 | mapResponses=0 |
| ✅ PASS | 冷首查无页面 JS 错误 |  |
| ✅ PASS | 打开街图等待约 450ms 且记录到等待值 | 476ms |
| ✅ PASS | 打开街图本步地图响应数=1（/map-e1.json） | {"waitMs":476,"delta":1,"total":1,"partition":"e1"} |
| ✅ PASS | 打开街图后累计地图响应=1 | total=1 |
| ✅ PASS | 网络层确实收到 /map-e1.json 200 | {"url":"/map-e1.json","status":200,"t":1796806703451} |
| ✅ PASS | 街图内可点开当前入口 E1 并显示指引 | 已点开 柳巷 38 号 E1：柳巷 38 号，入口 E1：街口转入柳巷前行约 120 米，门楣为 38 号牌的院门。 |
| ✅ PASS | 点开已加载的当前入口不新增地图响应 | mapResponses=1 |
| ✅ PASS | 查看相邻入口等待约 450ms | 463ms |
| ✅ PASS | 相邻入口本步地图响应数=1（/map-next.json） | {"waitMs":463,"delta":1,"total":2,"partition":"next"} |
| ✅ PASS | 查看相邻入口后累计地图响应=2 | total=2 |
| ✅ PASS | 网络层确实收到 /map-next.json 200 | {"url":"/map-next.json","status":200,"t":1796806704654} |
| ✅ PASS | 相邻分区内可点开 N1 入口 | 已点开 相邻入口 N1：相邻入口 N1：与当前入口相邻，巷内步行可互通。 |
| ✅ PASS | 竞态：槐巷 H1 结果出现 | final=H1 |
| ✅ PASS | 竞态：H1 出现后 800ms 内未闪回柳巷 E1 | flashback=0, transitions=H1 |
| ✅ PASS | 竞态：晚到的柳巷响应被代次守卫丢弃（staleDropped≥1） | staleDropped=1 |
| ✅ PASS | 竞态：网络层可见 old 响应晚于 huai 响应（两次响应确在途） | old@1796806705352 huai@1796806705242 |
| ✅ PASS | 竞态过程无页面 JS 错误 |  |
| ✅ PASS | 冷首查重复#1 ≤350ms 且零地图 | app=203ms wall=239ms maps=0 |
| ✅ PASS | 冷首查重复#2 ≤350ms 且零地图 | app=203ms wall=252ms maps=0 |
| ✅ PASS | 待核单显示「待核」结论 |  |
| ✅ PASS | 待核单同时列出柳巷(E1/E2)与槐巷(H1)候选 |  |
| ✅ PASS | 待核单点击签收被拦截并提示复核 | 该单缺签发日期且柳巷 / 槐巷两处都说得通，已置「待核」，须站点复核确认后才能签收。 |
| ✅ PASS | 待核记录已 POST /sync 并出现在 /journal（status=pending_review） | {"id":"PKG-UNKNOWN-04","kind":"unknown","orderTitle":"日期不明单","printedAddress":"12 号（街名与签发日期均缺失）","issueDate":null,"candidates":["E1","E2","H1"],"status":"pending_review","submittedBy":"D179（派送员）","submittedAt":"2026-12-0 |
| ✅ PASS | 待核套件无页面 JS 错误 |  |
| ✅ PASS | 演练初始路况为围挡 v0/S（侧门可通行） | state={"rev":0,"entry":"S"} status=路况 v0 · 围挡施工：主门 E1 临时关闭，请改走侧门 S（较 E1 多走  |
| ✅ PASS | 绕行街图已加载北/南两条路线与 E1/S/N1 三点 | routes=north,south extra=80 |
| ✅ PASS | 旧单指引：归属 E1 且提示本次绕行侧门 S（多走 80 米） | 路况 v0 · 围挡绕行：本次请走侧门 S（较 E1 多走 80 米）；门牌归属 E1 不变。 |
| ✅ PASS | 签收按钮提示本次绕行侧门 S | 确认签收（绕行侧门 S） |
| ✅ PASS | 第一件（柳巷旧单）实际签收地点为侧门 S | code=S loc=真实地点：柳巷 38 号 侧门 S（围挡临时绕行入口，较 E1 多走 80 米） |
| ✅ PASS | 凭证同时记录当时走的门 S 与门牌归属 E1（未改写） | 门牌归属E1（未因路况改写） |
| ✅ PASS | /journal 第一件：code=S、归属 resolvedCode=E1、detour=true、roadRev=0 | {"code":"S","resolved":"E1","detour":true,"rev":0} |
| ✅ PASS | 柳巷现址单归属 E1、当前有效入口为 S | data-code=E1 data-effective=S |
| ✅ PASS | N1 被设为观察对象（仅观察，不作为签收入口） | 观察对象：相邻入口 N1 — 与 E1 / S 相邻，巷内步行互通（仅观察，不作为本次签收入口）。 |
| ✅ PASS | 通知到达不移动 N1（仅正常手势能移动它） | before={"x":293,"y":61} after={"x":293,"y":61} |
| ✅ PASS | rev0 重复通知被幂等合并（窗口内尚无路况触发的地图更新） | {"received":17,"applied":0,"coalesced":17,"stale":0} |
| ✅ PASS | 拖动手势使 N1 随图平移（位移≈手势位移） | N1 位移=(44,30) 手势=(45,30) |
| ✅ PASS | 关键通知①后文字指引变为「两门均关闭」 | 路况 v2 · 侧门暂停：主门 E1 与侧门 S 均关闭，本次不可签收。 |
| ✅ PASS | 签收资格随路况关闭（按钮警示态） | {"text":"两门关闭 · 不可签收","cls":"sign-blocked","aria":"true"} |
| ✅ PASS | 两门均关闭时实际尝试签收被拒（明确提示、不上报） | attempt={"t":3209,"orderId":"PKG-LX-NEW-02","result":"rejected","reason":"both-closed","rev":2} journal=2→2 |
| ✅ PASS | 第二次拖动 N1 仍随手势平移 | N1 位移=(-39,-25) 手势=(-40,-25) |
| ✅ PASS | 80 条通知全部到达：应用 2 · 合并 77 · 丢弃 1 | {"received":80,"applied":2,"coalesced":77,"stale":1} |
| ✅ PASS | 主门恢复后有效入口为 E1（迟到 rev1 侧门旧通知被丢弃） | {"rev":3,"entry":"E1"} |
| ✅ PASS | 关键通知②后文字指引变为「主门 E1 已恢复」 | 路况 v3 · 主门 E1 已恢复通行，临时绕行结束。 |
| ✅ PASS | 首→末通知窗口内地图实际更新 ≤65 次 | 25 次 |
| ✅ PASS | 最长浏览器帧间隔 ≤100ms | 16.8ms |
| ✅ PASS | 关键通知①（关闭）到文字指引与签收资格变化均 ≤180ms | 指引 15.8ms / 资格 15.8ms |
| ✅ PASS | 关键通知②（恢复）到文字指引与签收资格变化均 ≤180ms | 指引 10.4ms / 资格 10.4ms |
| ✅ PASS | 80 条通知后 N1 仍保持选中 | selected=N1 |
| ✅ PASS | 北/南两条路线仍可查看 | north=北线：街口 → E1（主门）→ N1 方向；用于 south=南线：街口 → 侧门 S；围挡期间实际送达路线， |
| ✅ PASS | 主门恢复后签收按钮指向 E1 | 确认签收（主门 E1） |
| ✅ PASS | 第二件（柳巷现址单）实际签收地点为 E1 | code=E1 |
| ✅ PASS | /journal 第二件：code=E1、detour=false、roadRev=3 | {"code":"E1","detour":false,"rev":3} |
| ✅ PASS | 演练套件无页面 JS 错误 |  |
| ✅ PASS | 演练套件无意外 console error |  |
| ✅ PASS | 复查面板展示换牌时间线（2024-09 换38 / 2025-06 12号重分配 E2） |  |
| ✅ PASS | 复查面板：两件均「真实地点已保留 ✓」 | badges=2 |
| ✅ PASS | 复查面板可查到两件当时走的门分别为 S 与 E1 | 当时走的门（签收真实入口）：柳巷 38 号 侧门 S（S） · 临时绕行（归属 E1 不变，多走 80 米） |
| ✅ PASS | /api/plate-audit：第一件 storedCode=S、detourOf=E1、locationRetained=true | {"stored":"S","detourOf":"E1","retained":true} |
| ✅ PASS | /api/plate-audit：第二件 storedCode=E1、locationRetained=true | {"stored":"E1","retained":true} |
| ✅ PASS | 当前柳巷12映射仍为 E2（换牌归属不受路况与签收影响） | {"street":"柳巷","number":"12","code":"E2","label":"柳巷 12 号 E2（旧号重分配）"} |
| ✅ PASS | /journal 两件留痕：实际签收地点分别仍为 S 和 E1 | old=S new=E1 |
| ✅ PASS | 复查套件无页面 JS 错误 |  |

## 5. 截图

- [00-cold-workbench.png](./00-cold-workbench.png)
- [01-first-guidance.png](./01-first-guidance.png)
- [02-map-e1.png](./02-map-e1.png)
- [03-adjacent-n1.png](./03-adjacent-n1.png)
- [04-race-huai.png](./04-race-huai.png)
- [05-pending-review.png](./05-pending-review.png)
- [06-drill-sign-s.png](./06-drill-sign-s.png)
- [07-drill-n1-selected.png](./07-drill-n1-selected.png)
- [08-drill-closed-rejected.png](./08-drill-closed-rejected.png)
- [09-drill-restored-e1.png](./09-drill-restored-e1.png)
- [10-drill-sign-e1.png](./10-drill-sign-e1.png)
- [11-audit-both.png](./11-audit-both.png)

结论：**全部断言通过**。
