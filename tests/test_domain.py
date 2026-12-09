"""domain.py 门牌归属规则的单元测试（stdlib unittest，无第三方依赖）。

运行：
    /opt/python-3.12/bin/python3 -m unittest discover -s tests -v
或：
    python tests/test_domain.py
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import domain  # noqa: E402


class TestAttribution(unittest.TestCase):
    def test_dated_liuxiang_old_order_before_renumber_is_e1(self):
        r = domain.resolve_kind("old")
        self.assertEqual(r["status"], "guidance")
        self.assertEqual(r["code"], "E1")
        self.assertIn("柳巷 38 号 E1", r["entrance"]["label"])
        self.assertIn("2024-03-12", r["basis"])

    def test_current_liuxiang_38_is_e1(self):
        r = domain.resolve_kind("new")
        self.assertEqual(r["code"], "E1")
        self.assertEqual(r["entrance"]["mapPartition"], "e1")

    def test_dated_huaixiang_12_is_h1(self):
        r = domain.resolve_kind("huai")
        self.assertEqual(r["status"], "guidance")
        self.assertEqual(r["code"], "H1")
        self.assertEqual(r["entrance"]["mapPartition"], "h1")

    def test_undated_ambiguous_must_be_pending(self):
        r = domain.resolve_kind("unknown")
        self.assertEqual(r["status"], "pending_review")
        self.assertIsNone(r["code"])
        self.assertEqual(r["result"], "待核")
        self.assertEqual(set(r["candidates"]), {"E1", "E2", "H1"})

    def test_dated_reused_number_after_reassignment_is_e2(self):
        r = domain.resolve_kind("reused")
        self.assertEqual(r["status"], "guidance")
        self.assertEqual(r["code"], "E2")
        self.assertIn("2025-06", r["basis"])

    def test_legacy_lookup_codes_match_fixture_protocol(self):
        self.assertEqual(
            domain.LEGACY_LOOKUP_CODES,
            {"old": "E1", "new": "E1", "huai": "H1", "unknown": "待核", "reused": "E2"},
        )

    def test_plate_timeline_order(self):
        dates = [e.date for e in domain.PLATE_TIMELINE]
        self.assertEqual(dates, sorted(dates))
        self.assertEqual(domain.PLATE_TIMELINE[0].kind, "renumber")
        self.assertEqual(domain.PLATE_TIMELINE[1].kind, "reassign")

    def test_audit_keeps_signed_real_location(self):
        journal = [
            {
                "id": "PKG-LX-OLD-01",
                "kind": "old",
                "orderTitle": "柳巷旧单（有日期）",
                "printedAddress": "柳巷 12 号（旧门牌）",
                "issueDate": "2024-03-12",
                "code": "E1",
                "entranceName": "柳巷 38 号 E1",
                "location": "柳巷 38 号 E1（原柳巷旧 12 号入口，换牌后位置未变）",
                "status": "signed",
                "signedAt": "2026-12-09T10:00:00+08:00",
            }
        ]
        audit = domain.plate_audit(journal)
        rec = audit["records"][0]
        self.assertEqual(rec["storedCode"], "E1")
        self.assertTrue(rec["locationRetained"])
        self.assertIn("柳巷 38 号", rec["storedLocation"])
        # 当前门牌映射里 柳巷12 已经是 E2 —— 复查不得把签收记录改成 E2
        current_12 = [p for p in audit["currentPlates"] if p["street"] == "柳巷" and p["number"] == "12"][0]
        self.assertEqual(current_12["code"], "E2")
        self.assertNotEqual(rec["storedCode"], current_12["code"])

    def test_catalog_only_public_entrance_guidance(self):
        cat = domain.public_catalog()
        codes = {c["code"] for c in cat}
        self.assertEqual(codes, {"E1", "E2", "H1", "N1", "S"})
        for item in cat:
            self.assertTrue(item["guide"])
            self.assertNotIn("phone", item)
            self.assertNotIn("recipient", item)


class TestRoadDetour(unittest.TestCase):
    """179-4 临时绕行：路况只决定本次可走的入口，不改归属、不改真实地点。"""

    def test_effective_entrance_by_road_entry(self):
        self.assertEqual(domain.effective_entrance("E1", "S"), "S")
        self.assertIsNone(domain.effective_entrance("E1", "closed"))
        self.assertEqual(domain.effective_entrance("E1", "E1"), "E1")

    def test_detour_only_covers_liuxiang_38(self):
        # 其余入口不受本次围挡路况影响
        for entry in ("S", "closed", "E1"):
            self.assertEqual(domain.effective_entrance("H1", entry), "H1")
            self.assertEqual(domain.effective_entrance("E2", entry), "E2")

    def test_road_event_version_rules(self):
        st = dict(domain.INITIAL_ROAD_STATE)  # rev0 / S（围挡初始）
        # 同版本同状态：幂等合并
        st, how = domain.apply_road_event(st, {"rev": 0, "entry": "S"})
        self.assertEqual(how, "coalesced")
        # 版本前进且状态变化：应用
        st, how = domain.apply_road_event(st, {"rev": 2, "entry": "closed"})
        self.assertEqual(how, "applied")
        self.assertEqual(st, {"rev": 2, "entry": "closed"})
        # 迟到旧版本：丢弃，不得回退有效入口
        st2, how = domain.apply_road_event(st, {"rev": 1, "entry": "S"})
        self.assertEqual(how, "stale")
        self.assertEqual(st2, {"rev": 2, "entry": "closed"})
        # 主门恢复
        st, how = domain.apply_road_event(st, {"rev": 3, "entry": "E1"})
        self.assertEqual(how, "applied")
        self.assertEqual(st, {"rev": 3, "entry": "E1"})
        # 恢复后再迟到的侧门旧通知：丢弃
        st, how = domain.apply_road_event(st, {"rev": 1, "entry": "S"})
        self.assertEqual(how, "stale")
        self.assertEqual(st["entry"], "E1")

    def test_replay_fixture_80_events(self):
        """附件演练脚本：80 条 → 应用 2、合并 77、丢弃 1，最终 E1。"""
        import json
        from pathlib import Path

        events = json.loads(
            (Path(__file__).resolve().parent.parent / "data" / "road-events.json")
            .read_text(encoding="utf-8")
        )
        self.assertEqual(len(events), 80)
        r = domain.replay_road_events(events)
        self.assertEqual(r["received"], 80)
        self.assertEqual(r["applied"], 2)      # rev2 关闭、rev3 恢复
        self.assertEqual(r["coalesced"], 77)   # 54 条 rev0 + 14 条 rev2 + 9 条 rev3 重复
        self.assertEqual(r["stale"], 1)        # 迟到的 rev1
        self.assertEqual(r["state"], {"rev": 3, "entry": "E1"})

    def test_audit_detour_sign_at_s_retained(self):
        """绕行件：实际走的门是 S，归属仍是 E1，真实地点保留。"""
        rows = [
            {
                "id": "PKG-LX-OLD-01", "kind": "old", "orderTitle": "柳巷旧单（有日期）",
                "printedAddress": "柳巷 12 号（旧门牌）", "issueDate": "2024-03-12",
                "code": "S", "resolvedCode": "E1", "detour": True, "roadRev": 0,
                "entranceName": "柳巷 38 号 侧门 S",
                "location": "柳巷 38 号 侧门 S（围挡临时绕行入口，较 E1 多走 80 米）",
                "status": "signed", "signedAt": "2026-12-09T08:00:00+00:00",
            },
            {
                "id": "PKG-LX-NEW-02", "kind": "new", "orderTitle": "柳巷现址",
                "printedAddress": "柳巷 38 号", "issueDate": "2025-11-08",
                "code": "E1", "resolvedCode": "E1", "detour": False, "roadRev": 3,
                "entranceName": "柳巷 38 号 E1",
                "location": "柳巷 38 号 E1（原柳巷旧 12 号入口，换牌后位置未变）",
                "status": "signed", "signedAt": "2026-12-09T08:05:00+00:00",
            },
        ]
        audit = domain.plate_audit(rows)
        self.assertEqual(len(audit["records"]), 2)
        r1, r2 = audit["records"]
        # 第一件：实际签收地点仍为 S（绕行件）
        self.assertEqual(r1["storedCode"], "S")
        self.assertEqual(r1["doorAtSignTime"], "S")
        self.assertIn("侧门 S", r1["storedLocation"])
        self.assertTrue(r1["detour"])
        self.assertEqual(r1["detourOf"], "E1")
        self.assertEqual(r1["recheckCode"], "E1")   # 归属未被路况改写
        self.assertTrue(r1["locationRetained"])
        # 第二件：实际签收地点仍为 E1（主门恢复后）
        self.assertEqual(r2["storedCode"], "E1")
        self.assertFalse(r2["detour"])
        self.assertTrue(r2["locationRetained"])
        # 换牌映射依旧：当前柳巷 12 号 = E2，与两件真实地点无关
        cur12 = [p for p in audit["currentPlates"] if p["street"] == "柳巷" and p["number"] == "12"][0]
        self.assertEqual(cur12["code"], "E2")

    def test_audit_rejects_forged_detour(self):
        """绕行标志不得被滥用：归属对不上的“绕行”不算地点保留。"""
        rows = [
            {
                "id": "PKG-LX-OLD-01", "kind": "old", "issueDate": "2024-03-12",
                "code": "S", "resolvedCode": "E2",   # 伪造：签收时归属不可能是 E2
                "detour": True, "location": "柳巷 38 号 侧门 S", "status": "signed",
            }
        ]
        rec = domain.plate_audit(rows)["records"][0]
        self.assertFalse(rec["detour"])
        self.assertFalse(rec["locationRetained"])

    def test_s_entrance_is_public_detour_of_e1(self):
        s = domain.ENTRANCES["S"]
        self.assertEqual(s.street, "柳巷")
        self.assertEqual(s.number, "38")
        self.assertIn("80", s.guide)
        self.assertEqual(domain.DETOUR_OF, {"S": "E1"})
        self.assertEqual(domain.EXTRA_DISTANCE_M, 80)


if __name__ == "__main__":
    unittest.main(verbosity=2)
