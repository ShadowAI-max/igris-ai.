(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else api.setAdapter(api.createBackendAdapter());
  if (root) root.IgrisAssistantApi = api;
})(typeof globalThis === "object" ? globalThis : this, function () {
  class BackendUnavailableError extends Error {
    constructor(message = "The IGRIS AI backend is not connected yet. Your message was not sent.") {
      super(message);
      this.name = "BackendUnavailableError";
    }
  }

  const methods = [
    "getStatus",
    "sendMessage",
    "listConversations",
    "getConversation",
    "renameConversation",
    "deleteConversation",
  ];
  let adapter = null;

  function setAdapter(candidate) {
    if (candidate === null) {
      adapter = null;
      return;
    }
    if (!candidate || methods.some((name) => typeof candidate[name] !== "function")) {
      throw new TypeError(`Assistant adapter must implement: ${methods.join(", ")}.`);
    }
    adapter = candidate;
  }

  function requireAdapter() {
    if (!adapter) throw new BackendUnavailableError();
    return adapter;
  }

  function createBackendAdapter(fetcher = (...args) => fetch(...args)) {
    let csrfToken = "";
    let status = null;

    async function request(path, options = {}) {
      const headers = { ...(options.headers || {}) };
      if (options.method && options.method !== "GET" && csrfToken) {
        headers["X-CSRF-Token"] = csrfToken;
      }
      const response = await fetcher(path, {
        ...options,
        headers,
        credentials: "same-origin",
        cache: "no-store",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
      return data;
    }

    function consumeEvent(frame, callbacks, state) {
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim()).join("\n");
      if (!data) return;
      const event = JSON.parse(data);
      if (event.type === "start") {
        state.conversationId = event.conversation_id;
        callbacks.onStart?.({ conversationId: event.conversation_id });
      } else if (event.type === "delta" && typeof event.text === "string") {
        state.reply += event.text;
        callbacks.onDelta?.(event.text);
      } else if (event.type === "error") {
        throw new Error(event.error || "The AI provider could not complete the response.");
      } else if (event.type === "done") {
        state.conversationId = event.conversation_id || state.conversationId;
        state.done = true;
      }
    }

    async function sendMessage(input) {
      if (!status) await getStatus();
      if (!status?.connected) {
        throw new BackendUnavailableError(status?.message ||
          "The AI provider is unavailable. Configure a provider before sending messages.");
      }
      const response = await fetcher("/api/chat", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        signal: input.signal,
        headers: {
          "Content-Type": "application/json",
          "Accept": "text/event-stream, application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({
          message: input.message,
          conversation_id: input.conversationId || null,
        }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `Request failed (${response.status}).`);
      }
      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        const result = await response.json();
        return { conversationId: result.conversation_id, reply: result.reply };
      }
      if (!response.body?.getReader) {
        throw new Error("Streaming responses are not supported in this browser.");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const state = { conversationId: null, reply: "", done: false };
      let buffer = "";
      while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() || "";
        for (const frame of frames) consumeEvent(frame, input, state);
        if (done) break;
      }
      if (buffer.trim()) consumeEvent(buffer, input, state);
      if (!state.done) throw new Error("The response stream ended before IGRIS completed its reply.");
      return { conversationId: state.conversationId, reply: state.reply };
    }

    async function getStatus() {
      const data = await request("/api/me");
      csrfToken = data.csrf_token || "";
      const available = data.authenticated === true && data.chat_available === true &&
        data.user?.role === "owner";
      const providerStatus = data.provider || {};
      status = {
        connected: available,
        message: available
          ? `Configured · ${providerStatus.provider || "AI"} · ${providerStatus.model || "model"}`
          : providerStatus.message || "Demo mode · AI backend not connected",
      };
      return status;
    }

    return {
      getStatus,
      sendMessage,
      listConversations: () => request("/api/conversations"),
      getConversation: async (id) => ({
        id,
        ...await request(`/api/conversations/${encodeURIComponent(id)}`),
      }),
      renameConversation: async (id, title) => {
        await request(`/api/conversations/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title }),
        });
        return { id, title };
      },
      deleteConversation: async (id) => {
        await request(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
        return { id };
      },
    };
  }

  return Object.freeze({
    BackendUnavailableError,
    setAdapter,
    createBackendAdapter,
    isConnected: () => adapter !== null,
    getStatus: () => adapter
      ? adapter.getStatus()
      : Promise.resolve({ connected: false, message: "Demo mode · AI backend not connected" }),
    sendMessage: async (request) => requireAdapter().sendMessage(request),
    listConversations: () => requireAdapter().listConversations(),
    getConversation: (id) => requireAdapter().getConversation(id),
    renameConversation: (id, title) => requireAdapter().renameConversation(id, title),
    deleteConversation: (id) => requireAdapter().deleteConversation(id),
  });
});
