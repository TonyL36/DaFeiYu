#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""大肥鱼微信 sidecar（计划 §W1）。
============================================================================
职责边界：**只做「读库 + 点窗口」，不做任何决策。**

  - 读：`wechatauto.db.WeChatDB`（SQLCipher 本地库解密）
  - 写：`wechatauto.guia.WeChatGUI`（UIA 优先、坐标 + OCR 兜底，库内自动降级）
  - 推：`wechatauto.db.Listener` 轮询到新消息 → POST 到 Node 的 `/internal/ingest`

谁决定「这条消息要不要回、谁来回、回什么」全在 Node 侧（packages/dafeiyu-wechat）。
sidecar 只回传微信库里读到的原始事实。

安全约束（与 Node 控制口同款）：
  - 只绑 127.0.0.1
  - 所有路由要求 `X-Sidecar-Token`；缺 token 拒绝启动（不裸奔）
  - 非回环 Host 一律 403
  - 响应 `Cache-Control: no-store` + `X-Nosniff`

运行：
    set DAFEIYU_WECHAT_SIDECAR_TOKEN=...
    set DAFEIYU_WECHAT_CONTROL_TOKEN=...
    python wechat_sidecar.py

环境变量：
    DAFEIYU_WECHAT_SIDECAR_TOKEN   必填，与 Node 共享
    DAFEIYU_WECHAT_SIDECAR_HOST    默认 127.0.0.1
    DAFEIYU_WECHAT_SIDECAR_PORT    默认 8082
    DAFEIYU_WECHAT_CONTROL_URL     默认 http://127.0.0.1:8083
    DAFEIYU_WECHAT_CONTROL_TOKEN   推送消息到 Node 时使用（缺省则不允许起 listener）
    DAFEIYU_WECHAT_SIDECAR_VERBOSE 设为 1 时打印每次请求
