import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


class QuietHandler(server.Handler):
    def log_message(self, fmt, *args):
        pass


class ApiTests(unittest.TestCase):
    def setUp(self):
        server.RATE_LIMITS.clear()
        self.temp = tempfile.TemporaryDirectory()
        self.database = Path(self.temp.name) / "igris.sqlite3"
        server.initialize(self.database)
        handler = type("TestHandler", (QuietHandler,), {"data_path": self.database})
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.httpd.server_port}"
        self.env = {
            "IGRIS_BOOTSTRAP_TOKEN": os.environ.get("IGRIS_BOOTSTRAP_TOKEN"),
            "IGRIS_N8N_CHAT_URL": os.environ.get("IGRIS_N8N_CHAT_URL"),
            "IGRIS_N8N_API_KEY": os.environ.get("IGRIS_N8N_API_KEY"),
            "IGRIS_COOKIE_SECURE": os.environ.get("IGRIS_COOKIE_SECURE"),
        }
        os.environ["IGRIS_BOOTSTRAP_TOKEN"] = "test-bootstrap-token"
        os.environ.pop("IGRIS_N8N_CHAT_URL", None)
        os.environ.pop("IGRIS_N8N_API_KEY", None)
        os.environ.pop("IGRIS_COOKIE_SECURE", None)

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=3)
        self.temp.cleanup()
        for key, value in self.env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def request(self, method, path, payload=None, client=None, origin=True, csrf=True):
        headers = {}
        body = None
        if payload is not None:
            body = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        if origin:
            headers["Origin"] = self.base
        if client and client.get("cookie"):
            headers["Cookie"] = client["cookie"]
        if client and csrf and client.get("csrf"):
            headers["X-CSRF-Token"] = client["csrf"]
        request = __import__("urllib.request").request.Request(
            self.base + path, data=body, headers=headers, method=method,
        )
        try:
            response = __import__("urllib.request").request.urlopen(request, timeout=3)
        except __import__("urllib.error").error.HTTPError as error:
            response = error
        result = json.loads(response.read())
        if client is not None:
            cookie = response.headers.get("Set-Cookie")
            if cookie:
                client["set_cookie"] = cookie
                client["cookie"] = cookie.split(";", 1)[0]
            if "csrf_token" in result:
                client["csrf"] = result["csrf_token"]
            if "user" in result:
                client["user_id"] = result["user"]["id"]
        return response.status, result

    def setup_owner(self):
        owner = {}
        status, result = self.request("POST", "/api/setup", {
            "email": "owner@example.test", "password": "owner-password-123",
            "bootstrap_token": "test-bootstrap-token",
        }, owner)
        self.assertEqual(status, 201, result)
        return owner

    def invite_member(self, owner, email="member@example.test", role="member"):
        status, invitation = self.request("POST", "/api/invitations",
                                          {"email": email, "role": role}, owner)
        self.assertEqual(status, 201, invitation)
        member = {}
        status, account = self.request("POST", "/api/invitations/accept", {
            "email": email, "password": "member-password-123",
            "invitation_token": invitation["invitation_token"],
        }, member)
        self.assertEqual(status, 201, account)
        return invitation, member

    def test_owner_setup_is_one_time_and_private_routes_require_session(self):
        status, result = self.request("GET", "/api/status")
        self.assertEqual((status, result["needs_setup"]), (200, True))
        status, _ = self.request("GET", "/api/tasks")
        self.assertEqual(status, 401)
        owner = self.setup_owner()
        status, result = self.request("POST", "/api/setup", {
            "email": "second@example.test", "password": "another-password-123",
            "bootstrap_token": "test-bootstrap-token",
        })
        self.assertEqual(status, 409)
        status, result = self.request("GET", "/api/status")
        self.assertEqual((status, result["needs_setup"]), (200, False))
        self.assertTrue(owner["cookie"])
        self.assertIn("HttpOnly", owner["set_cookie"])
        self.assertIn("SameSite=Strict", owner["set_cookie"])
        self.assertIn("Secure", owner["set_cookie"])
        csrf = owner["csrf"]
        status, identity = self.request("GET", "/api/me", client=owner)
        self.assertEqual(status, 200)
        self.assertEqual(identity["csrf_token"], csrf)

    def test_invited_accounts_have_isolated_tasks_and_memory(self):
        owner = self.setup_owner()
        status, owner_task = self.request("POST", "/api/tasks", {"title": "owner private task"}, owner)
        self.assertEqual(status, 201)
        status, owner_memory = self.request("POST", "/api/memories", {"content": "owner private memory"}, owner)
        self.assertEqual(status, 201)
        invitation, member = self.invite_member(owner)

        self.assertEqual(self.request("GET", "/api/tasks", client=member)[1]["tasks"], [])
        self.assertEqual(self.request("GET", "/api/memories", client=member)[1]["memories"], [])
        self.assertEqual(self.request("GET", "/api/users", client=member)[0], 404)
        self.assertEqual(self.request("POST", f"/api/invitations/{invitation['id']}/revoke",
                                       {}, member)[0], 403)
        status, _ = self.request("PATCH", f"/api/tasks/{owner_task['id']}",
                                 {"status": "completed"}, member)
        self.assertEqual(status, 404)
        status, _ = self.request("DELETE", f"/api/memories/{owner_memory['id']}", client=member)
        self.assertEqual(status, 404)
        self.assertEqual(len(self.request("GET", "/api/tasks", client=owner)[1]["tasks"]), 1)
        self.assertEqual(len(self.request("GET", "/api/memories", client=owner)[1]["memories"]), 1)

    def test_revoked_and_expired_invitations_cannot_be_accepted(self):
        owner = self.setup_owner()
        status, invitation = self.request("POST", "/api/invitations", {
            "email": "revoked@example.test", "role": "member",
        }, owner)
        self.assertEqual(status, 201)
        self.assertEqual(self.request("POST", f"/api/invitations/{invitation['id']}/revoke",
                                      {}, owner)[0], 200)
        status, _ = self.request("POST", "/api/invitations/accept", {
            "email": invitation["email"], "password": "member-password-123",
            "invitation_token": invitation["invitation_token"],
        })
        self.assertEqual(status, 400)
        status, expired = self.request("POST", "/api/invitations",
                                       {"email": "expired@example.test", "role": "member"}, owner)
        self.assertEqual(status, 201)
        with server.connect(self.database) as db:
            db.execute("UPDATE invitations SET expires_at='2000-01-01T00:00:00+00:00' WHERE id=?",
                       (expired["id"],))
        status, _ = self.request("POST", "/api/invitations/accept", {
            "email": expired["email"], "password": "member-password-123",
            "invitation_token": expired["invitation_token"],
        })
        self.assertEqual(status, 400)

    def test_suspension_revokes_sessions_and_csrf_is_required(self):
        owner = self.setup_owner()
        _, member = self.invite_member(owner)
        status, _ = self.request("POST", "/api/tasks", {"title": "blocked"},
                                 member, csrf=False)
        self.assertEqual(status, 401)
        status, users = self.request("GET", "/api/users", client=owner)
        member_id = next(item["id"] for item in users["users"] if item["role"] == "member")
        status, _ = self.request("POST", f"/api/users/{member_id}/suspend", {}, owner)
        self.assertEqual(status, 200)
        status, _ = self.request("GET", "/api/tasks", client=member)
        self.assertEqual(status, 401)
        status, _ = self.request("POST", "/api/users/" + owner["csrf"] + "/suspend", {}, member)
        self.assertIn(status, (401, 403))

    def test_cross_origin_mutations_are_rejected(self):
        owner = self.setup_owner()
        status, _ = self.request("POST", "/api/tasks", {"title": "not allowed"},
                                 owner, origin=False)
        self.assertEqual(status, 403)

    def test_pwa_shell_is_served_without_browser_credentials(self):
        response = __import__("urllib.request").request.urlopen(self.base + "/", timeout=3)
        document = response.read().decode()
        self.assertIn("IGRIS", document)
        self.assertIn("default-src 'self'", response.headers["Content-Security-Policy"])
        script = __import__("urllib.request").request.urlopen(self.base + "/app.js", timeout=3).read()
        self.assertNotIn(b"X-IGRIS-KEY", script)
        icon = __import__("urllib.request").request.urlopen(self.base + "/icons/igris-192.png", timeout=3).read()
        self.assertTrue(icon.startswith(b"\x89PNG\r\n\x1a\n"))
        with self.assertRaises(__import__("urllib.error").error.HTTPError) as raised:
            __import__("urllib.request").request.urlopen(self.base + "/../../README.md", timeout=3)
        self.assertEqual(raised.exception.code, 404)

    def test_owner_setup_is_rate_limited(self):
        payload = {"email": "owner@example.test", "password": "owner-password-123",
                   "bootstrap_token": "wrong"}
        statuses = [self.request("POST", "/api/setup", payload)[0] for _ in range(8)]
        self.assertEqual(statuses, [403] * 8)
        self.assertEqual(self.request("POST", "/api/setup", payload)[0], 429)

    def test_chat_never_reports_success_without_a_configured_provider(self):
        owner = self.setup_owner()
        _, member = self.invite_member(owner)
        status, _ = self.request("POST", "/api/chat", {"message": "hello"}, owner)
        self.assertEqual(status, 503)
        status, _ = self.request("POST", "/api/chat", {"message": "hello"}, member)
        self.assertEqual(status, 403)

    def test_due_dates_require_a_timezone(self):
        owner = self.setup_owner()
        status, _ = self.request("POST", "/api/tasks", {
            "title": "Bad date", "due_at": "2027-01-02T10:00:00",
        }, owner)
        self.assertEqual(status, 400)
        status, task = self.request("POST", "/api/tasks", {
            "title": "Good date", "due_at": "2027-01-02T10:00:00+02:00",
        }, owner)
        self.assertEqual(status, 201)
        self.assertTrue(task["due_at"].endswith("+00:00"))

    def test_conversation_messages_are_account_scoped(self):
        owner = self.setup_owner()
        _, member = self.invite_member(owner)
        conversation_id = "private-thread"
        with server.connect(self.database) as db:
            db.execute("INSERT INTO conversations(id,user_id,title,created_at) VALUES(?,?,?,?)",
                       (conversation_id, owner["user_id"], "Private", server.stamp()))
            db.execute("INSERT INTO messages(id,conversation_id,user_id,role,content,created_at) "
                       "VALUES(?,?,?,?,?,?)",
                       ("private-message", conversation_id, owner["user_id"], "user",
                        "owner-only content", server.stamp()))
        status, messages = self.request("GET", f"/api/conversations/{conversation_id}", client=owner)
        self.assertEqual(status, 200)
        self.assertEqual(messages["messages"][0]["content"], "owner-only content")
        status, _ = self.request("GET", f"/api/conversations/{conversation_id}", client=member)
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main()
