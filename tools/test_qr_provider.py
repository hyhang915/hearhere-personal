import importlib.util
from pathlib import Path
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import MagicMock, patch

import requests

spec = importlib.util.spec_from_file_location("personal_qr_provider", Path(__file__).with_name("qr_provider.py"))
provider = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = provider
spec.loader.exec_module(provider)


class ProviderTests(unittest.TestCase):
    def test_bundled_provider_loads_without_external_project(self):
        login_spec = importlib.util.spec_from_file_location("personal_login", Path(__file__).with_name("qr-login.py"))
        login = importlib.util.module_from_spec(login_spec)
        login_spec.loader.exec_module(login)
        self.assertTrue(callable(login.load_provider().create_wechat_qr))

    def test_qr_creation_uses_requested_provider_and_binds_state(self):
        client = MagicMock()
        page = MagicMock(content=b'<img src="/connect/qrcode/synthetic-id">')
        image = MagicMock(content=b"\xff\xd8\xffsynthetic-image")
        client.get.side_effect = [page, image]
        qr = provider.create_wechat_qr(provider="gameassist", http_session=client, now=100)
        self.assertEqual(qr.session.expires_at, 400)
        self.assertEqual(qr.session.provider, "gameassist")
        self.assertEqual(client.get.call_args_list[0].kwargs["params"]["state"], qr.session.state)
        self.assertEqual(qr.image, image.content)

    def test_polling_authorized_expired_and_timeout(self):
        session = provider.WechatQrSession("id", "0.123", 100, "client", "gameassist")
        client = MagicMock()
        client.get.return_value.text = "window.wx_errcode=405;window.wx_code='synthetic-code';"
        self.assertEqual(provider.poll_wechat_qr(session, http_session=client, now=1).code, "synthetic-code")
        self.assertEqual(provider.poll_wechat_qr(session, http_session=client, now=101).status, "expired")
        session.last_code = 404
        client.get.side_effect = requests.ReadTimeout()
        self.assertEqual(provider.poll_wechat_qr(session, http_session=client, now=2).status, "scanned")

    def test_intermediate_provider_cookies_are_parsed_without_untrusted_domains(self):
        client = requests.Session()
        response = MagicMock()
        response.json.side_effect = ValueError()
        response.url = "https://yybadaccess.3g.qq.com/finish"
        response.cookies = requests.cookies.RequestsCookieJar()
        response.raw = None
        response.headers = {}
        hop = SimpleNamespace(
            url="https://yybadaccess.3g.qq.com/callback",
            cookies=requests.cookies.RequestsCookieJar(), raw=None,
            headers={"Set-Cookie": 'openid=fixture-user; accesstoken=fixture-access; scope="snsapi_login,snsapi_runtime_pcsdk"'},
        )
        response.history = [hop]
        result = provider._credentials_from_gameassist_response(client, response)
        self.assertEqual(result.openid, "fixture-user")
        self.assertEqual(result.access_token, "fixture-access")
        hop.url = "https://unrelated.invalid/"
        with self.assertRaises(provider.QrLoginError):
            provider._credentials_from_gameassist_response(client, response)

    def test_invalid_scope_is_rejected(self):
        client = requests.Session()
        response = MagicMock()
        response.json.return_value = {"code": 0, "userInfo": {
            "openid": "fixture-user", "accesstoken": "fixture-access", "scope": "snsapi_login",
        }}
        response.history = []
        response.url = "https://unrelated.invalid/"
        with self.assertRaises(provider.QrLoginError):
            provider._credentials_from_gameassist_response(client, response)

    def test_ticket_exchange_requires_private_config_and_valid_response(self):
        client = MagicMock()
        credentials = provider.YybLoginCredentials("fixture-user", "fixture-access", "")
        with self.assertRaises(provider.QrLoginError):
            provider.fetch_yyb_login_buffer(client, credentials)
        client.post.assert_not_called()
        client.post.return_value.json.return_value = {
            "code": 0, "ext_info": {"list_s": {"login_buffer": {"value": ["fixture-buffer"]}}},
        }
        with patch.object(provider, "YYB_AUTH_ACCESS_KEY", "fixture-parameter"):
            self.assertEqual(provider.fetch_yyb_login_buffer(client, credentials), "fixture-buffer")
        self.assertEqual(len(client.post.call_args.kwargs["headers"]["Ual-Access-Signature"]), 32)


if __name__ == "__main__":
    unittest.main()
