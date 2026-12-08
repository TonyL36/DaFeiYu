#!/usr/bin/env python3
"""大肥鱼 · B 站评论发布器（审批通过后由 QQ 适配器调用）。

用法：
    python post_comment.py <bvid> [rpid] [root]   < 评论文本（从 stdin 读）

评论正文一律从 stdin 读取，避免命令行长文本 / 转义 / 引号问题。
输出一行 JSON：{"success": true, "bvid": "...", "rpid": "..."}
或             {"success": false, "error": "..."}

凭证从 $BILI_DUTY_HOME/bili_credential.json 读取（默认 <本仓库>/.dsh/bili-duty）。
本脚本只负责「发」，是否该发由上游的审批闸门决定。
"""
import asyncio
import json
import os
import sys
from pathlib import Path

HOME = Path(
    os.environ.get(
        "BILI_DUTY_HOME",
        str(Path(__file__).resolve().parents[3] / ".dsh" / "bili-duty"),
    )
)
CRED_FILE = HOME / "bili_credential.json"


def load_credential():
    from bilibili_api import Credential

    data = json.loads(CRED_FILE.read_text(encoding="utf-8"))
    return Credential(
        sessdata=data.get("sessdata", ""),
        bili_jct=data.get("bili_jct", ""),
        buvid3=data.get("buvid3", ""),
        dedeuserid=str(data.get("dedeuserid", "")),
    )


async def run(bvid: str, text: str, rpid: int, root: int) -> dict:
    from bilibili_api import comment, video

    cred = load_credential()
    v = video.Video(bvid=bvid, credential=cred)
    info = await v.get_info()
    aid = info["aid"]

    if rpid == 0:
        result = await comment.send_comment(
            text=text, oid=aid, type_=comment.CommentResourceType.VIDEO, credential=cred
        )
    else:
        actual_root = root if root != 0 else rpid
        result = await comment.send_comment(
            text=text,
            oid=aid,
            type_=comment.CommentResourceType.VIDEO,
            root=actual_root,
            parent=rpid,
            credential=cred,
        )

    out = {"success": True, "bvid": bvid}
    if isinstance(result, dict):
        for key in ("rpid", "rpid_str"):
            val = result.get(key)
            if val not in (None, "", 0, "0"):
                out["rpid"] = str(val)
                break
    return out


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"success": False, "error": "用法: post_comment.py <bvid> [rpid] [root]"}, ensure_ascii=False))
        return 2

    bvid = sys.argv[1].strip()
    rpid = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    root = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    text = sys.stdin.read().strip()

    if not bvid or not text:
        print(json.dumps({"success": False, "error": "缺少 bvid 或评论内容"}, ensure_ascii=False))
        return 2

    try:
        result = asyncio.run(run(bvid, text, rpid, root))
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:  # noqa: BLE001 — 把错误如实回给上游
        print(json.dumps({"success": False, "error": str(exc)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
