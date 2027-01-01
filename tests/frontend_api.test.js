const test = require("node:test");
const assert = require("node:assert/strict");
const api = require("../static/api.js");

test("adapter stays disconnected and never fabricates assistant output by default", async () => {
  api.setAdapter(null);
  assert.equal(api.isConnected(), false);
  assert.deepEqual(await api.getStatus(), {
    connected: false,
    message: "Demo mode · AI backend not connected",
  });
  await assert.rejects(api.sendMessage({ message: "Hello" }), {
    name: "BackendUnavailableError",
    message: "The IGRIS AI backend is not connected yet. Your message was not sent.",
  });
});

test("adapter validates required methods and forwards the clean message contract", async () => {
  assert.throws(() => api.setAdapter({ sendMessage() {} }), TypeError);
  const calls = [];
  api.setAdapter({
    async getStatus() { return { connected: true, message: "Test adapter" }; },
    async sendMessage(request) {
      calls.push(request);
      return { conversationId: "conversation-1", reply: "Real adapter response" };
    },
    async listConversations() { return { conversations: [] }; },
    async getConversation(id) { return { id, messages: [] }; },
    async renameConversation(id, title) { return { id, title }; },
    async deleteConversation(id) { return { id }; },
  });
  assert.equal(api.isConnected(), true);
  assert.deepEqual(await api.getStatus(), { connected: true, message: "Test adapter" });
  const request = { message: "Hello", conversationId: null, language: "en-US", signal: null };
  assert.deepEqual(await api.sendMessage(request), {
    conversationId: "conversation-1", reply: "Real adapter response",
  });
  assert.deepEqual(calls, [request]);
  assert.deepEqual(await api.getConversation("conversation-1"), {
    id: "conversation-1", messages: [],
  });
  api.setAdapter(null);
});

test("backend adapter consumes authenticated streamed replies and sends the session CSRF token", async () => {
  const calls = [];
  const encoder = new TextEncoder();
  const streamText = [
    { type: "start", conversation_id: "conversation-2" },
    { type: "delta", text: "Hello " },
    { type: "delta", text: "there." },
    { type: "done", conversation_id: "conversation-2" },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const split = Math.floor(streamText.length / 2);
  const backend = api.createBackendAdapter(async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/me") {
      return {
        ok: true,
        json: async () => ({
          authenticated: true,
          user: { role: "owner" },
          csrf_token: "session-csrf",
          chat_available: true,
          provider: { provider: "openai", model: "test-model" },
        }),
      };
    }
    return {
      ok: true,
      headers: { get: () => "text/event-stream; charset=utf-8" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(streamText.slice(0, split)));
          controller.enqueue(encoder.encode(streamText.slice(split)));
          controller.close();
        },
      }),
    };
  });
  const events = [];
  assert.deepEqual(await backend.getStatus(), {
    connected: true,
    message: "Configured · openai · test-model",
  });
  const result = await backend.sendMessage({
    message: "Hello",
    conversationId: null,
    onStart: (event) => events.push(event),
    onDelta: (text) => events.push(text),
  });
  assert.deepEqual(result, { conversationId: "conversation-2", reply: "Hello there." });
  assert.deepEqual(events, [
    { conversationId: "conversation-2" }, "Hello ", "there.",
  ]);
  assert.equal(calls[1].path, "/api/chat");
  assert.equal(calls[1].options.headers["X-CSRF-Token"], "session-csrf");
  assert.equal(JSON.parse(calls[1].options.body).message, "Hello");
});

test("backend adapter refuses to send messages when the owner provider is unavailable", async () => {
  const calls = [];
  const backend = api.createBackendAdapter(async (path) => {
    calls.push(path);
    return {
      ok: true,
      json: async () => ({
        authenticated: true,
        user: { role: "owner" },
        csrf_token: "session-csrf",
        chat_available: false,
        provider: { configured: false, message: "Configure an AI provider first." },
      }),
    };
  });
  await assert.rejects(backend.sendMessage({ message: "Do not send" }), {
    name: "BackendUnavailableError",
    message: "Configure an AI provider first.",
  });
  assert.deepEqual(calls, ["/api/me"]);
});
