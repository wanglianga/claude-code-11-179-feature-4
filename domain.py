"""街区派送 —— 门牌归属、试件签发日期判定、换牌复查与临时绕行的纯领域逻辑。

题目事实（question_id=179，父任务）：
- 柳巷旧 12 号后来换成 38 号，原入口 E1 始终未变；
- 再后来旧号“12”被重新分配给入口 E2（即现在的柳巷 12 号 = E2）；
- 槐巷 12 号始终通往 H1；
- 有签发日期的旧单，按签发当时的门牌归属辨认；
- 缺日期、且柳巷 / 槐巷两处都说得通的单，一律置为“待核”；
- 站点只公开入口指引（入口编码 + 公开指引文案）；
- 已签收件保留签收时的真实地点，换牌复查不得改写该地点。

本题（179-4）新增 —— 围挡期间临时绕行：
- 柳巷 38 号主门 E1 围挡施工期间，可改从侧门 S 实际送达（S 较 E1 多走 80 米）；
- 临时路况只决定“这次可走的入口”，不改写门牌归属，也不改写已签收件的真实地点；
- 路况通知带版本号 rev：只接受不旧于当前版本的通知（迟到旧版本丢弃），
  同版本同状态的通知幂等合并（不重复触发界面更新）；
- 演练脚本（data/road-events.json，80 条）：rev0=S（围挡中）→ rev2=closed
  （侧门暂停、两门均关闭）→ rev3=E1（主门恢复）；rev1 在恢复后迟到，须被丢弃。

本模块不依赖任何 Web 框架，便于单元测试与服务端共用。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from typing import Any

# --- 门牌换牌时间线（日期取题目事实对应的确定性模拟日期） -----------------

RENUMBER_DATE = "2024-09-01"   # 柳巷旧 12 号 -> 38 号，入口 E1 不变
REASSIGN_DATE = "2025-06-01"   # 旧号 12 重新分配给 E2


@dataclass(frozen=True)
class PlateEvent:
    date: str
    kind: str          # renumber（换牌） | reassign（旧号重分配）
    street: str
    detail: str


PLATE_TIMELINE: list[PlateEvent] = [
    PlateEvent(
        RENUMBER_DATE,
        "renumber",
        "柳巷",
        "柳巷旧 12 号换牌为 38 号；原入口 E1 位置与归属不变。",
    ),
    PlateEvent(
        REASSIGN_DATE,
        "reassign",
        "柳巷",
        "旧号“12”后来重新分配给入口 E2；此后柳巷 12 号 = E2。",
    ),
]

# 当前公开门牌 -> 入口（站点只公开入口级指引）
CURRENT_PLATES: list[dict[str, str]] = [
    {"street": "柳巷", "number": "38", "code": "E1", "label": "柳巷 38 号 E1"},
    {"street": "柳巷", "number": "12", "code": "E2", "label": "柳巷 12 号 E2（旧号重分配）"},
    {"street": "槐巷", "number": "12", "code": "H1", "label": "槐巷 12 号 H1"},
]


@dataclass(frozen=True)
class Entrance:
    code: str
    label: str               # 公开入口名称（与地图分区 label 对齐）
    street: str
    number: str | None
    guide: str               # 站点公开的入口指引
    real_location: str       # 签收时须保留的真实地点
    map_partition: str       # 对应历史地图分区文件名后缀


ENTRANCES: dict[str, Entrance] = {
    "E1": Entrance(
        code="E1",
        label="柳巷 38 号 E1",
        street="柳巷",
        number="38",
        guide="柳巷 38 号，入口 E1：街口转入柳巷前行约 120 米，门楣为 38 号牌的院门。",
        real_location="柳巷 38 号 E1（原柳巷旧 12 号入口，换牌后位置未变）",
        map_partition="e1",
    ),
    "E2": Entrance(
        code="E2",
        label="柳巷 12 号 E2",
        street="柳巷",
        number="12",
        guide="柳巷 12 号，入口 E2：旧号 12 重新分配后的现入口，位于柳巷中段。",
        real_location="柳巷 12 号 E2（2025-06 旧号重新分配后的入口）",
        map_partition="e1",
    ),
    "H1": Entrance(
        code="H1",
        label="槐巷 12 号 H1",
        street="槐巷",
        number="12",
        guide="槐巷 12 号，入口 H1：转入槐巷后第二处院门，门楣 12 号牌。",
        real_location="槐巷 12 号 H1",
        map_partition="h1",
    ),
    "N1": Entrance(
        code="N1",
        label="相邻入口 N1",
        street="柳巷·槐巷街口",
        number=None,
        guide="相邻入口 N1：与当前入口相邻，巷内步行可互通。",
        real_location="相邻入口 N1",
        map_partition="next",
    ),
    # 围挡期间的临时侧门：柳巷 38 号的绕行入口，不改变门牌归属（仍归 E1）
    "S": Entrance(
        code="S",
        label="柳巷 38 号 侧门 S",
        street="柳巷",
        number="38",
        guide="侧门 S：柳巷 38 号围挡期间的临时通行入口，较主门 E1 多走 80 米。",
        real_location="柳巷 38 号 侧门 S（围挡临时绕行入口，较 E1 多走 80 米）",
        map_partition="e1",
    ),
}

# --- 临时绕行（围挡路况）模型 -------------------------------------------------
#
# 路况只决定“这次可走的入口”，永远不改写门牌归属与已签收件的真实地点。

EXTRA_DISTANCE_M = 80            # 侧门 S 较主门 E1 多走的米数（data/road-map.json）
BASE_ENTRANCE = "E1"             # 柳巷 38 号的主门（门牌归属入口）
DETOUR_OF = {"S": "E1"}          # 临时绕行入口 -> 其服务的归属入口

# 路况条目（通知 entry 字段）-> 对 E1 归属单的有效入口；None = 两门均关闭
ROAD_ENTRY_EFFECT = {
    "S": "S",          # 围挡中：主门关闭，侧门 S 可实际送达
    "closed": None,    # 侧门暂停且主门亦关闭：本次不可签收
    "E1": "E1",        # 主门恢复：绕行结束
}

ROAD_ENTRY_TEXT = {
    "S": "围挡施工：主门 E1 临时关闭，请改走侧门 S（较 E1 多走 80 米）。",
    "closed": "侧门暂停：主门 E1 与侧门 S 均关闭，本次不可签收。",
    "E1": "主门 E1 已恢复通行，临时绕行结束。",
}

# 演练初始路况：围挡进行中（对应通知版本 rev 0）
INITIAL_ROAD_STATE = {"rev": 0, "entry": "S"}


def apply_road_event(state: dict, event: dict) -> tuple[dict, str]:
    """把一条路况通知应用到当前状态，返回 (新状态, 处置)。

    处置取值：
      - "applied"   ：版本更新且有效入口发生变化；
      - "coalesced" ：同版本同状态（或版本前进但有效入口不变），幂等合并；
      - "stale"     ：迟到旧版本（rev 小于当前），丢弃，绝不可回退有效入口。
    """
    rev = int(event.get("rev", -1))
    entry = event.get("entry")
    if entry not in ROAD_ENTRY_EFFECT:
        return state, "stale"
    if rev < state["rev"]:
        return state, "stale"
    if rev == state["rev"] and entry == state["entry"]:
        return state, "coalesced"
    new_state = {"rev": rev, "entry": entry}
    if ROAD_ENTRY_EFFECT[entry] == ROAD_ENTRY_EFFECT[state["entry"]]:
        return new_state, "coalesced"
    return new_state, "applied"


def effective_entrance(resolved_code: str | None, road_entry: str) -> str | None:
    """按当前路况计算某归属入口“这次实际可走的入口”。

    绕行只覆盖柳巷 38 号（归属 E1）的围挡；其余入口不受本次路况影响。
    返回 None 表示当前两门均关闭、本次不可签收。
    """
    if resolved_code != BASE_ENTRANCE:
        return resolved_code
    return ROAD_ENTRY_EFFECT.get(road_entry)


def replay_road_events(events: list[dict], initial: dict | None = None) -> dict:
    """离线回放整段通知脚本（演练/单测用），返回统计与最终状态。"""
    state = dict(initial or INITIAL_ROAD_STATE)
    stats = {"applied": 0, "coalesced": 0, "stale": 0, "received": 0}
    for ev in events:
        state, how = apply_road_event(state, ev)
        stats["received"] += 1
        stats[how] += 1
    return {"state": state, **stats}


@dataclass(frozen=True)
class SampleOrder:
    kind: str                # 与实验室 /lookup?kind= 的五个试件一一对应
    order_id: str
    title: str
    printed_address: str     # 面单上的原始地址文字
    issue_date: str | None   # 签发日期（ISO）；None = 缺日期
    scenario: str            # 用于验证脚本的场景名
    note: str


ORDERS: list[SampleOrder] = [
    SampleOrder(
        kind="old",
        order_id="PKG-LX-OLD-01",
        title="柳巷旧单（有日期）",
        printed_address="柳巷 12 号（旧门牌）",
        issue_date="2024-03-12",
        scenario="dated-old-liuxiang",
        note="签发于换牌与旧号重分配之前：当时柳巷 12 号即 E1；该入口后改挂 38 号牌，E1 未变。",
    ),
    SampleOrder(
        kind="new",
        order_id="PKG-LX-NEW-02",
        title="柳巷现址",
        printed_address="柳巷 38 号",
        issue_date="2025-11-08",
        scenario="current-liuxiang-38",
        note="面单已是换牌后的现址 柳巷 38 号，对应 E1。",
    ),
    SampleOrder(
        kind="huai",
        order_id="PKG-HX-OLD-03",
        title="槐巷旧单（有日期）",
        printed_address="槐巷 12 号",
        issue_date="2024-05-20",
        scenario="dated-old-huaixiang",
        note="槐巷 12 号门牌从未变更，始终通往 H1。",
    ),
    SampleOrder(
        kind="unknown",
        order_id="PKG-UNKNOWN-04",
        title="日期不明单",
        printed_address="12 号（街名与签发日期均缺失）",
        issue_date=None,
        scenario="undated-ambiguous",
        note="缺签发日期：柳巷 12 号在旧单时期归属 E1（今 38 号）、重分配后归属 E2，槐巷 12 号归属 H1，两处街巷都说得通。",
    ),
    SampleOrder(
        kind="reused",
        order_id="PKG-LX-REUSE-05",
        title="旧号重新分配单",
        printed_address="柳巷 12 号（旧号新用）",
        issue_date="2026-09-02",
        scenario="reused-number-e2",
        note="签发于 2025-06 旧号重分配之后：此时柳巷 12 号按当时归属辨认 = E2。",
    ),
]

ORDER_BY_KIND: dict[str, SampleOrder] = {o.kind: o for o in ORDERS}

# 兼容旧实验室协议：/lookup?kind= 返回的裸编码（保持原延迟与取值）
LEGACY_LOOKUP_CODES: dict[str, str] = {
    "old": "E1",
    "new": "E1",
    "huai": "H1",
    "unknown": "待核",
    "reused": "E2",
}

PENDING = "待核"


def _parse_iso(d: str | None) -> date | None:
    if not d:
        return None
    return date.fromisoformat(d)


def resolve_order(order: SampleOrder) -> dict[str, Any]:
    """按签发日期约束解析一个试件，返回可直接渲染/上报的结果字典。

    返回 status:
      - "guidance"：唯一归属，code 为入口编码；
      - "pending_review"：缺日期且多处可通，code=None，candidates 给出候选入口。
    """
    d = _parse_iso(order.issue_date)

    # 1) 缺日期的歧义单：必须待核（题目硬性规则）
    if d is None:
        return {
            "kind": order.kind,
            "orderId": order.order_id,
            "status": "pending_review",
            "code": None,
            "result": PENDING,
            "candidates": ["E1", "E2", "H1"],
            "candidateLabels": [ENTRANCES[c].label for c in ("E1", "E2", "H1")],
            "basis": order.note,
            "issueDate": None,
            "printedAddress": order.printed_address,
        }

    addr = order.printed_address

    # 2) 槐巷 12 号：门牌未变，任何有日期的单子都指向 H1
    if "槐巷" in addr:
        code = "H1"
        basis = f"签发日期 {order.issue_date}；槐巷 12 号始终通往 H1，按当时归属辨认 → H1。"
        return _guidance(order, code, basis)

    # 3) 柳巷 38 号（换牌后的新号）：E1
    if "柳巷" in addr and "38" in addr:
        code = "E1"
        basis = f"签发日期 {order.issue_date}；柳巷 38 号即换牌后的 E1 入口（原旧 12 号）。"
        return _guidance(order, code, basis)

    # 4) 柳巷 12 号：以签发日期对照换牌/重分配时间线
    if "柳巷" in addr and "12" in addr:
        if d < date.fromisoformat(REASSIGN_DATE):
            # 重分配之前，“柳巷 12 号”对应的物理入口是 E1
            # （2024-09 换牌为 38 号，但 E1 入口未变）。
            code = "E1"
            if d < date.fromisoformat(RENUMBER_DATE):
                when = "签发于换牌之前，当时柳巷 12 号就是 E1"
            else:
                when = "签发于换牌之后、旧号重分配之前，旧 12 号已改挂 38 号，入口仍为 E1"
            basis = (
                f"签发日期 {order.issue_date}；{when}。"
                f"按签发当时归属辨认 → E1（现公开门牌为柳巷 38 号，E1 未变）。"
            )
            return _guidance(order, code, basis)
        code = "E2"
        basis = (
            f"签发日期 {order.issue_date}；晚于 {REASSIGN_DATE} 旧号重分配，"
            f"此时柳巷 12 号已分给 E2，按当时归属辨认 → E2。"
        )
        return _guidance(order, code, basis)

    # 5) 兜底：理论上不会到达；保守置待核
    return {
        "kind": order.kind,
        "orderId": order.order_id,
        "status": "pending_review",
        "code": None,
        "result": PENDING,
        "candidates": ["E1", "E2", "H1"],
        "candidateLabels": [ENTRANCES[c].label for c in ("E1", "E2", "H1")],
        "basis": f"地址信息不足，无法按日期归属：{order.printed_address}",
        "issueDate": order.issue_date,
        "printedAddress": order.printed_address,
    }


def _guidance(order: SampleOrder, code: str, basis: str) -> dict[str, Any]:
    e = ENTRANCES[code]
    return {
        "kind": order.kind,
        "orderId": order.order_id,
        "status": "guidance",
        "code": code,
        "result": code,  # 与旧 /lookup 裸编码协议保持一致
        "entrance": {
            "code": e.code,
            "label": e.label,
            "street": e.street,
            "number": e.number,
            "guide": e.guide,
            "realLocation": e.real_location,
            "mapPartition": e.map_partition,
        },
        "basis": basis,
        "issueDate": order.issue_date,
        "printedAddress": order.printed_address,
        "title": order.title,
    }


def resolve_kind(kind: str) -> dict[str, Any]:
    """服务端 /api/resolve?kind= 入口。"""
    order = ORDER_BY_KIND.get(kind)
    if order is None:
        raise KeyError(kind)
    return resolve_order(order)


def plate_audit(journal_rows: list[dict[str, Any]]) -> dict[str, Any]:
    """签收后换牌复查：把已签收记录的真实地点与当前门牌映射并排比对。

    关键不变量：已签收行里的 location/code 是签收时写入的真实地点，
    复查只读比对，绝不回写。

    绕行件（179-4）：签收行的 code 是“当时实际走的门”（可能是侧门 S），
    resolvedCode 是签收时按签发日期判定的门牌归属（围挡不改归属）。
    复查一致性 = 真实地点留存，且满足二者之一：
      a) 实际走的门 == 按签发日期的当时归属（常规件）；
      b) 实际走的门是该归属的合法临时绕行入口（DETOUR_OF），
         且签收时记录的归属与今日复查归属一致（绕行件）。
    """
    records: list[dict[str, Any]] = []
    for row in journal_rows:
        if row.get("status") != "signed" and "location" not in row:
            continue
        code = row.get("code")
        entrance = ENTRANCES.get(code) if code else None
        # 该签收单若按其签发日期重判，应得到的当时归属（用于复查对照）
        order = ORDER_BY_KIND.get(row.get("kind", ""))
        recheck = resolve_order(order) if order else None
        recheck_code = (recheck or {}).get("code")
        resolved_at_sign = row.get("resolvedCode") or recheck_code
        detour_of = DETOUR_OF.get(code or "")
        is_detour = bool(
            row.get("detour")
            and detour_of
            and detour_of == recheck_code
            and resolved_at_sign == recheck_code
        )
        is_normal = bool(code and recheck_code and code == recheck_code)
        records.append(
            {
                "id": row.get("id"),
                "kind": row.get("kind"),
                "orderTitle": row.get("orderTitle"),
                "printedAddress": row.get("printedAddress"),
                "issueDate": row.get("issueDate"),
                "signedAt": row.get("signedAt"),
                "storedCode": code,
                "storedLocation": row.get("location")
                or (entrance.real_location if entrance else None),
                "storedLabel": row.get("entranceName")
                or (entrance.label if entrance else None),
                "recheckCode": recheck_code,
                "recheckStatus": (recheck or {}).get("status"),
                # 当时走的是哪扇门（签收时的真实入口，供“查门”）
                "doorAtSignTime": code,
                "detour": is_detour,
                "detourOf": detour_of if is_detour else None,
                "roadRev": row.get("roadRev"),
                # 真实地点是否仍与“按签发日期的当时归属”一致（未被换牌/路况改写）
                "locationRetained": bool(
                    code and row.get("location") and (is_normal or is_detour)
                ),
            }
        )
    return {
        "timeline": [vars(e) for e in PLATE_TIMELINE],
        "currentPlates": CURRENT_PLATES,
        "records": records,
        "detour": {
            "extraDistanceM": EXTRA_DISTANCE_M,
            "detourOf": DETOUR_OF,
            "note": "临时路况只改变本次可走的入口，不改写门牌归属与已签收件的真实地点。",
        },
        "policy": "已签收件保留签收时真实地点；换牌复查只比对、不改写。",
    }


def public_catalog() -> list[dict[str, Any]]:
    """站点公开的入口指引目录（不含任何收件人隐私）。"""
    return [
        {
            "code": e.code,
            "label": e.label,
            "street": e.street,
            "number": e.number,
            "guide": e.guide,
            "mapPartition": e.map_partition,
        }
        for e in ENTRANCES.values()
    ]
