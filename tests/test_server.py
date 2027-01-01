import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from http.server import BaseHTTPRequestHandler
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server
import provider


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
            "IGRIS_AI_PROVIDER": os.environ.get("IGRIS_AI_PROVIDER"),
            "IGRIS_AI_API_KEY": os.environ.get("IGRIS_AI_API_KEY"),
            "IGRIS_AI_API_URL": os.environ.get("IGRIS_AI_API_URL"),
            "IGRIS_AI_MODEL": os.environ.get("IGRIS_AI_MODEL"),
        }
        os.environ["IGRIS_BOOTSTRAP_TOKEN"] = "test-bootstrap-token"
        os.environ.pop("IGRIS_N8N_CHAT_URL", None)
        os.environ.pop("IGRIS_N8N_API_KEY", None)
        os.environ.pop("IGRIS_COOKIE_SECURE", None)
        os.environ.pop("IGRIS_AI_PROVIDER", None)
        os.environ.pop("IGRIS_AI_API_KEY", None)
        os.environ.pop("IGRIS_AI_API_URL", None)
        os.environ.pop("IGRIS_AI_MODEL", None)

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

    def request(self, method, path, payload=None, client=None, origin=True, csrf=True,
                accept=None, raw=False):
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
        if accept:
            headers["Accept"] = accept
        request = __import__("urllib.request").request.Request(
            self.base + path, data=body, headers=headers, method=method,
        )
        try:
            response = __import__("urllib.request").request.urlopen(request, timeout=3)
        except __import__("urllib.error").error.HTTPError as error:
            response = error
        body = response.read()
        result = body.decode() if raw else json.loads(body)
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

    def restart_server(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=3)
        handler = type("RestartedHandler", (QuietHandler,), {"data_path": self.database})
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.httpd.server_port}"

    def test_owner_setup_is_one_time_and_private_routes_require_session(self):
        status, result = self.request("GET", "/api/status")
        self.assertEqual((status, result["needs_setup"]), (200, True))
        status, identity = self.request("GET", "/api/me")
        self.assertEqual((status, identity["authenticated"]), (200, False))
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

    def test_owner_login_authenticates_and_rotates_session(self):
        self.setup_owner()
        client = {}
        status, response = self.request("POST", "/api/login", {
            "email": "owner@example.test", "password": "owner-password-123",
        }, client)
        self.assertEqual(status, 200)
        self.assertEqual(response["user"]["role"], "owner")
        self.assertTrue(client["cookie"])
        self.assertEqual(self.request("GET", "/api/me", client=client)[1]["authenticated"], True)
        status, _ = self.request("POST", "/api/login", {
            "email": "owner@example.test", "password": "wrong-password-123",
        })
        self.assertEqual(status, 401)

    def test_expired_and_revoked_sessions_cannot_access_private_data(self):
        owner = self.setup_owner()
        token_hash = server.digest(owner["cookie"].split("=", 1)[1])
        with server.connect(self.database) as db:
            db.execute("UPDATE sessions SET expires_at='2000-01-01T00:00:00+00:00' WHERE token_hash=?",
                       (token_hash,))
        self.assertEqual(self.request("GET", "/api/tasks", client=owner)[0], 401)

        fresh = {}
        self.assertEqual(self.request("POST", "/api/login", {
            "email": "owner@example.test", "password": "owner-password-123",
        }, fresh)[0], 200)
        sessions = self.request("GET", "/api/sessions", client=fresh)[1]["sessions"]
        current_hash = next(row["id"] for row in sessions if row["is_current"])
        self.assertEqual(self.request("DELETE", f"/api/sessions/{current_hash}", client=fresh)[0], 200)
        self.assertEqual(self.request("GET", "/api/tasks", client=fresh)[0], 401)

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
        status, _ = self.request("POST", "/api/invitations/accept", {
            "email": invitation["email"], "password": "another-member-password-123",
            "invitation_token": invitation["invitation_token"],
        })
        self.assertEqual(status, 400)

    def test_account_ids_in_payload_do_not_change_task_ownership(self):
        owner = self.setup_owner()
        _, member = self.invite_member(owner)
        status, task = self.request("POST", "/api/tasks", {
            "title": "Member task", "user_id": owner["user_id"], "account_id": owner["user_id"],
        }, member)
        self.assertEqual(status, 201)
        self.assertEqual(self.request("GET", "/api/tasks", client=owner)[1]["tasks"], [])
        self.assertEqual(self.request("GET", "/api/tasks", client=member)[1]["tasks"][0]["id"], task["id"])
        self.assertEqual(self.request("PATCH", f"/api/users/{member['user_id']}/role",
                                      {"role": "owner"}, member)[0], 404)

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

    def test_private_file_routes_and_database_paths_are_not_public(self):
        owner = self.setup_owner()
        self.assertEqual(self.request("GET", "/data/igris.sqlite3")[0], 404)
        self.assertEqual(self.request("GET", "/api/files")[0], 401)
        self.assertEqual(self.request("GET", "/api/files", client=owner)[0], 404)
        self.assertEqual(self.request("GET", "/api/users", client=owner)[0], 200)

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

    def test_chat_proxy_uses_authenticated_owner_identity_and_keeps_secret_server_side(self):
        owner = self.setup_owner()
        _, member = self.invite_member(owner)
        captured = {}

        def fake_stream(config, system, history, message, timeout, account_id=""):
            captured["headers"] = {"X-IGRIS-KEY": config.api_key}
            captured["body"] = {"account_id": account_id, "message": message}
            captured["timeout"] = timeout
            return iter(("Private owner reply",)), False

        os.environ["IGRIS_N8N_CHAT_URL"] = "http://127.0.0.1:8001/webhook/igris-chat"
        os.environ["IGRIS_N8N_API_KEY"] = "server-only-test-key"
        with patch("provider.stream_provider", side_effect=fake_stream):
            status, response = self.request("POST", "/api/chat", {
                "message": "Hello", "session_id": "attacker-session",
                "account_id": "attacker-account",
            }, owner)
        self.assertEqual(status, 200)
        self.assertEqual(response["reply"], "Private owner reply")
        self.assertEqual(captured["body"]["account_id"], owner["user_id"])
        self.assertNotEqual(captured["body"]["account_id"], "attacker-session")
        self.assertEqual(captured["headers"]["X-IGRIS-KEY"], "server-only-test-key")
        self.assertEqual(captured["timeout"], 90)
        with patch("provider.stream_provider") as mock_provider:
            status, _ = self.request("POST", "/api/chat", {
                "message": "Member request", "account_id": owner["user_id"],
            }, member)
        self.assertEqual(status, 403)
        mock_provider.assert_not_called()
        client_bundle = Path(server.STATIC, "app.js").read_text()
        self.assertNotIn("server-only-test-key", client_bundle)
        self.assertNotIn("X-IGRIS-KEY", client_bundle)

    def test_audit_events_are_owner_only_and_cannot_be_written_by_api(self):
        owner = self.setup_owner()
        _, member = self.invite_member(owner)
        self.request("POST", "/api/tasks", {"title": "Audit me"}, owner)
        status, events = self.request("GET", "/api/audit", client=owner)
        self.assertEqual(status, 200)
        self.assertTrue(any(event["action"] == "task_created" for event in events["events"]))
        self.assertEqual(self.request("GET", "/api/audit", client=member)[0], 404)
        self.assertEqual(self.request("POST", "/api/audit", {"action": "fake"}, owner)[0], 404)

    def test_database_data_persists_after_server_restart(self):
        owner = self.setup_owner()
        self.request("POST", "/api/tasks", {"title": "Persisted task"}, owner)
        self.request("POST", "/api/memories", {"content": "Persisted memory"}, owner)
        self.restart_server()
        self.assertEqual(self.request("GET", "/api/tasks", client=owner)[1]["tasks"][0]["title"],
                         "Persisted task")
        self.assertEqual(self.request("GET", "/api/memories", client=owner)[1]["memories"][0]["content"],
                         "Persisted memory")

    def test_pwa_manifest_icons_and_service_worker_cache_policy(self):
        manifest = json.loads((Path(server.STATIC) / "manifest.webmanifest").read_text())
        self.assertEqual(manifest["display"], "standalone")
        self.assertEqual(manifest["start_url"], "/")
        self.assertTrue(manifest["icons"])
        for icon in manifest["icons"]:
            self.assertTrue((Path(server.STATIC) / icon["src"].lstrip("/")).is_file())
        worker = (Path(server.STATIC) / "sw.js").read_text()
        self.assertIn('url.pathname.startsWith("/api/")', worker)
        self.assertIn('request.mode === "navigate"', worker)
        self.assertIn('caches.match("/offline.html")', worker)
        self.assertIn("serviceWorker.register(\"/sw.js\")", (Path(server.STATIC) / "app.js").read_text())

    def test_openai_provider_missing_credentials_is_graceful_and_never_exposes_key(self):
        owner = self.setup_owner()
        os.environ["IGRIS_AI_PROVIDER"] = "openai"
        os.environ.pop("IGRIS_AI_API_KEY", None)
        os.environ.pop("IGRIS_AI_API_URL", None)
        status, identity = self.request("GET", "/api/me", client=owner)
        self.assertEqual(status, 200)
        self.assertFalse(identity["provider"]["configured"])
        status, response = self.request("POST", "/api/chat", {"message": "hello"}, owner)
        self.assertEqual(status, 503)
        self.assertIn("not configured", response["error"].lower())
        self.assertEqual(self.request("GET", "/api/conversations", client=owner)[1]["conversations"], [])
        self.assertNotIn("IGRIS_AI_API_KEY", Path(server.STATIC, "app.js").read_text())

    def test_provider_errors_are_sanitized_and_do_not_create_assistant_replies(self):
        owner = self.setup_owner()
        os.environ["IGRIS_AI_PROVIDER"] = "openai"
        os.environ["IGRIS_AI_API_KEY"] = "server-only-provider-secret"
        os.environ["IGRIS_AI_API_URL"] = "https://api.example.test/v1/chat/completions"
        with patch("provider.stream_provider",
                   side_effect=provider.ProviderError("The model provider returned HTTP 401.")):
            status, response = self.request("POST", "/api/chat", {"message": "Hello"}, owner)
        self.assertEqual(status, 502)
        self.assertIn("HTTP 401", response["error"])
        self.assertNotIn("server-only-provider-secret", json.dumps(response))
        conversations = self.request("GET", "/api/conversations", client=owner)[1]["conversations"]
        messages = self.request("GET", f"/api/conversations/{conversations[0]['id']}",
                                client=owner)[1]["messages"]
        self.assertEqual([item["role"] for item in messages], ["user"])

    def test_openai_provider_streams_persists_history_and_retrieves_memory_context(self):
        owner = self.setup_owner()
        self.request("POST", "/api/memories", {
            "content": "The owner prefers concise responses", "source": "explicit",
        }, owner)
        self.request("POST", "/api/memories", {
            "content": "The owner may prefer a different format", "source": "inferred",
        }, owner)
        self.request("POST", "/api/tasks", {
            "title": "Review the IGRIS milestone", "priority": "high",
        }, owner)
        os.environ["IGRIS_AI_PROVIDER"] = "openai"
        os.environ["IGRIS_AI_API_KEY"] = "test-provider-key"
        os.environ["IGRIS_AI_API_URL"] = "https://api.example.test/v1/chat/completions"
        os.environ["IGRIS_AI_MODEL"] = "test-model"

        captured = []
        def fake_stream(config, system, history, message, timeout, account_id=""):
            captured.append({"system": system, "history": history, "message": message,
                             "account_id": account_id})
            return iter(("Concise", " answer")), True

        with patch("provider.stream_provider", side_effect=fake_stream):
            status, response = self.request("POST", "/api/chat", {"message": "Answer briefly"}, owner)
            self.assertEqual(status, 200)
            status, second_response = self.request("POST", "/api/chat", {
                "message": "Continue", "conversation_id": response["conversation_id"],
            }, owner)
        self.assertEqual(status, 200)
        self.assertEqual(response["reply"], "Concise answer")
        self.assertEqual(second_response["reply"], "Concise answer")
        system = captured[0]["system"]
        self.assertIn("The owner prefers concise responses", system)
        self.assertIn("Unverified inferred context", system)
        self.assertIn("Review the IGRIS milestone", system)
        self.assertEqual(captured[0]["history"], [])
        self.assertEqual(captured[0]["message"], "Answer briefly")
        self.assertEqual(captured[1]["history"], [
            {"role": "user", "content": "Answer briefly"},
            {"role": "assistant", "content": "Concise answer"},
        ])
        self.assertEqual(captured[1]["message"], "Continue")
        conversations = self.request("GET", "/api/conversations", client=owner)[1]["conversations"]
        self.assertEqual(len(conversations), 1)
        messages = self.request("GET", f"/api/conversations/{conversations[0]['id']}", client=owner)[1]["messages"]
        self.assertEqual([message["role"] for message in messages],
                         ["user", "assistant", "user", "assistant"])

    def test_configured_openai_provider_streams_over_http_and_persists_only_confirmed_reply(self):
        owner = self.setup_owner()
        received = {}

        class FakeProviderHandler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers["Content-Length"])
                received["body"] = json.loads(self.rfile.read(length))
                received["auth"] = self.headers.get("Authorization")
                body = (b'data: {"choices":[{"delta":{"content":"Streamed "}}]}\n\n'
                        b'data: {"choices":[{"delta":{"content":"answer."}}]}\n\n'
                        b'data: [DONE]\n\n')
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self, fmt, *args):
                pass

        upstream = ThreadingHTTPServer(("127.0.0.1", 0), FakeProviderHandler)
        upstream_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        upstream_thread.start()
        try:
            os.environ["IGRIS_AI_PROVIDER"] = "openai"
            os.environ["IGRIS_AI_API_KEY"] = "stream-test-key"
            os.environ["IGRIS_AI_API_URL"] = f"http://127.0.0.1:{upstream.server_port}/v1/chat/completions"
            status, body = self.request("POST", "/api/chat", {"message": "Stream this"}, owner,
                                        accept="text/event-stream", raw=True)
        finally:
            upstream.shutdown()
            upstream.server_close()
            upstream_thread.join(timeout=3)
        self.assertEqual(status, 200)
        self.assertIn('"type": "delta", "text": "Streamed "', body)
        self.assertIn('"type": "delta", "text": "answer."', body)
        self.assertIn('"type": "done"', body)
        self.assertEqual(received["auth"], "Bearer stream-test-key")
        self.assertEqual(received["body"]["messages"][-1], {"role": "user", "content": "Stream this"})
        conversations = self.request("GET", "/api/conversations", client=owner)[1]["conversations"]
        messages = self.request("GET", f"/api/conversations/{conversations[0]['id']}", client=owner)[1]["messages"]
        self.assertEqual([item["content"] for item in messages], ["Stream this", "Streamed answer."])

    def test_memory_can_be_edited_and_is_not_reclassified_by_member(self):
        owner = self.setup_owner()
        _, member = self.invite_member(owner)
        status, memory = self.request("POST", "/api/memories", {
            "content": "Original memory",
        }, owner)
        self.assertEqual(status, 201)
        status, _ = self.request("PATCH", f"/api/memories/{memory['id']}", {
            "content": "Edited memory", "source": "inferred",
        }, owner)
        self.assertEqual(status, 200)
        memories = self.request("GET", "/api/memories", client=owner)[1]["memories"]
        self.assertEqual(memories[0]["content"], "Edited memory")
        self.assertEqual(memories[0]["source"], "inferred")
        self.assertEqual(self.request("PATCH", f"/api/memories/{memory['id']}", {
            "content": "Member edit",
        }, member)[0], 404)

    def test_task_edit_and_conversation_rename_delete_are_owner_scoped(self):
        owner = self.setup_owner()
        _, member = self.invite_member(owner)
        status, task = self.request("POST", "/api/tasks", {"title": "Old title", "priority": "normal"}, owner)
        self.assertEqual(status, 201)
        status, _ = self.request("PATCH", f"/api/tasks/{task['id']}", {
            "title": "Edited title", "priority": "high", "status": "open",
        }, owner)
        self.assertEqual(status, 200)
        tasks = self.request("GET", "/api/tasks", client=owner)[1]["tasks"]
        self.assertEqual(tasks[0]["title"], "Edited title")
        self.assertEqual(tasks[0]["priority"], "high")
        self.assertEqual(self.request("PATCH", f"/api/tasks/{task['id']}",
                                      {"title": "Member edit"}, member)[0], 404)

        conversation_id = "owned-conversation"
        with server.connect(self.database) as db:
            db.execute("INSERT INTO conversations(id,user_id,title,created_at) VALUES(?,?,?,?)",
                       (conversation_id, owner["user_id"], "Original", server.stamp()))
        self.assertEqual(self.request("PATCH", f"/api/conversations/{conversation_id}",
                                      {"title": "Renamed"}, owner)[0], 200)
        self.assertEqual(self.request("DELETE", f"/api/conversations/{conversation_id}",
                                      client=member)[0], 404)
        self.assertEqual(self.request("DELETE", f"/api/conversations/{conversation_id}",
                                      client=owner)[0], 200)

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
