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

import ctypes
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

_listener: Any = None
_listener_running = False
_listener_error = ""
_listener_lock = threading.Lock()

_group_nick_cache: Dict[str, Tuple[float, Dict[str, str]]] = {}
_group_nick_lock = threading.Lock()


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
                _db = WeChatDB()
                _db_error = ""
                log("数据库就绪：wxid=%s" % getattr(_db, "wxid", "?"))
            except Exception as exc:  # noqa: BLE001 - 错误要原样回给 Node
                _db_error = "%s: %s" % (type(exc).__name__, exc)
                raise
    finally:
        _db_lock.release()
    return _db


def get_gui() -> Any:
    """取全局 WeChatGUI（内部已做过窗口定位/布局校准缓存）。调用方必须持有 _gui_lock。"""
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
        with _gui_lock:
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


def send_private(to: str, text: str, exact: bool = False, verify: bool = False) -> Dict[str, Any]:
    t0 = time.time()
    with _gui_lock:
        com_init()
        gui = get_gui()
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


def send_group(group: str, text: str, at: Optional[List[str]], verify: bool = False) -> Dict[str, Any]:
    t0 = time.time()
    with _gui_lock:
        com_init()
        gui = get_gui()
        try:
            db = get_db(block=False)
        except Exception:  # noqa: BLE001
            db = _db
        who = display_name(db, group) if db is not None else group
        members = [m for m in (at or []) if isinstance(m, str) and m.strip()]
        if len(members) > 1:
            log("一次只支持 @ 一个成员，已忽略其余 %d 个" % (len(members) - 1))
        if members:
            resp = gui.at_member(members[0].strip(), text, who=who, verify=verify)
        else:
            resp = gui.send_msg(text, who=who, verify=verify)
    return _map_response(resp, int((time.time() - t0) * 1000))


def prepare_window() -> Dict[str, Any]:
    """置前台 + 固定宽布局 + UIA gate 热激活自愈。"""
    with _gui_lock:
        com_init()
        gui = get_gui()
        hwnd = int(getattr(gui, "main_hwnd", 0) or 0)
        moved = False
        if hwnd:
            try:
                moved = bool(
                    ctypes.windll.user32.MoveWindow(
                        hwnd, WINDOW_X, WINDOW_Y, WINDOW_W, WINDOW_H, True
                    )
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
            "size": [WINDOW_W, WINDOW_H],
        }


# ---------------------------------------------------------------------------
# Listener → POST /internal/ingest
# ---------------------------------------------------------------------------


def _to_sidecar_message(db: Any, msg: Dict[str, Any]) -> Dict[str, Any]:
    session = str(msg.get("username") or msg.get("session") or "")
    sender = str(msg.get("sender_username") or "")
    content = msg.get("content")
    if not isinstance(content, str):
        content = "" if content is None else str(content)
    return {
        "session": session,
        "localId": msg.get("local_id"),
        "shard": str(msg.get("shard") or ""),
        "sortSeq": int(msg.get("sort_seq") or 0),
        "type": str(msg.get("type") or ""),
        "senderWxid": sender,
        "senderName": sender_name(db, session, sender),
        "content": content,
        "createTime": int(msg.get("create_time") or 0),
    }


def _post_ingest(payload: Dict[str, Any]) -> None:
    """推送失败必须抛异常：Listener 会重试且不推进水位。"""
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
        raise RuntimeError("Node 拒绝消息：HTTP %s" % exc.code) from exc


def _on_new_message(msg: Dict[str, Any], _listener_obj: Any) -> None:
    try:
        db = get_db(block=False)
    except Exception:  # noqa: BLE001
        db = _db
    payload = _to_sidecar_message(db, msg)
    if VERBOSE:
        log("新消息 %s#%s type=%s" % (payload["session"], payload["localId"], payload["type"]))
    _post_ingest(payload)


def listener_start() -> Dict[str, Any]:
    global _listener, _listener_running, _listener_error
    with _listener_lock:
        if _listener_running and _listener is not None:
            return {"ok": True, "already": True}
        if not CONTROL_TOKEN:
            _listener_error = "缺少 DAFEIYU_WECHAT_CONTROL_TOKEN，无法推送消息到 Node"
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
            elif path == "/listener/start":
                self._json(200, listener_start())
            elif path == "/listener/stop":
                self._json(200, listener_stop())
            elif path == "/window/prepare":
                self._json(200, prepare_window())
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
        payload: Dict[str, Any] = {
            "ok": True,
            "dbReady": _db is not None,
            "guiReady": _gui is not None,
            "listenerRunning": _listener_running,
            "version": SIDECAR_VERSION,
            "uptimeSec": int(time.time() - STARTED_AT),
        }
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
        return send_group(group, text, at, verify=bool(body.get("verify")))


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