"""

from __future__ import annotations
import contextlib
import ctypes
from ctypes import wintypes
import hmac
import json
import os
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

SIDECAR_VERSION = "1.0.0"

TOKEN = (os.environ.get("DAFEIYU_WECHAT_SIDECAR_TOKEN") or "").strip()
HOST = (os.environ.get("DAFEIYU_WECHAT_SIDECAR_HOST") or "127.0.0.1").strip()
PORT = int(os.environ.get("DAFEIYU_WECHAT_SIDECAR_PORT") or 8082)
CONTROL_URL = (os.environ.get("DAFEIYU_WECHAT_CONTROL_URL") or "http://127.0.0.1:8083").rstrip("/")
CONTROL_TOKEN = (os.environ.get("DAFEIYU_WECHAT_CONTROL_TOKEN") or "").strip()
VERBOSE = (os.environ.get("DAFEIYU_WECHAT_SIDECAR_VERBOSE") or "").strip() in ("1", "true", "yes")

LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1", "0.0.0.0")
MAX_BODY_BYTES = 64 * 1024
MAX_TEXT_CHARS = 4000
SEND_RETRY_HINT = ("消息已操作发送", "已尝试发送", "@消息已操作发送")

# 图片发送（表情包/本地图片）：只允许发送仓库 data 目录下的图片，拒绝任意路径。
# sidecar 位于 <repo>/packages/dafeiyu-wechat/sidecar/wechat_sidecar.py。
DATA_ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "data"))
ALLOWED_IMAGE_EXT = (".gif", ".png", ".jpg", ".jpeg", ".webp", ".bmp")
MAX_IMAGE_BYTES = 8 * 1024 * 1024
GROUP_NICK_TTL = 60.0
# 与 wechatauto 的微信窗口操作假设一致（实测 1180x980 宽布局最稳）
WINDOW_X, WINDOW_Y, WINDOW_W, WINDOW_H = 80, 40, 1180, 980

STARTED_AT = time.time()

# ---------------------------------------------------------------------------
# 全局状态：db / gui / listener 都是进程级单例
# ---------------------------------------------------------------------------

_db: Any = None
_db_error = ""
_db_lock = threading.Lock()

_gui: Any = None
_gui_error = ""
# 所有 GUI 操作必须串行：UIA 点击 / 坐标点击都不可并发
_gui_lock = threading.RLock()

# GUI 操作看护：UIA 点击/截图在「RDP 断开/切控制台」的窗口切换期可能永久卡住。
# 1) 每次 GUI 操作最多排队 GUI_LOCK_TIMEOUT 秒，超时直接报忙，别把整条发送链钉死；
# 2) 单个操作卡住超过 GUI_STUCK_SECONDS 就退出进程，交给看护任务重启。
GUI_LOCK_TIMEOUT = float(os.environ.get("DAFEIYU_WECHAT_GUI_LOCK_TIMEOUT", "120"))
GUI_STUCK_SECONDS = float(os.environ.get("DAFEIYU_WECHAT_GUI_STUCK_SECONDS", "300"))
_gui_depth = 0
_gui_op_started = 0.0
_gui_op_label = ""


class GuiBusy(RuntimeError):
    """上一次微信 GUI 操作还没结束，本次不再排队。"""


@contextlib.contextmanager
def _gui_guard(label: str = "gui"):
    global _gui_depth, _gui_op_started, _gui_op_label
    if not _gui_lock.acquire(timeout=GUI_LOCK_TIMEOUT):
        raise GuiBusy(
            "微信 GUI 被上一次操作占住超过 %ss（%s）"
            % (int(GUI_LOCK_TIMEOUT), _gui_op_label or "?")
        )
    try:
        if _gui_depth == 0:
            _gui_op_started = time.monotonic()
            _gui_op_label = label
        _gui_depth += 1
        try:
            yield
        finally:
            _gui_depth -= 1
            if _gui_depth == 0:
                _gui_op_started = 0.0
                _gui_op_label = ""
    finally:
        _gui_lock.release()


def _start_gui_watchdog() -> None:
    def loop() -> None:
        while True:
            time.sleep(10)
            started = _gui_op_started
            if started and time.monotonic() - started > GUI_STUCK_SECONDS:
                log(
                    "微信 GUI 操作卡住超过 %ss（%s），退出 sidecar，交给看护重启"
                    % (int(GUI_STUCK_SECONDS), _gui_op_label or "?")
                )
                os._exit(9)

    threading.Thread(target=loop, name="wx-gui-watchdog", daemon=True).start()

_listener: Any = None
_listener_running = False
_listener_error = ""
_listener_lock = threading.Lock()

_group_nick_cache: Dict[str, Tuple[float, Dict[str, str]]] = {}
_group_nick_lock = threading.Lock()

# 待发队列：推送给 Node 失败（8083 拒连 / 5xx）时先把消息落盘，
# 绝不让异常冒泡到 Listener —— 回调抛错会被 Listener 耗尽重试后**推进水位**，
# 那条消息就永久消失了（历史事故：12 条 dropped + ConnectionRefused）。
PENDING_PATH = os.path.join(DATA_ROOT, "wechat", "pending_ingest.json")
PENDING_MAX = 500
_pending_lock = threading.Lock()
_pending: List[Dict[str, Any]] = []
_pending_wakeup = threading.Event()
_pending_thread: Optional[threading.Thread] = None
_dropped_count = 0
_last_ingest_error = ""

# 看图：图片消息在推送前解密落盘，Node 侧读文件转 base64 交给视觉模型。
# 只读本机已有的三档副本，不驱动界面；任何失败都只记日志，不能连累消息送达。
IMAGE_DIR = os.path.join(DATA_ROOT, "wechat", "images")
IMAGE_MESSAGE_TYPES = ("图片",)
_media: Any = None
_media_error = ""
_media_lock = threading.Lock()


def log(message: str) -> None:
    sys.stderr.write("[sidecar] %s\n" % message)
    sys.stderr.flush()


def com_init() -> None:
    """每个「碰 UIA」的线程都要 CoInitialize，否则会报 -2147221008。

    `ThreadingHTTPServer` 每个连接一条线程，COM 不初始化时 UIA 引擎与
    accessibility gate 热激活都会失败（表现为只能走 OCR）。`uiautomation`
    库自己会在 `WeChatUIA` 构造时初始化，但 `accessibility.wake()` 不会，
    所以这里统一兜住；CoInitializeEx 对同线程重复调用是幂等的。
    """
    try:
        from comtypes import CoInitializeEx

        CoInitializeEx()
    except Exception:  # noqa: BLE001 - 个别环境没装 comtypes，交给库自身兜底
        pass


# ---------------------------------------------------------------------------
# wechatauto 初始化（延迟 + 后台预热）
# ---------------------------------------------------------------------------


def _patch_params() -> None:
    """启动即放大 DB 回读超时：8s 在磁盘忙时不够，实测会出现「已发出但未确认」。"""
    from wechatauto import WxParam

    WxParam.DB_VERIFY_TIMEOUT = 25.0
    WxParam.DB_VERIFY_INTERVAL = 1.0
    WxParam.LISTEN_INTERVAL = 1


def get_db(block: bool = True) -> Any:
    """取全局 WeChatDB。首次调用会做密钥提取，可能耗时数秒。"""
    global _db, _db_error
    if _db is not None:
        return _db
    acquired = _db_lock.acquire(blocking=block)
    if not acquired:
        raise RuntimeError("数据库尚未就绪（正在后台初始化）")
    try:
        if _db is None:
            from wechatauto import WeChatDB

            try:
                # 账号固定：自动挑「最近活跃」会随两个号来回跳，默认钉住机器人号；
                # 需要换号时用 DAFEIYU_WECHAT_ACCOUNT=<account> 覆盖。
                _account = (os.environ.get("DAFEIYU_WECHAT_ACCOUNT") or "").strip() or "wxid_xlefails20ou22_e8c9"
                _db = WeChatDB(account=_account)
                _db_error = ""
                log("数据库就绪：wxid=%s" % getattr(_db, "wxid", "?"))
            except Exception as exc:  # noqa: BLE001 - 错误要原样回给 Node
                _db_error = "%s: %s" % (type(exc).__name__, exc)
                raise
    finally:
        _db_lock.release()
    return _db


def _process_name_of_pid(pid: int) -> str:
    """返回 pid 对应可执行文件名（小写），失败返回空串。用于「按进程名找窗口」。"""
    if not pid:
        return ""
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    h = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wintypes.DWORD(1024)
        ok = ctypes.windll.kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size))
        return os.path.basename(buf.value).lower() if ok else ""
    except Exception:  # noqa: BLE001
        return ""
    finally:
        ctypes.windll.kernel32.CloseHandle(h)


class _WINDOWPLACEMENT(ctypes.Structure):
    """GetWindowPlacement 的入参结构；主窗口最小化时用它取还原尺寸。"""

    _fields_ = [
        ("length", wintypes.UINT),
        ("flags", wintypes.UINT),
        ("showCmd", wintypes.UINT),
        ("ptMinPosition", wintypes.POINT),
        ("ptMaxPosition", wintypes.POINT),
        ("rcNormalPosition", wintypes.RECT),
    ]


def _find_wechat_main_hwnd_any() -> int:
    """遍历所有顶层窗口找微信主窗口（**不要求可见**）。

    用于窗口被最小化到托盘（隐藏）时：wechatauto 的 `_find_main_window` 只认
    `IsWindowVisible` 的窗口，会定位失败；这里按「类名含 QWindowIcon + 进程名
    weixin.exe + 标题含微信 + 尺寸够大」找，隐藏也能找到，随后由调用方还原。
    排除托盘（WxTrayIconMessageWindow）与工具（ToolSaveBits）两类 Qt 子窗口。
    """
    u = ctypes.windll.user32
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    candidates: List[Tuple[int, int]] = []

    def _cb(hwnd, _lp):
        cls = ctypes.create_unicode_buffer(256)
        u.GetClassNameW(hwnd, cls, 256)
        cn = cls.value
        if not cn.startswith("Qt"):
            return True
        if "QWindowIcon" not in cn:
            return True
        if "Tray" in cn or "Tool" in cn:
            return True
        title = ctypes.create_unicode_buffer(256)
        u.GetWindowTextW(hwnd, title, 256)
        if "微信" not in title.value and "Weixin" not in title.value and "WeChat" not in title.value:
            return True
        pid = wintypes.DWORD()
        u.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if _process_name_of_pid(pid.value) != "weixin.exe":
            return True
        # 最小化时 GetWindowRect 只返回缩略尺寸（实测主窗口被最小化后是 160×28），
        # 会把「主窗口在、只是最小化」误判成「找不到主窗口」。最小化窗口改用
        # GetWindowPlacement 的还原尺寸来判定，这样最小化到任务栏也不再算离线。
        if u.IsIconic(hwnd):
            wp = _WINDOWPLACEMENT()
            wp.length = ctypes.sizeof(_WINDOWPLACEMENT)
            if not u.GetWindowPlacement(hwnd, ctypes.byref(wp)):
                return True
            rr = wp.rcNormalPosition
        else:
            rr = wintypes.RECT()
            u.GetWindowRect(hwnd, ctypes.byref(rr))
        w = rr.right - rr.left
        h = rr.bottom - rr.top
        if w < 400 or h < 400:
            return True
        candidates.append((w * h, int(hwnd)))
        return True

    u.EnumWindows(WNDENUMPROC(_cb), 0)
    if not candidates:
        return 0
    candidates.sort(reverse=True)
    return candidates[0][1]


def _restore_wechat_window(hwnd: int) -> None:
    """还原最小化/隐藏的微信窗口：SW_RESTORE + 置前。"""
    u = ctypes.windll.user32
    u.ShowWindow(hwnd, 9)  # SW_RESTORE
    u.SetForegroundWindow(hwnd)


def get_gui() -> Any:
    """取全局 WeChatGUI（内部已做过窗口定位/布局校准缓存）。调用方必须持有 _gui_lock。

    窗口被最小化到托盘（隐藏）时，wechatauto 初始化会「未找到微信主窗口」——
    这里补一手：自己按类名/进程名找隐藏窗口 → 还原 → 用 hwnd 直接构造。
    """
    global _gui, _gui_error
    if _gui is not None:
        try:
            if _gui.is_alive():
                return _gui
        except Exception:
            pass
        log("微信主窗口已失效，重新绑定")
        _gui = None
    com_init()
    from wechatauto import WeChatGUI

    try:
        _gui = WeChatGUI(calibrate=False)
        _gui_error = ""
        log("GUI 就绪：hwnd=%s" % getattr(_gui, "main_hwnd", "?"))
    except Exception as exc:  # noqa: BLE001
        hwnd = _find_wechat_main_hwnd_any()
        if hwnd:
            try:
                _restore_wechat_window(hwnd)
                time.sleep(0.6)
                _gui = WeChatGUI(hwnd=hwnd, calibrate=False)
                _gui_error = ""
                log("GUI 就绪（还原隐藏窗口后重挂）：hwnd=%s" % hwnd)
                return _gui
            except Exception as exc2:  # noqa: BLE001
                log("还原隐藏窗口后仍初始化失败：%s: %s" % (type(exc2).__name__, exc2))
        _gui = None
        _gui_error = "%s: %s" % (type(exc).__name__, exc)
        raise
    return _gui


def self_info(db: Any) -> Dict[str, str]:
    info = db.get_self_info() or {}
    return {
        "wxid": str(info.get("username") or getattr(db, "wxid", "") or ""),
        "nick": str(info.get("nick_name") or ""),
        "remark": str(info.get("remark") or ""),
    }


def _warmup() -> None:
    """后台预热，避免首个 /health 被密钥提取阻塞。失败只记日志，等下次请求重试。"""
    try:
        get_db(block=True)
    except Exception as exc:  # noqa: BLE001
        log("数据库预热失败（请求时会重试）：%s" % exc)
    try:
        with _gui_guard():
            get_gui()
    except Exception as exc:  # noqa: BLE001
        log("GUI 预热失败（请求时会重试）：%s" % exc)


# ---------------------------------------------------------------------------
# wxid / 群 id → 会话显示名
# ---------------------------------------------------------------------------


def display_name(db: Any, target: str) -> str:
    """`WeChatGUI.send_msg(who=...)` 要的是**会话显示名**，不是 wxid。

    私聊：contact 表的 `remark or nick_name`；群：`contact.nick_name`（群名）。
    查不到就原样返回（调用方可能本来就传了显示名）。
    """
    target = (target or "").strip()
    if not target:
        return target
    try:
        if target.endswith("@chatroom"):
            return db.group_id_to_name(target) or target
        return db.get_nickname(target) or target
    except Exception as exc:  # noqa: BLE001
        log("会话名解析失败（%s）：%s" % (target, exc))
        return target


def group_nick_map(db: Any, chatroom: str) -> Dict[str, str]:
    """群成员 wxid → 群昵称（@ 需要的是群昵称，不是好友备注）。60s 缓存。"""
    now = time.time()
    with _group_nick_lock:
        hit = _group_nick_cache.get(chatroom)
        if hit and now - hit[0] < GROUP_NICK_TTL:
            return hit[1]
    mapping: Dict[str, str] = {}
    try:
        for m in db.get_group_members(chatroom) or []:
            wxid = str(m.get("username") or "")
            if wxid:
                mapping[wxid] = str(m.get("nick_name") or m.get("remark") or wxid)
    except Exception as exc:  # noqa: BLE001
        log("群成员读取失败（%s）：%s" % (chatroom, exc))
    with _group_nick_lock:
        _group_nick_cache[chatroom] = (now, mapping)
    return mapping


def sender_name(db: Any, session: str, sender_wxid: str) -> str:
    """群消息取群昵称；私聊取备注/昵称。"""
    if not sender_wxid:
        return ""
    if session.endswith("@chatroom"):
        name = group_nick_map(db, session).get(sender_wxid)
        if name:
            return name
    try:
        return db.nickname_map().get(sender_wxid) or sender_wxid
    except Exception:  # noqa: BLE001
        return sender_wxid


# ---------------------------------------------------------------------------
# 发送
# ---------------------------------------------------------------------------


def _map_response(resp: Any, elapsed_ms: int) -> Dict[str, Any]:
    """把 `WxResponse` 翻成线协议 `{ok, verified, reason, elapsedMs}`。

    注意「已操作发送但未确认」不算失败：消息很可能已经出去，重发会重复。
    """
    message = ""
    try:
        message = str(resp.get("message") or "")
        success = bool(resp.is_success)
    except Exception:  # noqa: BLE001
        return {"ok": False, "reason": "无法解析发送结果：%r" % (resp,), "elapsedMs": elapsed_ms}
    if success:
        return {"ok": True, "verified": "并确认" in message, "elapsedMs": elapsed_ms}
    if message.startswith(SEND_RETRY_HINT):
        return {"ok": True, "verified": False, "reason": message, "elapsedMs": elapsed_ms}
    return {"ok": False, "reason": message or "发送失败", "elapsedMs": elapsed_ms}


def _ensure_send_visible(gui: Any) -> None:
    """发送前置：还原最小化窗口 + 置前 + 最小化遮挡窗口。

    这是「微信最小化/被遮挡时发不出去」的根因修复：以前 send 直接点窗口，
    窗口还最小化着就找不到输入框。失败只记日志、不阻断发送（发送失败由
    `_map_response` 捕获，前置失败不该比「尝试发送」更致命）。
    """
    try:
        gui.ensure_visible()
    except Exception as exc:  # noqa: BLE001
        log("发送前置 ensure_visible 失败（继续尝试发送）：%s" % exc)


def send_private(to: str, text: str, exact: bool = False, verify: bool = False) -> Dict[str, Any]:
    t0 = time.time()
    with _gui_guard():
        com_init()
        gui = get_gui()
        _ensure_send_visible(gui)
        try:
            db = get_db(block=False)
        except Exception:  # noqa: BLE001 - 取名失败不阻断发送
            db = _db
        who = display_name(db, to) if db is not None else to
        if exact and who and not who.endswith("@chatroom"):
            # 精确模式：先按精确名打开会话，避免同名/前缀误匹配
            try:
                gui.open_chat(who, exact=True)
            except Exception as exc:  # noqa: BLE001
                log("open_chat(exact) 失败，继续直接发送：%s" % exc)
        resp = gui.send_msg(text, who=who, verify=verify)
    return _map_response(resp, int((time.time() - t0) * 1000))


def send_group(group: str, text: str, at: Optional[List[str]] = None, verify: bool = False,
               quote: Optional[str] = None, quote_nickname: Optional[str] = None) -> Dict[str, Any]:
    t0 = time.time()
    with _gui_guard():
        com_init()
        gui = get_gui()
        _ensure_send_visible(gui)
        try:
            db = get_db(block=False)
        except Exception:  # noqa: BLE001
            db = _db
        who = display_name(db, group) if db is not None else group

        def _finish(resp: Any) -> Dict[str, Any]:
            return _map_response(resp, int((time.time() - t0) * 1000))

        # 引用回复（逐层降级）：
        # ① 按「姓名」OCR 引用；② 换「姓名：xx」；③ 按「作者昵称（气泡头）」OCR 引用；
        # ④ OCR 全失败时，用 UIA 引用最近一条（微信 4.x 上唯一稳的引用方式）；
        # ⑤ 再不行纯文本兜底，保证点评一定发得出去。
        if quote:
            attempts = [("姓名", quote), ("姓名：xx", "姓名：" + quote)]
            if quote_nickname:
                attempts.append(("作者昵称", quote_nickname))
            mapped: Dict[str, Any] = {"ok": False, "reason": "无可用引用片段"}
            for label, frag in attempts:
                mapped = _finish(gui.quote_msg(text, who=who, target_text=frag, verify=verify))
                if mapped.get("ok"):
                    break
                log("引用%s失败（%s）" % (label, mapped.get("reason") or ""))
            if not mapped.get("ok"):
                # OCR 认不出时兜底：UIA 引用最近一条（微信 4.x 上唯一稳的方式；菜单偶尔定位不稳，重试一次）。
                log("按文字引用都失败，兜底用 UIA 引用最近一条")
                for attempt in range(2):
                    mapped = _finish(gui.quote_msg(text, who=who, verify=verify))
                    if mapped.get("ok"):
                        break
                    log("UIA 引用最近一条第 %d 次失败（%s）" % (attempt + 1, mapped.get("reason") or ""))
                if not mapped.get("ok"):
                    log("UIA 引用最近一条也失败，降级纯文本")
                    mapped = _finish(gui.send_msg(text, who=who, verify=verify))
            return mapped

        members = [m for m in (at or []) if isinstance(m, str) and m.strip()]
        if members:
            if len(members) > 1:
                log("一次只支持 @ 一个成员，已忽略其余 %d 个" % (len(members) - 1))
            resp = gui.at_member(members[0].strip(), text, who=who, verify=verify)
            mapped = _finish(resp)
            if not mapped.get("ok"):
                log("@ 回复失败，降级纯文本：%s" % (mapped.get("reason") or ""))
                mapped = _finish(gui.send_msg(text, who=who, verify=verify))
            return mapped

        return _finish(gui.send_msg(text, who=who, verify=verify))


def _safe_image_path(path: str) -> str:
    """校验图片路径：必须是 data 目录下、后缀白名单、大小合理的真实文件。"""
    raw = (path or "").strip()
    if not raw:
        raise ValueError("缺少 path")
    p = os.path.abspath(raw)
    ext = os.path.splitext(p)[1].lower()
    if ext not in ALLOWED_IMAGE_EXT:
        raise ValueError("不支持的图片类型：%s（允许 %s）" % (ext or "无后缀", ", ".join(ALLOWED_IMAGE_EXT)))
    try:
        inside = os.path.commonpath([DATA_ROOT, p]) == DATA_ROOT
    except ValueError:
        inside = False
    if not inside:
        raise ValueError("只允许发送 data 目录下的图片")
    if not os.path.isfile(p):
        raise ValueError("图片不存在：%s" % p)
    size = os.path.getsize(p)
    if size <= 0:
        raise ValueError("图片为空：%s" % p)
    if size > MAX_IMAGE_BYTES:
        raise ValueError("图片过大：%d 字节（上限 %d）" % (size, MAX_IMAGE_BYTES))
    return p


def send_image_private(to: str, path: str, exact: bool = False, verify: bool = False) -> Dict[str, Any]:
    """发送本地图片（剪贴板粘贴路线，微信自动作为图片消息插入）。"""
    image = _safe_image_path(path)
    t0 = time.time()
    with _gui_guard():
        com_init()
        gui = get_gui()
        _ensure_send_visible(gui)
        try:
            db = get_db(block=False)
        except Exception:  # noqa: BLE001 - 取名失败不阻断发送
            db = _db
        who = display_name(db, to) if db is not None else to
        if exact and who and not who.endswith("@chatroom"):
            try:
                gui.open_chat(who, exact=True)
            except Exception as exc:  # noqa: BLE001
                log("open_chat(exact) 失败，继续直接发送：%s" % exc)
        resp = gui.send_image(image, who=who, verify=verify)
    return _map_response(resp, int((time.time() - t0) * 1000))


def prepare_window(
    x: Optional[int] = None,
    y: Optional[int] = None,
    w: Optional[int] = None,
    h: Optional[int] = None,
) -> Dict[str, Any]:
    """置前台 + 固定宽布局（位置尺寸可覆盖）+ UIA gate 热激活自愈。

    `x/y/w/h` 省略时回落到内置默认（`WINDOW_X/Y/W/H`）。Node 控制口会把
    `data/wechat/config.json` 里的窗口几何传进来，实现「面板可配置窗口位置」。
    """
    win_x = WINDOW_X if x is None else int(x)
    win_y = WINDOW_Y if y is None else int(y)
    win_w = WINDOW_W if w is None else int(w)
    win_h = WINDOW_H if h is None else int(h)
    with _gui_guard():
        com_init()
        gui = get_gui()
        hwnd = int(getattr(gui, "main_hwnd", 0) or 0)
        moved = False
        if hwnd:
            try:
                moved = bool(
                    ctypes.windll.user32.MoveWindow(hwnd, win_x, win_y, win_w, win_h, True)
                )
            except Exception as exc:  # noqa: BLE001
                log("MoveWindow 失败：%s" % exc)
        visible = False
        try:
            visible = bool(gui.ensure_visible())
        except Exception as exc:  # noqa: BLE001
            log("ensure_visible 失败：%s" % exc)
        woken = False
        try:
            from wechatauto import accessibility

            woken = bool(
                accessibility.wake([hwnd] if hwnd else [], set_flag=True, verify=True)
            )
        except Exception as exc:  # noqa: BLE001
            log("accessibility.wake 失败（改走 OCR 兜底）：%s" % exc)
        return {
            "ok": bool(hwnd) and (visible or woken),
            "hwnd": hwnd,
            "moved": moved,
            "visible": visible,
            "uiaWoken": woken,
            "rect": [win_x, win_y, win_w, win_h],
            "size": [win_w, win_h],
        }


def release_window() -> Dict[str, Any]:
    """发送收尾：取消微信置顶 + 还原被我们最小化的遮挡窗口。

    wechatauto 的 `ensure_visible()` 为了连续发送会把微信留在 TOPMOST，所以必须由
    调用方在**整批发送结束后**显式收尾，否则微信会一直压在桌面上所有窗口之上——
    这就是「窗口长时间显示/挡在最前面」的根因。Node 适配器在每条回复发完后调本路由。

    同时清掉 `ensure_visible` 的 15 秒复用缓存：缓存以为窗口仍在前台，下次发送就不
    会重新置前，而窗口其实已被别的窗口盖住，会导致 UIA 点击落空。
    """
    with _gui_guard():
        com_init()
        try:
            gui = get_gui()
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "restored": 0, "reason": "%s: %s" % (type(exc).__name__, exc)}
        restored = 0
        try:
            restored = int(gui.release_foreground())
        except Exception as exc:  # noqa: BLE001
            log("release_foreground 失败：%s" % exc)
        try:
            gui._last_visible_ok = False
        except Exception:  # noqa: BLE001 - 私有属性，取不到也不影响主流程
            pass
        return {"ok": True, "restored": restored}


# ---------------------------------------------------------------------------
# Listener → POST /internal/ingest
# ---------------------------------------------------------------------------


class IngestRejected(Exception):
    """Node 用 4xx 永久拒收了这条消息：重试没有意义，记录后直接丢弃。"""


def _to_sidecar_message(db: Any, msg: Dict[str, Any]) -> Dict[str, Any]:
    session = str(msg.get("username") or msg.get("session") or "").strip()
    sender = str(msg.get("sender_username") or "").strip()
    content = msg.get("content")
    if not isinstance(content, str):
        content = "" if content is None else str(content)
    sort_seq = int(msg.get("sort_seq") or 0)
    # Node 侧契约要求 localId 是数字或字符串；库行没给就退回 sort_seq 合成一个稳定值，
    # 免得整条消息因为一个 None 被 400 掉。
    local_id = msg.get("local_id")
    if local_id is None:
        local_id = "%s#%s" % (session, sort_seq)
    return {
        "session": session,
        "localId": local_id,
        "shard": str(msg.get("shard") or ""),
        "sortSeq": sort_seq,
        "type": str(msg.get("type") or "").strip() or "未知",
        "senderWxid": sender,
        "senderName": sender_name(db, session, sender),
        "content": content,
        "createTime": int(msg.get("create_time") or 0),
    }


def _get_media(db: Any) -> Any:
    """懒加载 `MediaDownloader`；初始化失败就永久放弃（只影响看图，不影响文字）。"""
    global _media, _media_error
    if _media is not None:
        return _media
    if _media_error:
        return None
    with _media_lock:
        if _media is not None:
            return _media
        try:
            from wechatauto.media import MediaDownloader

            os.makedirs(IMAGE_DIR, exist_ok=True)
            _media = MediaDownloader(db, save_dir=IMAGE_DIR)
            log("图片下载器就绪：%s" % IMAGE_DIR)
        except Exception as exc:  # noqa: BLE001
            _media_error = "%s: %s" % (type(exc).__name__, exc)
            log("图片下载器初始化失败（看图暂不可用）：%s" % _media_error)
        return _media


def _attach_image_path(db: Any, payload: Dict[str, Any], msg: Dict[str, Any]) -> None:
    """图片消息：解密落盘后把绝对路径挂到 `payload["imagePath"]`。

    `tier="best"`（原图 > 压缩版 > 缩略图）只读本机已有的副本，不驱动界面下载。
    只做私聊：群是公共面，本期不放开看图。失败只记日志——看图是锦上添花。
    """
    if payload["type"] not in IMAGE_MESSAGE_TYPES:
        return
    if payload["session"].endswith("@chatroom"):
        return
    local_id = msg.get("local_id")
    if not isinstance(local_id, int):
        return
    if db is None:
        return
    media = _get_media(db)
    if media is None:
        return
    try:
        path = media.download_image(
            payload["session"],
            local_id,
            save_dir=IMAGE_DIR,
            tier="best",
            shard=payload["shard"] or None,
        )
    except Exception as exc:  # noqa: BLE001
        log(
            "图片解密失败 %s#%s：%s: %s"
            % (payload["session"], local_id, type(exc).__name__, exc)
        )
        return
    if not path:
        log("本机没有可用的图片副本，跳过看图 %s#%s" % (payload["session"], local_id))
        return
    payload["imagePath"] = os.path.abspath(path)


def _unroutable(payload: Dict[str, Any]) -> bool:
    """系统提示 / 撤回通知这类消息 real_sender_id=0，senderWxid 为空，
    Node 无法归属发送者（只会回 400）。本地记一行就丢，不占用 Listener 的重试预算。"""
    if payload["session"] and payload["senderWxid"]:
        return False
    log(
        "跳过无法归属的消息（session=%r sender=%r type=%s seq=%s）"
        % (payload["session"], payload["senderWxid"], payload["type"], payload["sortSeq"])
    )
    return True


def _post_ingest(payload: Dict[str, Any]) -> None:
    """推送失败抛异常：5xx / 网络异常值得重试，4xx 是永久拒绝（IngestRejected）。"""
    url = CONTROL_URL + "/internal/ingest"
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "content-type": "application/json; charset=utf-8",
            "x-control-token": CONTROL_TOKEN,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            resp.read()
            if resp.status >= 300:
                raise RuntimeError("Node 返回 %s" % resp.status)
    except urllib.error.HTTPError as exc:
        reason = ""
        try:
            reason = exc.read().decode("utf-8", "replace").strip()
        except Exception:  # noqa: BLE001 - 读不到响应体不影响判定
            reason = ""
        if 400 <= exc.code < 500:
            raise IngestRejected("HTTP %s %s" % (exc.code, reason)) from exc
        raise RuntimeError("Node 暂时不可用：HTTP %s" % exc.code) from exc


def _pending_key(payload: Dict[str, Any]) -> str:
    return "%s#%s" % (payload.get("session"), payload.get("localId"))


def _load_pending() -> None:
    """启动时读回上次没推出去的待发消息（进程重启也不丢）。"""
    global _pending
    try:
        with open(PENDING_PATH, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except FileNotFoundError:
        _pending = []
        return
    except Exception as exc:  # noqa: BLE001 - 队列文件坏了不该挡住启动
        log("待发队列读取失败（按空队列继续）：%s" % exc)
        _pending = []
        return
    items = [x for x in raw if isinstance(x, dict) and isinstance(x.get("payload"), dict)] if isinstance(raw, list) else []
    with _pending_lock:
        _pending = items
    if items:
        log("待发队列：从磁盘恢复 %d 条" % len(items))
        _pending_wakeup.set()


def _save_pending() -> None:
    """落盘（调用方必须已持 _pending_lock）。写失败只记日志，内存队列仍然有效。"""
    tmp = PENDING_PATH + ".tmp"
    try:
        os.makedirs(os.path.dirname(PENDING_PATH), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(_pending, fh, ensure_ascii=False)
        os.replace(tmp, PENDING_PATH)
    except Exception as exc:  # noqa: BLE001
        log("待发队列落盘失败：%s" % exc)


def _enqueue_pending(payload: Dict[str, Any], reason: str) -> int:
    """把推不出去的消息放进待发队列；返回当前积压条数。"""
    global _dropped_count
    key = _pending_key(payload)
    with _pending_lock:
        if any(_pending_key(item["payload"]) == key for item in _pending):
            return len(_pending)
        _pending.append({"payload": payload, "enqueuedAt": int(time.time() * 1000), "lastError": reason})
        overflow = len(_pending) - PENDING_MAX
        if overflow > 0:
            del _pending[:overflow]
            _dropped_count += overflow
            log("待发队列超限（%d），丢弃最旧 %d 条" % (PENDING_MAX, overflow))
        _save_pending()
        depth = len(_pending)
    _pending_wakeup.set()
    return depth


def _replay_loop() -> None:
    """后台重放：Node 恢复后把积压按顺序推出去；只在前一条成功后推进。"""
    global _dropped_count, _last_ingest_error
    backoff = 2.0
    while True:
        _pending_wakeup.wait(timeout=10.0)
        _pending_wakeup.clear()
        with _pending_lock:
            head = _pending[0] if _pending else None
        if head is None:
            backoff = 2.0
            continue
        payload = head["payload"]
        try:
            _post_ingest(payload)
        except IngestRejected as exc:
            with _pending_lock:
                if _pending and _pending[0] is head:
                    _pending.pop(0)
                    _save_pending()
                _dropped_count += 1
            log("待发队列：Node 永久拒收，丢弃 %s：%s" % (_pending_key(payload), exc))
            backoff = 2.0
            continue
        except Exception as exc:  # noqa: BLE001 - 网络层异常：退避后继续，绝不丢
            _last_ingest_error = "%s: %s" % (type(exc).__name__, exc)
            with _pending_lock:
                if _pending and _pending[0] is head:
                    head["attempts"] = int(head.get("attempts") or 0) + 1
                    head["lastError"] = _last_ingest_error
            log("待发队列：重放失败（%0.1fs 后重试）：%s" % (backoff, exc))
            time.sleep(backoff)
            backoff = min(backoff * 2, 30.0)
            _pending_wakeup.set()
            continue
        with _pending_lock:
            if _pending and _pending[0] is head:
                _pending.pop(0)
                _save_pending()
            depth = len(_pending)
        _last_ingest_error = ""
        backoff = 2.0
        log("待发队列：重放成功 %s，剩余 %d 条" % (_pending_key(payload), depth))


def _ensure_replay_thread() -> None:
    global _pending_thread
    with _pending_lock:
        if _pending_thread is not None and _pending_thread.is_alive():
            return
        _pending_thread = threading.Thread(target=_replay_loop, name="wx-ingest-replay", daemon=True)
        _pending_thread.start()


def _on_new_message(msg: Dict[str, Any], _listener_obj: Any) -> None:
    """Listener 回调：**任何情况下都不抛异常**。

    抛出去会被 Listener 重试耗尽后推进水位，消息永久丢失；这里改成失败就入待发队列，
    回调正常返回、水位照常推进，但消息仍在本地队列里等 Node 恢复后重放。
    """
    global _dropped_count
    try:
        db = get_db(block=False)
    except Exception:  # noqa: BLE001
        db = _db
    payload = _to_sidecar_message(db, msg)
    _attach_image_path(db, payload, msg)
    if VERBOSE:
        log("新消息 %s#%s type=%s" % (payload["session"], payload["localId"], payload["type"]))
    if _unroutable(payload):
        return
    try:
        _post_ingest(payload)
    except IngestRejected as exc:
        # Node 明确 4xx 拒收：重试没有意义，记一行就丢。
        with _pending_lock:
            _dropped_count += 1
        log(
            "Node 拒收消息（不重试）：%s payload=%s"
            % (exc, json.dumps(payload, ensure_ascii=False))
        )
    except Exception as exc:  # noqa: BLE001 - 网络/5xx：入队重放，绝不丢消息
        _ensure_replay_thread()
        depth = _enqueue_pending(payload, "%s: %s" % (type(exc).__name__, exc))
        log(
            "推送失败，已入待发队列（积压 %d 条）：%s session=%s seq=%s"
            % (depth, exc, payload["session"], payload["sortSeq"])
        )


def _probe_control() -> Tuple[bool, str]:
    """起 Listener 之前先确认 Node 控制口可达。

    反过来的顺序（先起 Listener 再等 Node）会让第一批消息直接撞 `ConnectionRefused`；
    虽然现在有待发队列兜底，但能提前拦住就不该制造积压。
    """
    if not CONTROL_TOKEN:
        return False, "缺少 DAFEIYU_WECHAT_CONTROL_TOKEN"
    req = urllib.request.Request(
        CONTROL_URL + "/internal/health",
        method="GET",
        headers={"x-control-token": CONTROL_TOKEN},
    )
    try:
        with urllib.request.urlopen(req, timeout=3) as resp:
            resp.read()
            return True, ""
    except Exception as exc:  # noqa: BLE001
        return False, "%s: %s" % (type(exc).__name__, exc)


def listener_start() -> Dict[str, Any]:
    global _listener, _listener_running, _listener_error
    with _listener_lock:
        if _listener_running and _listener is not None:
            return {"ok": True, "already": True}
        if not CONTROL_TOKEN:
            _listener_error = "缺少 DAFEIYU_WECHAT_CONTROL_TOKEN，无法推送消息到 Node"
            return {"ok": False, "reason": _listener_error}
        reachable, reason = _probe_control()
        if not reachable:
            _listener_error = "Node 控制口未就绪，拒绝启动 listener（避免推送失败积压）：%s" % reason
            log(_listener_error)
            return {"ok": False, "reason": _listener_error}
        try:
            db = get_db()
            from wechatauto import WxParam
            from wechatauto.db import Listener

            lst = Listener(
                db,
                interval=float(getattr(WxParam, "LISTEN_INTERVAL", 1) or 1),
                max_retries=2,
                retry_delay=1.0,
            )
            lst.add_all(_on_new_message, discover=True)
            lst.start()
            _listener = lst
            _listener_running = True
            _listener_error = ""
            log("listener 已启动（interval=%ss，discover=True）" % lst.interval)
            return {"ok": True}
        except Exception as exc:  # noqa: BLE001
            _listener = None
            _listener_running = False
            _listener_error = "%s: %s" % (type(exc).__name__, exc)
            log("listener 启动失败：%s" % _listener_error)
            return {"ok": False, "reason": _listener_error}


def listener_stop() -> Dict[str, Any]:
    global _listener, _listener_running
    with _listener_lock:
        if _listener is None:
            _listener_running = False
            return {"ok": True, "already": True}
        try:
            _listener.stop()
        except Exception as exc:  # noqa: BLE001
            log("listener 停止异常：%s" % exc)
        _listener = None
        _listener_running = False
        log("listener 已停止")
        return {"ok": True}


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------


class SidecarHandler(BaseHTTPRequestHandler):
    server_version = "dafeiyu-wechat-sidecar/" + SIDECAR_VERSION
    protocol_version = "HTTP/1.1"

    # ---- 基础设施 ----

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        if VERBOSE:
            sys.stderr.write("[sidecar] %s - %s\n" % (self.address_string(), fmt % args))

    def _json(self, code: int, payload: Dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _guard(self) -> bool:
        host = (self.headers.get("Host") or "").strip()
        hostname = ""
        if host:
            hostname = host.split(":")[0].strip("[]").lower()
        if hostname and hostname not in LOOPBACK_HOSTS:
            self._json(403, {"ok": False, "reason": "只接受回环 Host"})
            return False
        token = (self.headers.get("X-Sidecar-Token") or "").strip()
        try:
            ok = hmac.compare_digest(token.encode("utf-8"), TOKEN.encode("utf-8"))
        except Exception:  # noqa: BLE001
            ok = False
        if not ok:
            self._json(401, {"ok": False, "reason": "token 不匹配"})
            return False
        return True

    def _body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > MAX_BODY_BYTES:
            raise ValueError("请求体超过 %d 字节" % MAX_BODY_BYTES)
        raw = self.rfile.read(length)
        if not raw.strip():
            return {}
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("请求体必须是 JSON 对象")
        return data

    def _query(self) -> Dict[str, List[str]]:
        return parse_qs(urlparse(self.path).query or "")

    # ---- 路由 ----

    def do_GET(self) -> None:  # noqa: N802
        if not self._guard():
            return
        path = urlparse(self.path).path.rstrip("/") or "/"
        try:
            if path == "/health":
                self._json(200, self._health())
            elif path == "/self":
                self._json(200, self._self())
            elif path == "/sessions":
                self._json(200, self._sessions())
            elif path == "/contacts":
                self._json(200, self._contacts())
            elif path == "/messages":
                self._json(200, self._messages())
            else:
                self._json(404, {"ok": False, "reason": "未知路由 GET %s" % path})
        except Exception as exc:  # noqa: BLE001
            self._fail(exc)

    def do_POST(self) -> None:  # noqa: N802
        if not self._guard():
            return
        path = urlparse(self.path).path.rstrip("/") or "/"
        try:
            body = self._body()
            if path == "/send":
                self._json(200, self._send(body))
            elif path == "/send-group":
                self._json(200, self._send_group(body))
            elif path == "/send-image":
                self._json(200, self._send_image(body))
            elif path == "/listener/start":
                self._json(200, listener_start())
            elif path == "/listener/stop":
                self._json(200, listener_stop())
            elif path == "/window/prepare":
                self._json(
                    200,
                    prepare_window(
                        x=body.get("x"),
                        y=body.get("y"),
                        w=body.get("w"),
                        h=body.get("h"),
                    ),
                )
            elif path == "/window/release":
                self._json(200, release_window())
            else:
                self._json(404, {"ok": False, "reason": "未知路由 POST %s" % path})
        except ValueError as exc:
            self._json(400, {"ok": False, "reason": str(exc)})
        except Exception as exc:  # noqa: BLE001
            self._fail(exc)

    def _fail(self, exc: BaseException) -> None:
        log("请求失败 %s %s：%r" % (self.command, self.path, exc))
        if VERBOSE:
            traceback.print_exc()
        self._json(500, {"ok": False, "reason": "%s: %s" % (type(exc).__name__, exc)})

    # ---- 处理器 ----

    def _health(self) -> Dict[str, Any]:
        global _gui_error
        with _pending_lock:
            pending_count = len(_pending)
        payload: Dict[str, Any] = {
            "ok": True,
            "dbReady": _db is not None,
            "guiReady": _gui is not None,
            "listenerRunning": _listener_running,
            "pendingCount": pending_count,
            "droppedCount": _dropped_count,
            "version": SIDECAR_VERSION,
            "uptimeSec": int(time.time() - STARTED_AT),
        }
        # 微信客户端到底在不在跑：只枚举窗口（weixin.exe 的 Qt 主窗口），不初始化 UIA。
        # 这条和 ok/dbReady 是两件事：客户端关掉后 sidecar 照样能读库、照样回 ok，
        # 所以 Node 侧不能只凭「探针成功」就判在线，必须看这个进程级事实。
        try:
            alive = bool(_find_wechat_main_hwnd_any())
            payload["clientAlive"] = alive
            if alive and _gui_error:
                # 窗口已经回来了，旧的「未找到微信主窗口」不该继续挂在状态里
                _gui_error = ""
        except Exception as exc:  # noqa: BLE001
            payload["clientError"] = str(exc)
        if _last_ingest_error:
            payload["lastIngestError"] = _last_ingest_error
        if _db is not None:
            try:
                payload["self"] = self_info(_db)
                payload["dbReady"] = True
            except Exception as exc:  # noqa: BLE001
                payload["dbError"] = str(exc)
        elif _db_error:
            payload["dbError"] = _db_error
        if _gui_error:
            payload["guiError"] = _gui_error
        if _listener_error:
            payload["listenerError"] = _listener_error
        return payload

    def _self(self) -> Dict[str, Any]:
        db = get_db()
        return {"ok": True, "self": self_info(db)}

    def _sessions(self) -> Dict[str, Any]:
        q = self._query()
        limit = _int_of(q, "limit", 100, 1, 500)
        db = get_db()
        try:
            names = db.nickname_map()
        except Exception:  # noqa: BLE001
            names = {}
        out = []
        for row in db.get_sessions(limit=limit) or []:
            username = str(row.get("username") or "")
            if not username:
                continue
            is_group = username.endswith("@chatroom")
            out.append(
                {
                    "username": username,
                    "name": names.get(username) or str(row.get("last_sender") or ""),
                    "unread": int(row.get("unread") or 0),
                    "isGroup": is_group,
                    "lastTime": int(row.get("last_time") or 0),
                }
            )
        return {"ok": True, "sessions": out}

    def _contacts(self) -> Dict[str, Any]:
        q = self._query()
        keyword = (q.get("q") or [""])[0].strip()
        if not keyword:
            return {"ok": True, "contacts": []}
        db = get_db()
        rows = db.search_contact(keyword) or []
        return {
            "ok": True,
            "contacts": [
                {
                    "username": str(r.get("username") or ""),
                    "nick_name": str(r.get("nick_name") or ""),
                    "remark": str(r.get("remark") or ""),
                }
                for r in rows
            ],
        }

    def _messages(self) -> Dict[str, Any]:
        q = self._query()
        chat = (q.get("chat") or [""])[0].strip()
        if not chat:
            raise ValueError("缺少 chat 参数（会话原始 username）")
        limit = _int_of(q, "limit", 20, 1, 200)
        offset = _int_of(q, "offset", 0, 0, 100000)
        db = get_db()
        rows = db.get_messages(chat, limit=limit, offset=offset) or []
        return {"ok": True, "chat": chat, "messages": rows}

    def _send(self, body: Dict[str, Any]) -> Dict[str, Any]:
        to = str(body.get("to") or "").strip()
        text = str(body.get("text") or "")
        if not to:
            raise ValueError("缺少 to（好友 wxid 或会话显示名）")
        if not text.strip():
            raise ValueError("text 不能为空")
        if len(text) > MAX_TEXT_CHARS:
            raise ValueError("text 超过 %d 字" % MAX_TEXT_CHARS)
        return send_private(
            to,
            text,
            exact=bool(body.get("exact")),
            verify=bool(body.get("verify")),
        )

    def _send_group(self, body: Dict[str, Any]) -> Dict[str, Any]:
        group = str(body.get("group") or "").strip()
        text = str(body.get("text") or "")
        if not group:
            raise ValueError("缺少 group（群 id，形如 xxx@chatroom）")
        if not text.strip():
            raise ValueError("text 不能为空")
        if len(text) > MAX_TEXT_CHARS:
            raise ValueError("text 超过 %d 字" % MAX_TEXT_CHARS)
        at = body.get("at")
        if at is not None and not isinstance(at, list):
            raise ValueError("at 必须是字符串数组")
        quote = body.get("quote")
        if quote is not None and not isinstance(quote, str):
            raise ValueError("quote 必须是字符串")
        quote_nickname = body.get("quote_nickname")
        if quote_nickname is not None and not isinstance(quote_nickname, str):
            raise ValueError("quote_nickname 必须是字符串")
        return send_group(group, text, at, verify=bool(body.get("verify")), quote=quote,
                          quote_nickname=quote_nickname)

    def _send_image(self, body: Dict[str, Any]) -> Dict[str, Any]:
        to = str(body.get("to") or "").strip()
        path = str(body.get("path") or "").strip()
        if not to:
            raise ValueError("缺少 to（好友 wxid 或会话显示名）")
        if not path:
            raise ValueError("缺少 path（本地图片路径）")
        return send_image_private(
            to,
            path,
            exact=bool(body.get("exact", True)),
            verify=bool(body.get("verify")),
        )


def _int_of(q: Dict[str, List[str]], key: str, default: int, low: int, high: int) -> int:
    try:
        value = int((q.get(key) or [default])[0])
    except (TypeError, ValueError):
        value = default
    return max(low, min(high, value))


class SidecarServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> int:
    if not TOKEN:
        sys.stderr.write(
            "[sidecar] 缺少 DAFEIYU_WECHAT_SIDECAR_TOKEN：拒绝启动（避免无鉴权裸奔）\n"
        )
        return 2
    if not CONTROL_TOKEN:
        log("警告：未设置 DAFEIYU_WECHAT_CONTROL_TOKEN，listener 将无法启动（只能手动收发）")
    if HOST not in ("127.0.0.1", "localhost", "::1"):
        sys.stderr.write("[sidecar] 只允许绑定回环地址，收到：%s\n" % HOST)
        return 2

    _patch_params()
    _load_pending()
    _ensure_replay_thread()
    _start_gui_watchdog()
    threading.Thread(target=_warmup, name="wx-warmup", daemon=True).start()

    server = SidecarServer((HOST, PORT), SidecarHandler)
    log("监听 http://%s:%d （token 已配置，Node 控制口 %s）" % (HOST, PORT, CONTROL_URL))
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        log("收到中断，正在收尾")
    finally:
        try:
            listener_stop()
        except Exception:  # noqa: BLE001
            pass
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())