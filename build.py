"""可重建发布构建（题目 179-4）：src/ + data/ → dist/，字节级可重建。

用法：
    python build.py            # 校验数据文件 → 组装 dist/ → 写发布清单 → 复核
    python build.py --check    # 只校验：dist/ 与源文件是否一致（不写盘）

设计：
- 数据文件（data/*.json）逐字节来自题目附件 fixture.zip，构建时用
  manifest.json 固定的 sha256 校验，确保“原样归档”不被误改；
- 前端源文件（src/index.html、src/app.js）原样拷贝进 dist/；
- dist/release-manifest.json 记录每个产物文件的 sha256 与字节数，
  不含时间戳等易变字段 —— 同一批源文件重复构建，产物逐字节一致；
- 构建末尾做一次“复核”：重新读取 dist/ 全部文件与源逐一比对，
  不一致即非零退出。
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "src"
DATA = ROOT / "data"
DIST = ROOT / "dist"

RELEASE_NAME = "street-dispatch-179-4"
RELEASE_VERSION = "179.4.0"

# 题目附件 fixture.zip manifest.json 固定的 sha256（数据文件原样归档的判据）
FIXTURE_SHA256 = {
    "map-e1.json": "ca0dc8b31b14bd76bc733093157fd9c4cc240b14686e80b6754c723988ce5514",
    "map-h1.json": "91740807ca5e8d2d4bc0710882dd4dd74740d462a7a269b8710084513623db6f",
    "map-next.json": "c997c4c24ee5d4cf2adf6b8b1053b6f1ad90e57df15e39c474cca2f85b879e4f",
    "road-map.json": "da46227e4054d9619598682c19394a0945a1746041a020fe25158075b9e4fb06",
    "road-events.json": "c62365841f698375950bbed1cced0b409fd73e1f09baa0b6942a281de8c8a045",
}

# dist/ 产物清单：目标文件名 -> 来源（data/ 或 src/）
ARTIFACTS = {
    "index.html": SRC / "index.html",
    "app.js": SRC / "app.js",
    "map-e1.json": DATA / "map-e1.json",
    "map-h1.json": DATA / "map-h1.json",
    "map-next.json": DATA / "map-next.json",
    "road-map.json": DATA / "road-map.json",
    "road-events.json": DATA / "road-events.json",
}


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def verify_data_files() -> list[str]:
    """校验 data/ 下归档数据与题目附件 manifest 的 sha256 一致。"""
    problems = []
    for name, expect in FIXTURE_SHA256.items():
        path = DATA / name
        if not path.exists():
            problems.append(f"缺少数据文件 {path}")
            continue
        actual = sha256(path.read_bytes())
        if actual != expect:
            problems.append(f"{name} 校验和不符：{actual} != {expect}（题目附件固定值）")
    return problems


def assemble() -> dict[str, dict]:
    """把源文件写入 dist/，返回 {文件名: {sha256, bytes}}。"""
    DIST.mkdir(exist_ok=True)
    manifest_files: dict[str, dict] = {}
    for name, src in ARTIFACTS.items():
        data = src.read_bytes()
        (DIST / name).write_bytes(data)
        manifest_files[name] = {"sha256": sha256(data), "bytes": len(data)}
    manifest = {
        "name": RELEASE_NAME,
        "version": RELEASE_VERSION,
        "rebuild": "python build.py（src/ + data/ → dist/，重复构建产物逐字节一致）",
        "files": manifest_files,
    }
    (DIST / "release-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return manifest_files


def check_dist() -> list[str]:
    """复核 dist/ 与源文件逐字节一致（含发布清单本身）。"""
    problems = []
    if not DIST.exists():
        return ["dist/ 不存在，请先运行 python build.py"]
    for name, src in ARTIFACTS.items():
        out = DIST / name
        if not out.exists():
            problems.append(f"dist/{name} 缺失")
            continue
        if out.read_bytes() != src.read_bytes():
            problems.append(f"dist/{name} 与源 {src.relative_to(ROOT)} 不一致，请重新构建")
    manifest_path = DIST / "release-manifest.json"
    if not manifest_path.exists():
        problems.append("dist/release-manifest.json 缺失")
    else:
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            for name in ARTIFACTS:
                entry = (manifest.get("files") or {}).get(name)
                out = DIST / name
                if not entry or not out.exists() or entry.get("sha256") != sha256(out.read_bytes()):
                    problems.append(f"release-manifest.json 中 {name} 的校验和与实物不符")
        except Exception as exc:  # noqa: BLE001 - 构建脚本：任何解析错误都视为不一致
            problems.append(f"release-manifest.json 无法解析：{exc}")
    return problems


def main(argv: list[str]) -> int:
    check_only = "--check" in argv

    problems = verify_data_files()
    if problems:
        print("[build] 数据文件校验失败：", file=sys.stderr)
        for p in problems:
            print(f"  - {p}", file=sys.stderr)
        return 2

    if check_only:
        problems = check_dist()
        if problems:
            print("[build] --check 未通过：", file=sys.stderr)
            for p in problems:
                print(f"  - {p}", file=sys.stderr)
            return 1
        print("CHECK_OK dist/ 与 src/ + data/ 逐字节一致（发布版可重建）")
        return 0

    files = assemble()
    problems = check_dist()
    if problems:
        print("[build] 构建后复核失败：", file=sys.stderr)
        for p in problems:
            print(f"  - {p}", file=sys.stderr)
        return 1

    total = sum(f["bytes"] for f in files.values())
    print(f"BUILD_OK {RELEASE_NAME} {RELEASE_VERSION}: "
          f"{len(files)} 个文件 + release-manifest.json，共 {total} 字节；"
          f"数据文件 sha256 与题目附件一致")
    for name, meta in sorted(files.items()):
        print(f"  {name:<22} {meta['bytes']:>7} B  {meta['sha256'][:16]}…")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
