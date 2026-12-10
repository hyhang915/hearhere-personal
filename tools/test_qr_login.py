import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock


spec = importlib.util.spec_from_file_location(
    "hearhere_login_test_target", Path(__file__).with_name("qr-login.py"),
)
login = importlib.util.module_from_spec(spec)
spec.loader.exec_module(login)


class LoginTests(unittest.TestCase):
    def test_temporary_and_non_student_accounts_are_not_accepted(self):
        for value in [
            {"token": "fixture", "isTemp": True, "userInfo": {"role": 1}},
            {"token": "fixture", "userInfo": {"role": 1}},
            {"token": "fixture", "isTemp": False, "userInfo": {"role": 2}},
            {"token": "fixture\nother", "isTemp": False, "userInfo": {"role": 1}},
        ]:
            with self.subTest(value=value), self.assertRaises(login.LoginError):
                login.validated_token(value)

    def test_login_and_account_requests_have_separate_credentials(self):
        client = MagicMock()
        response = client.get.return_value.__enter__.return_value
        response.status_code = 200
        response.json.return_value = {"code": 0, "data": {"items": []}}
        login.api_get(client, "WeChatAuth/MiniAppCode", code="fixture-code")
        _, options = client.get.call_args
        self.assertEqual(options["params"], {"code": "fixture-code"})
        self.assertNotIn("Authorization", options["headers"])
        self.assertFalse(options["allow_redirects"])
        login.api_get(client, "Student/MyActiveClassTasks", token="fixture-token")
        _, options = client.get.call_args
        self.assertIsNone(options["params"])
        self.assertEqual(options["headers"]["Authorization"], "Bearer fixture-token")

    def test_submission_and_unexpected_routes_are_rejected_before_network(self):
        client = MagicMock()
        for route in [
            "IListenCourse/CommitAnswerSheet",
            "Student/AcceptClassTask/1",
            "https://other.invalid/",
        ]:
            with self.subTest(route=route), self.assertRaises(login.LoginError):
                login.api_get(client, route, token="fixture-token")
        client.get.assert_not_called()

    def test_redirects_and_failed_business_responses_are_rejected(self):
        client = MagicMock()
        response = client.get.return_value.__enter__.return_value
        response.status_code = 302
        with self.assertRaises(login.LoginError):
            login.api_get(client, "Student/HomePage", token="fixture-token")
        response.status_code = 200
        response.json.return_value = {"code": 9, "data": {}}
        with self.assertRaises(login.LoginError):
            login.api_get(client, "Student/HomePage", token="fixture-token")

    def test_token_file_is_private_and_existing_tokens_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "token.txt"
            login.save_private(file, "first-fixture")
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                login.save_private(file, "second-fixture")
            self.assertEqual(file.read_text(), "first-fixture")


if __name__ == "__main__":
    unittest.main()
