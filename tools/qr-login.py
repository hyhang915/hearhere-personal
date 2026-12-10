"""Use the bundled PC-SDK QR provider to establish one personal session."""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import time

import requests


ROOT = Path(__file__).resolve().parents[1]
APP_ID = "wxec8a656e72d1d200"
API = "https://hearhere.sflep.com/api/"
STUDENT_READS = {"Student/HomePage", "Student/MyActiveClassTasks"}


class LoginError(RuntimeError):
    def __init__(self, category, *, http_status=None, business_code=None):
        super().__init__(category)
        self.category = category
        self.http_status = http_status
        self.business_code = business_code


def save_private(file: Path, value: str | bytes):
    file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as stream:
        stream.write(value.encode("utf-8") if isinstance(value, str) else value)


def save_json(file: Path, value):
    save_private(file, json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def load_provider():
    module_path = Path(__file__).with_name("qr_provider.py")
    if not module_path.is_file():
        raise LoginError("source_module_missing")
    spec = importlib.util.spec_from_file_location("hearhere_qr_provider", module_path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def provider_credentials(module, challenge, code, client):
    session = challenge.session
    if session.provider == "gameassist":
        module._validate_gameassist_state(session.state)
        url = module.GAMEASSIST_CALLBACK_URL
        params = {
            "login_type": "wx", "domain": "1", "syzs_prefix": "",
            "code": code, "state": session.state,
        }
        user_agent = module.GAMEASSIST_USER_AGENT
    else:
        module._prime_yyb_cookies(
            client, state=session.state, yyb_client_id=session.yyb_client_id,
        )
        url = module.YYB_CALLBACK_URL
        params = {"login_type": "WX", "code": code, "state": session.state}
        user_agent = module.YYB_PC_USER_AGENT
    with client.get(
        url, params=params, timeout=20, allow_redirects=True,
        headers={
            "Accept": "text/html,application/json",
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Referer": "https://open.weixin.qq.com/",
            "User-Agent": user_agent,
        },
    ) as response:
        response.raise_for_status()
        if session.provider == "gameassist":
            return module._credentials_from_gameassist_response(client, response)
        return module._credentials_from_yyb_session(client)


def api_get(client, route, *, code=None, token=None):
    if route == "WeChatAuth/MiniAppCode":
        if token or not code:
            raise LoginError("invalid_login_request")
    elif route not in STUDENT_READS or not token or code:
        raise LoginError("unexpected_api_operation")
    headers = {"Accept": "application/json", "Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    with client.get(
        API + route, params={"code": code} if code else None,
        headers=headers, timeout=20, allow_redirects=False,
    ) as response:
        if response.status_code != 200:
            raise LoginError("api_http_rejected", http_status=response.status_code)
        payload = response.json()
        if not isinstance(payload, dict) or payload.get("code") != 0:
            value = payload.get("code") if isinstance(payload, dict) else None
            raise LoginError("api_business_rejected",
                             business_code=value if type(value) is int else None)
        if not isinstance(payload.get("data"), dict):
            raise LoginError("api_invalid_data")
        return payload["data"]


def validated_token(login):
    if login.get("isTemp") is not False:
        raise LoginError("temporary_or_unknown_account")
    token = login.get("token")
    if not isinstance(token, str) or not re.fullmatch(r"[^\s]{1,16384}", token):
        raise LoginError("invalid_service_token")
    user = login.get("userInfo")
    if not isinstance(user, dict) or user.get("role") != 1:
        raise LoginError("student_account_required")
    return token


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=ROOT / ".private/config.json")
    parser.add_argument("--helper", type=Path, default=ROOT / "tools/yyb_login_helper" /
                        ("yyb_login_helper.exe" if os.name == "nt" else "yyb_login_helper"))
    parser.add_argument("--provider", choices=("gameassist", "appstore"), default="gameassist")
    parser.add_argument("--token-file", type=Path, default=ROOT / ".private/token.txt")
    args = parser.parse_args()
    token_file = args.token_file.resolve()
    if token_file.exists() or token_file.is_symlink():
        parser.error("A token file already exists; verify it with read-protocol.mjs first")
    if not args.helper.is_file() or not os.access(args.helper, os.X_OK):
        parser.error("Build tools/yyb_login_helper first; see README")

    os.environ["YYB_LOGIN_HELPER"] = str(args.helper.resolve())
    run = ROOT / ".private/qr-login" / f"{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}"
    qr_file = run / "qr.jpg"
    stage = "load_provider"
    event_number = 0

    def report(status, **values):
        nonlocal event_number
        event = {
            "status": status, "time": int(time.time()),
            "target_app_id": APP_ID, "tasks_executed": False, **values,
        }
        event_number += 1
        save_json(run / f"event-{event_number:03d}.json", event)
        print(json.dumps(event, ensure_ascii=False), flush=True)

    try:
        config = json.loads(args.config.read_text(encoding="utf-8"))
        access_key = config.get("qrAccessKey", "")
        if not isinstance(access_key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", access_key):
            raise LoginError("invalid_private_configuration")
        module = load_provider()
        module.YYB_AUTH_ACCESS_KEY = access_key
        stage = "create_qr"
        with requests.Session() as qr_client:
            challenge = module.create_wechat_qr(
                provider=args.provider, http_session=qr_client,
            )
            save_private(qr_file, challenge.image)
            report("waiting_for_scan", provider=challenge.session.provider,
                   qr_output=str(qr_file), expires_at=int(challenge.session.expires_at))
            stage = "poll_qr"
            previous = None
            code = None
            while time.time() < challenge.session.expires_at:
                result = module.poll_wechat_qr(challenge.session, http_session=qr_client)
                if result.status != previous:
                    report(result.status)
                    previous = result.status
                if result.status in {"expired", "cancelled"}:
                    return 1
                if result.status == "authorized":
                    code = result.code
                    break
                time.sleep(0.5)
            if not code:
                report("expired")
                return 1
        qr_file.unlink(missing_ok=True)
        with requests.Session() as provider_client:
            stage = "provider_callback"
            report(stage)
            credentials = provider_credentials(module, challenge, code, provider_client)
            code = None
            stage = "login_ticket"
            report(stage)
            login_buffer = module.fetch_yyb_login_buffer(provider_client, credentials)
            stage = "mini_program_code"
            report(stage)
            mini_code = module._run_login_helper(
                login_buffer, APP_ID, code_mode="mini_program", timeout=90,
            )
            login_buffer = None
            credentials = None
        with requests.Session() as api_client:
            stage = "hearhere_login"
            report(stage)
            login = api_get(api_client, "WeChatAuth/MiniAppCode", code=mini_code)
            mini_code = None
            token = validated_token(login)
            login = None
            stage = "verify_student_home"
            api_get(api_client, "Student/HomePage", token=token)
            save_private(token_file, token + "\n")
            report("student_session_verified", token_file=str(token_file))
        return 0
    except KeyboardInterrupt:
        report("cancelled", stage=stage)
        return 130
    except Exception as error:
        # Exceptions may contain redirect URLs or credentials. Keep only fixed
        # diagnostics produced by the reviewed provider module.
        helper = getattr(error, "helper_diagnostic", {})
        report("failed", stage=stage,
               category=getattr(error, "category", type(error).__name__),
               http_status=getattr(error, "http_status", None),
               business_code=getattr(error, "business_code", None),
               provider_code=getattr(error, "provider_code", None),
               helper={key: helper[key] for key in ("status", "inner_status", "shape", "reason")
                       if key in helper})
        return 2
    finally:
        qr_file.unlink(missing_ok=True)


if __name__ == "__main__":
    sys.exit(main())
