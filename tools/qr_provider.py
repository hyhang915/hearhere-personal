"""PC-SDK QR provider, derived from the Easy_Cidaren workspace.

Modified 2026-12-11: retain QR and mini-program exchange only; load the
provider signing parameter from private configuration; remove VocabGo login.
See THIRD_PARTY_NOTICES.md and LICENSE (GPL-3.0-only).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import subprocess
import time
import uuid
from dataclasses import dataclass
from http.cookies import CookieError, SimpleCookie
from pathlib import Path
from urllib.parse import unquote, urlsplit

import requests

APP_ID = "wxd44977328b36e647"
QR_CONNECT_URL = "https://open.weixin.qq.com/connect/qrconnect"
QR_IMAGE_URL = "https://open.weixin.qq.com/connect/qrcode/{uuid}"
QR_POLL_URL = "https://lp.open.weixin.qq.com/connect/l/qrconnect"
QR_SCOPE = "snsapi_login,snsapi_runtime_pcsdk"
YYB_LOGIN_BUFFER_URL = "https://yybadaccess.3g.qq.com/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth"
YYB_AUTH_ACCESS_KEY = ""
YYB_CALLBACK_URL = "https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_oauth"
GAMEASSIST_APP_ID = "wxef99873dbfab493c"
GAMEASSIST_CALLBACK_URL = "https://yybadaccess.3g.qq.com/syzslogin/syzs_oauth"
GAMEASSIST_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
YYB_PC_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0 CefView/1.0 (Windows; en-us) "
    "YYBAppClient/5.10.3340.4757 Safari/537.36"
)
YYB_PC_REFERER = "https://pc.yyb.qq.com/"


class QrLoginError(RuntimeError):
    category = "provider_error"
    provider_code = None


@dataclass
class WechatQrSession:
    uuid: str
    state: str
    expires_at: float
    yyb_client_id: str
    provider: str
    last_code: int = 408


@dataclass(frozen=True)
class WechatQrChallenge:
    session: WechatQrSession
    image: bytes


@dataclass(frozen=True)
class WechatQrPollResult:
    status: str
    code: str = ""


@dataclass(frozen=True)
class YybLoginCredentials:
    openid: str
    access_token: str
    refresh_token: str
    login_type: str = "WX"


def _validate_gameassist_state(state):
    if not re.fullmatch(r"\d+(?:\.\d+)?", state) or len(state) > 32:
        raise QrLoginError("Invalid provider state")


def _credentials_from_yyb_session(client):
    values = client.cookies.get_dict()
    credentials = YybLoginCredentials(
        values.get("openid", ""), values.get("accesstoken", ""),
        values.get("refreshtoken", ""), values.get("logintype", "WX") or "WX",
    )
    if not credentials.openid or not credentials.access_token:
        raise QrLoginError("Missing provider credentials")
    return credentials


def _credentials_from_gameassist_response(client, response):
    try:
        body = response.json()
    except ValueError:
        body = {}
    if not isinstance(body, dict):
        body = {}
    if "code" in body:
        code = body["code"]
        if isinstance(code, str) and re.fullmatch(r"-?\d{1,10}", code):
            code = int(code)
        if type(code) is not int or code != 0:
            error = QrLoginError("Provider rejected callback")
            error.provider_code = code if type(code) is int else None
            raise error
    info = body.get("userInfo", body.get("user_info", body))
    if not isinstance(info, dict):
        info = {}
    cookies = {}
    # Credentials may exist only on an intermediate QQ redirect.
    for cookie in client.cookies:
        if cookie.domain.lstrip(".") == "qq.com" or cookie.domain.endswith(".qq.com"):
            cookies[cookie.name] = cookie.value
    for hop in [*response.history, response]:
        host = urlsplit(hop.url).hostname or ""
        if host != "qq.com" and not host.endswith(".qq.com"):
            continue
        cookies.update(hop.cookies.get_dict())
        raw_headers = getattr(getattr(hop, "raw", None), "headers", None)
        if hasattr(raw_headers, "getlist"):
            headers = raw_headers.getlist("Set-Cookie")
        else:
            header = hop.headers.get("Set-Cookie")
            headers = [header] if header else []
        for header in headers:
            parsed = SimpleCookie()
            try:
                parsed.load(header)
            except CookieError:
                continue
            cookies.update((name, morsel.value) for name, morsel in parsed.items())

    def cookie_value(name):
        candidate = cookies.get(name)
        if not isinstance(candidate, str):
            return ""
        decoded = unquote(candidate)
        if decoded.startswith('"') and decoded.endswith('"'):
            parsed = SimpleCookie()
            try:
                parsed.load(f"{name}={decoded}")
            except CookieError:
                return ""
            return parsed[name].value if name in parsed else ""
        return decoded

    prefix = cookie_value("syzs_prefix")

    def value(*names):
        for name in names:
            candidate = info.get(name)
            if isinstance(candidate, str) and candidate:
                return candidate
        for name in names:
            candidate = cookie_value(prefix + name)
            if candidate:
                return candidate
        return ""

    scope = value("scope")
    credentials = YybLoginCredentials(
        value("openId", "open_id", "openid"),
        value("accessToken", "access_token", "accesstoken"),
        value("refreshToken", "refresh_token", "refreshtoken"),
        value("loginType", "login_type", "logintype") or "WX",
    )
    if scope and "snsapi_runtime_pcsdk" not in {s.strip() for s in scope.split(",")}:
        raise QrLoginError("Missing runtime scope")
    if not credentials.openid or not credentials.access_token or credentials.login_type.upper() != "WX":
        raise QrLoginError("Invalid provider credentials")
    return credentials


def _prime_yyb_cookies(client, *, state, yyb_client_id):
    values = {
        "yybClient-id": yyb_client_id, "guid": state, "appid": APP_ID,
        "login_from": "platform_login", "login_method": "fast_login",
        "channel": "2100100013", "wx_sdk_version": "5.10.2700.327",
        "androws_version": "5.10.3340.4757",
    }
    for name, value in values.items():
        client.cookies.set(name, value, domain="yybadaccess.3g.qq.com", path="/")


def fetch_yyb_login_buffer(client, credentials, *, timeout=15):
    if not YYB_AUTH_ACCESS_KEY:
        raise QrLoginError("Missing private provider configuration")
    body = json.dumps({"extInfo": {
        "listS": {
            "unionid": {"value": [credentials.openid]},
            "user_id": {"value": [credentials.openid]},
            "access_token": {"value": [credentials.access_token]},
        },
        "listI": {"user_type": {"value": [0]}},
    }}, ensure_ascii=False, separators=(",", ":"))
    timestamp = int(time.time() * 1000)
    nonce = int.from_bytes(os.urandom(2), "big") % 10000
    signature = hashlib.md5(f"{body}{timestamp}{YYB_AUTH_ACCESS_KEY}{nonce}".encode()).hexdigest()
    response = client.post(YYB_LOGIN_BUFFER_URL, data=body, timeout=timeout, headers={
        "Accept": "application/json", "Content-Type": "application/json",
        "Referer": YYB_PC_REFERER, "User-Agent": YYB_PC_USER_AGENT,
        "Ual-Access-Businessid": "pc_yyb_auth", "Ual-Access-Timestamp": str(timestamp),
        "Ual-Access-Nonce": str(nonce), "Ual-Access-Signature": signature,
    })
    response.raise_for_status()
    result = response.json()
    if result.get("code") != 0:
        error = QrLoginError("Provider ticket rejected")
        error.provider_code = result.get("code") if type(result.get("code")) is int else None
        raise error
    info = (result.get("ext_info") or {}).get("list_s") or {}
    values = (info.get("login_buffer") or {}).get("value")
    if not isinstance(values, list) or not values or not isinstance(values[0], str):
        raise QrLoginError("Missing login ticket")
    return values[0]


def _run_login_helper(login_buffer, target_app_id, *, timeout=90, code_mode="mini_program"):
    if code_mode != "mini_program":
        raise QrLoginError("Unsupported login mode")
    helper = Path(os.environ["YYB_LOGIN_HELPER"])
    if not helper.is_file() or not os.access(helper, os.X_OK):
        raise QrLoginError("Login helper is not built")
    completed = subprocess.run(
        [str(helper)], input=json.dumps({"login_buffer": login_buffer, "app_id": target_app_id}),
        text=True, capture_output=True, timeout=timeout, check=False,
    )
    try:
        result = json.loads(completed.stdout)
    except ValueError as exc:
        raise QrLoginError("Invalid login helper response") from exc
    code = result.get("code")
    if completed.returncode != 0 or not isinstance(code, str) or not code:
        error = QrLoginError("Login helper failed")
        diagnostic = result.get("diagnostic", {})
        if isinstance(diagnostic, dict):
            error.helper_diagnostic = {
                key: value for key, value in diagnostic.items()
                if key in {"status", "inner_status"} and type(value) is int
            }
        raise error
    return code


def create_wechat_qr(*, provider="gameassist", http_session=None, timeout=15, now=None):
    if provider not in {"appstore", "gameassist"}:
        raise QrLoginError("Invalid provider")
    state = (f"{secrets.randbelow(100)}.{secrets.randbelow(10**16):016d}"
             if provider == "gameassist" else secrets.token_hex(16))
    client = http_session or requests.Session()
    user_agent = GAMEASSIST_USER_AGENT if provider == "gameassist" else YYB_PC_USER_AGENT
    params = {
        "appid": GAMEASSIST_APP_ID if provider == "gameassist" else APP_ID,
        "redirect_uri": (GAMEASSIST_CALLBACK_URL + "?login_type=wx&domain=1&syzs_prefix="
                         if provider == "gameassist" else YYB_CALLBACK_URL + "?login_type=WX"),
        "response_type": "code", "scope": QR_SCOPE, "fast_login": 1,
        "self_redirect": "true", "state": state,
    }
    if provider == "gameassist":
        params["style"] = "black"
    response = client.get(QR_CONNECT_URL, params=params, timeout=timeout,
                          headers={"Accept": "*/*", "Referer": YYB_PC_REFERER, "User-Agent": user_agent})
    response.raise_for_status()
    match = re.search(r"/connect/qrcode/([A-Za-z0-9_-]+)", response.content.decode("gb18030", errors="replace"))
    if not match:
        raise QrLoginError("Missing QR identifier")
    qr_id = match.group(1)
    image = client.get(QR_IMAGE_URL.format(uuid=qr_id), timeout=timeout,
                       headers={"Accept": "image/*", "Referer": "https://open.weixin.qq.com/",
                                "User-Agent": user_agent})
    image.raise_for_status()
    if not image.content.startswith(b"\xff\xd8\xff"):
        raise QrLoginError("Invalid QR image")
    return WechatQrChallenge(
        WechatQrSession(qr_id, state, (time.time() if now is None else now) + 300,
                        str(uuid.uuid4()), provider), image.content,
    )


def poll_wechat_qr(session, *, http_session=None, read_timeout=18, now=None):
    current = time.time() if now is None else now
    if current >= session.expires_at:
        return WechatQrPollResult("expired")
    client = http_session or requests.Session()
    try:
        response = client.get(
            QR_POLL_URL, params={"uuid": session.uuid, "last": session.last_code, "_": int(current * 1000)},
            headers={"Accept": "*/*", "Referer": "https://open.weixin.qq.com/", "User-Agent": YYB_PC_USER_AGENT},
            timeout=(5, read_timeout),
        )
        response.raise_for_status()
    except requests.ReadTimeout:
        return WechatQrPollResult("scanned" if session.last_code == 404 else "pending")
    match = re.search(r"window\.wx_errcode=(\d+);window\.wx_code='([^']*)';", response.text)
    if not match:
        raise QrLoginError("Invalid QR status")
    session.last_code = int(match.group(1))
    status = {405: "authorized", 404: "scanned", 403: "cancelled",
              402: "expired", 408: "pending", 500: "pending"}.get(session.last_code)
    if not status or (status == "authorized" and not match.group(2)):
        raise QrLoginError("Invalid QR authorization")
    return WechatQrPollResult(status, match.group(2) if status == "authorized" else "")
