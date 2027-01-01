(() => {
  const $ = (selector) => document.querySelector(selector);
  const state = {
    csrf: "", user: null, chatAvailable: false, conversation: null, page: "assistant",
    voice: true, generation: 0, recognition: null, abortController: null,
  };
  const auth = $("#auth");
  const app = $("#app");

  function notice(message, isError = false) {
    const node = $("#toast");
    node.textContent = message;
    node.classList.toggle("error", isError);
    node.hidden = false;
    window.clearTimeout(notice.timer);
    notice.timer = window.setTimeout(() => { node.hidden = true; }, 4200);
  }

  async function request(path, options = {}) {
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (options.method && options.method !== "GET" && state.csrf) headers["X-CSRF-Token"] = state.csrf;
    const response = await fetch(path, { ...options, headers, credentials: "same-origin", cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && state.user) expireLocalSession();
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  }

  function expireLocalSession() {
    state.generation += 1;
    state.csrf = "";
    state.user = null;
    state.chatAvailable = false;
    state.conversation = null;
    state.voice = false;
    state.recognition?.abort();
    state.abortController?.abort();
    window.speechSynthesis?.cancel();
    $("#stop-speech").disabled = true;
    resetTranscript();
    ["#task-list", "#memory-list", "#user-list", "#invitation-list",
      "#session-list", "#audit-list", "#conversation-history", "#invite-result"].forEach((selector) => $(selector).replaceChildren());
    ["#task-form", "#memory-form", "#invite-form"].forEach((selector) => $(selector).reset());
    ["#password", "#bootstrap-token", "#invite-token"].forEach((selector) => { $(selector).value = ""; });
    app.hidden = true;
    setAuthMode("login");
  }

  function setAuthMode(mode) {
    $("#auth").hidden = false;
    $("#app").hidden = true;
    $("#auth-error").hidden = true;
    $("#auth-form").dataset.mode = mode;
    const setup = mode === "setup";
    const invite = mode === "invite";
    $("#auth-title").textContent = setup ? "Set up your owner account." : invite ? "Join IGRIS." : "Welcome back.";
    $("#auth-copy").textContent = setup ? "Create the first and only owner account." :
      invite ? "Complete your invitation to create a private account." : "Sign in to your private workspace.";
    $("#bootstrap-wrap").hidden = !setup;
    $("#invite-wrap").hidden = !invite;
    $("#auth-submit").textContent = setup ? "Create owner account" : invite ? "Accept invitation" : "Sign in";
    $("#password").autocomplete = setup || invite ? "new-password" : "current-password";
    $("#show-login").hidden = !invite;
    $("#show-invite").hidden = setup || invite;
  }

  function showApp(user, csrf) {
    state.generation += 1;
    const generation = state.generation;
    state.user = user;
    state.csrf = csrf;
    state.chatAvailable = false;
    auth.hidden = true;
    app.hidden = false;
    $("#account-email").textContent = user.email;
    document.querySelectorAll(".owner-only").forEach((node) => { node.hidden = user.role !== "owner"; });
    $("#connection-badge").replaceChildren(document.createElement("span"),
      document.createTextNode("Demo · AI not connected"));
    $("#connection-badge").classList.remove("connected");
    $("#assistant-status").textContent = "The interface is ready. AI responses are unavailable until an approved backend adapter is connected.";
    $("#chat-form textarea").placeholder = "Type a message (demo only; not sent to AI)…";
    $("#chat-form textarea").disabled = false;
    $("#send-button").disabled = false;
    $("#mic-button").disabled = false;
    $("#history-wrap").hidden = true;
    $("#voice-status").textContent = "Microphone ready · AI demo mode";
    $("#voice-toggle").setAttribute("aria-pressed", "true");
    if (window.IgrisAssistantApi) {
      window.IgrisAssistantApi.getStatus().then((status) => {
        if (state.generation !== generation) return;
        if (status.connected === true && window.IgrisAssistantApi.isConnected()) {
          state.chatAvailable = true;
          $("#connection-badge").replaceChildren(document.createElement("span"),
            document.createTextNode(status.message || "Assistant backend connected"));
          $("#connection-badge").classList.add("connected");
          $("#assistant-status").textContent = "AI provider configured. The first request will verify provider connectivity.";
          $("#composer-footnote").textContent = "Provider requests are sent securely from the IGRIS server.";
          $("#history-wrap").hidden = false;
          loadConversationList().catch((error) => notice(error.message, true));
        } else {
          $("#assistant-status").textContent = status.message || "AI provider is unavailable.";
          $("#composer-footnote").textContent = status.message || "AI provider is unavailable.";
        }
      }).catch(() => {
        if (state.generation === generation) $("#voice-status").textContent = "Backend status unavailable · demo mode";
      });
    }
    loadWorkspace();
  }

  function setCoreState(mode) {
    const core = $("#core-visual");
    if (!core) return;
    core.classList.remove("listening", "processing", "thinking", "speaking", "error");
    if (mode !== "idle") core.classList.add(mode);
    const labels = {
      idle: "SYSTEM STANDING BY", listening: "LISTENING", processing: "PROCESSING", thinking: "PROCESSING",
      speaking: "SPEAKING", error: "ATTENTION REQUIRED",
    };
    $("#core-state").textContent = labels[mode] || labels.idle;
  }

  async function loadWorkspace() {
    const generation = state.generation;
    try {
      const [tasks, memories] = await Promise.all([request("/api/tasks"), request("/api/memories")]);
      if (generation !== state.generation) return;
      $("#task-count").textContent = tasks.tasks.filter((task) => task.status === "open").length;
      $("#memory-count").textContent = memories.memories.length;
      renderTasks(tasks.tasks);
      renderMemories(memories.memories);
      if (state.user.role === "owner") {
        const [users, invitations, sessions, events] = await Promise.all([
          request("/api/users"), request("/api/invitations"), request("/api/sessions"), request("/api/audit"),
        ]);
        if (generation !== state.generation) return;
        renderUsers(users.users);
        renderInvitations(invitations.invitations);
        renderSessions(sessions.sessions);
        renderAudit(events.events);
      }
    } catch (error) {
      notice(error.message, true);
    }
  }

  function emptyList(target, text) {
    target.replaceChildren();
    const row = document.createElement("p");
    row.className = "empty-state";
    row.textContent = text;
    target.append(row);
  }

  function dataRow(title, subtitle, action, actionText, className = "") {
    const row = document.createElement("div");
    row.className = "data-row";
    const main = document.createElement("div");
    main.className = "data-row-main";
    const label = document.createElement("span");
    label.className = "data-row-title";
    label.textContent = title;
    main.append(label);
    if (subtitle) {
      const detail = document.createElement("span");
      detail.className = "data-row-sub";
      detail.textContent = subtitle;
      main.append(detail);
    }
    row.append(main);
    if (action) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = actionText;
      button.addEventListener("click", action);
      row.append(button);
    }
    if (className) row.classList.add(className);
    return row;
  }

  function renderTasks(tasks) {
    const list = $("#task-list");
    list.replaceChildren();
    if (!tasks.length) return emptyList(list, "Your task list is clear.");
    tasks.forEach((task) => {
      const due = task.due_at ? `Due ${new Date(task.due_at).toLocaleString()}` : "No due date";
      const row = dataRow(task.title, `${task.status === "completed" ? "Completed" : due} · ${task.priority} priority`,
        async () => {
          try {
            await request(`/api/tasks/${encodeURIComponent(task.id)}`, {
              method: "PATCH", body: JSON.stringify({ status: task.status === "open" ? "completed" : "open" }),
            });
            await loadWorkspace();
          } catch (error) { notice(error.message, true); }
        }, task.status === "open" ? "Complete" : "Reopen");
      const edit = document.createElement("button");
      edit.type = "button";
      edit.textContent = "Edit";
      edit.addEventListener("click", async () => {
        const title = window.prompt("Task title", task.title);
        if (!title) return;
        const priority = window.prompt("Priority: low, normal, or high", task.priority);
        if (!priority || !["low", "normal", "high"].includes(priority)) return;
        try {
          await request(`/api/tasks/${encodeURIComponent(task.id)}`, {
            method: "PATCH", body: JSON.stringify({ title, priority }),
          });
          await loadWorkspace();
        } catch (error) { notice(error.message, true); }
      });
      row.insertBefore(edit, row.querySelector("button"));
      const priority = document.createElement("span");
      priority.className = `priority ${task.priority}`;
      priority.textContent = task.priority;
      row.prepend(priority);
      list.append(row);
    });
  }

  function renderMemories(memories) {
    const list = $("#memory-list");
    list.replaceChildren();
    if (!memories.length) return emptyList(list, "No memories saved. Add only details you want retained.");
    memories.forEach((memory) => {
      const row = dataRow(memory.content,
        `Saved ${new Date(memory.created_at).toLocaleString()} · ${memory.source || "explicit"}`, async () => {
          try {
            await request(`/api/memories/${encodeURIComponent(memory.id)}`, { method: "DELETE" });
            await loadWorkspace();
          } catch (error) { notice(error.message, true); }
        }, "Forget");
      const edit = document.createElement("button");
      edit.type = "button";
      edit.textContent = "Edit";
      edit.addEventListener("click", async () => {
        const content = window.prompt("Memory", memory.content);
        if (!content) return;
        try {
          await request(`/api/memories/${encodeURIComponent(memory.id)}`, {
            method: "PATCH", body: JSON.stringify({ content, source: "explicit" }),
          });
          await loadWorkspace();
        } catch (error) { notice(error.message, true); }
      });
      row.insertBefore(edit, row.querySelector("button"));
      list.append(row);
    });
  }

  function renderUsers(users) {
    const list = $("#user-list");
    list.replaceChildren();
    users.forEach((account) => {
      const role = account.role === "owner" ? "Owner" : account.role === "admin" ? "Admin" : "Member";
      const row = dataRow(account.email, `${role} · ${account.active ? "Active" : "Suspended"}`,
        account.role === "owner" ? null : async () => {
          try {
            const action = account.active ? "suspend" : "restore";
            await request(`/api/users/${encodeURIComponent(account.id)}/${action}`, {
              method: "POST", body: "{}",
            });
            await loadWorkspace();
          } catch (error) { notice(error.message, true); }
        }, account.active ? "Suspend" : "Restore");
      list.append(row);
    });
  }

  function renderInvitations(invitations) {
    const list = $("#invitation-list");
    list.replaceChildren();
    const pending = invitations.filter((invite) => !invite.revoked_at && !invite.accepted_at &&
      new Date(invite.expires_at) > new Date());
    if (!pending.length) return emptyList(list, "No pending invitations.");
    pending.forEach((invite) => list.append(dataRow(invite.email,
      `${invite.role} · expires ${new Date(invite.expires_at).toLocaleString()}`,
      async () => {
        try {
          await request(`/api/invitations/${encodeURIComponent(invite.id)}/revoke`, {
            method: "POST", body: "{}",
          });
          await loadWorkspace();
        } catch (error) { notice(error.message, true); }
      }, "Revoke")));
  }

  function renderSessions(sessions) {
    const list = $("#session-list");
    list.replaceChildren();
    if (!sessions.length) return emptyList(list, "No active sessions.");
    sessions.forEach((session) => list.append(dataRow(
      `${session.email}${session.is_current ? " · this device" : ""}`,
      `Created ${new Date(session.created_at).toLocaleString()} · expires ${new Date(session.expires_at).toLocaleString()}`,
      session.is_current ? null : async () => {
        try {
          await request(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
          await loadWorkspace();
        } catch (error) { notice(error.message, true); }
      }, "Revoke",
    )));
  }

  function renderAudit(events) {
    const list = $("#audit-list");
    list.replaceChildren();
    if (!events.length) return emptyList(list, "No account activity recorded.");
    events.forEach((event) => {
      const details = event.details ? JSON.parse(event.details) : {};
      const summary = Object.entries(details).map(([key, value]) => `${key}: ${value}`).join(" · ");
      list.append(dataRow(event.action.replaceAll("_", " "), `${event.actor_email || "System"} · ${new Date(event.created_at).toLocaleString()}${summary ? ` · ${summary}` : ""}`));
    });
  }

  async function loadConversationList() {
    if (!window.IgrisAssistantApi || !window.IgrisAssistantApi.isConnected()) return;
    const generation = state.generation;
    const data = await window.IgrisAssistantApi.listConversations();
    if (generation !== state.generation) return;
    const list = $("#conversation-history");
    list.replaceChildren();
    data.conversations.forEach((conversation) => {
      const item = document.createElement("div");
      item.className = "history-item-wrap";
      item.classList.toggle("selected", conversation.id === state.conversation);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "history-item";
      button.textContent = conversation.title;
      const actions = document.createElement("span");
      actions.className = "history-actions";
      const rename = document.createElement("button");
      rename.type = "button";
      rename.textContent = "Rename";
      rename.addEventListener("click", async (event) => {
        event.stopPropagation();
        const title = window.prompt("Conversation title", conversation.title);
        if (!title) return;
        try {
          await window.IgrisAssistantApi.renameConversation(conversation.id, title);
          await loadConversationList();
        } catch (error) { notice(error.message, true); }
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Delete";
      remove.addEventListener("click", async (event) => {
        event.stopPropagation();
        if (!window.confirm("Delete this conversation and all of its messages?")) return;
        try {
          await window.IgrisAssistantApi.deleteConversation(conversation.id);
          if (state.conversation === conversation.id) resetTranscript();
          await loadConversationList();
        } catch (error) { notice(error.message, true); }
      });
      actions.append(rename, remove);
      button.addEventListener("click", async () => {
        const selectedGeneration = state.generation;
        try {
          const result = await window.IgrisAssistantApi.getConversation(conversation.id);
          if (selectedGeneration !== state.generation) return;
          state.conversation = conversation.id;
          resetTranscript();
          result.messages.forEach((message) => addBubble(message.role, message.content));
          await loadConversationList();
          setPage("assistant");
        } catch (error) { notice(error.message, true); }
      });
      item.append(button, actions);
      list.append(item);
    });
  }

  function resetTranscript() {
    state.conversation = null;
    const welcome = document.createElement("div");
    welcome.className = "welcome-state";
    const status = document.createElement("p");
    status.className = "muted";
    status.id = "assistant-status";
    status.textContent = state.chatAvailable
      ? "Your private assistant is ready."
      : "Demo mode · AI is not connected. Your messages are not sent to an AI service.";
    welcome.append(status);
    $("#transcript").replaceChildren(welcome);
    setCoreState("idle");
  }

  function setPage(page) {
    if (page === "control" && state.user.role !== "owner") return;
    state.page = page;
    document.querySelectorAll(".page").forEach((node) => { node.hidden = node.id !== `page-${page}`; });
    document.querySelectorAll(".nav-item[data-page]").forEach((node) => {
      node.classList.toggle("active", node.dataset.page === page);
    });
    $("#page-title").textContent = ({ assistant: "Assistant", tasks: "Tasks", memory: "Memory", control: "Owner control" })[page];
    $(".sidebar").classList.remove("open");
  }

  document.querySelectorAll("[data-page]").forEach((node) => node.addEventListener("click", () => setPage(node.dataset.page)));
  $("#menu-toggle").addEventListener("click", () => $(".sidebar").classList.toggle("open"));
  $("#show-login").addEventListener("click", () => setAuthMode("login"));
  $("#show-invite").addEventListener("click", () => setAuthMode("invite"));

  $("#auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const mode = event.currentTarget.dataset.mode;
    const errorBox = $("#auth-error");
    errorBox.hidden = true;
    const payload = { email: $("#email").value.trim(), password: $("#password").value };
    const path = mode === "setup" ? "/api/setup" : mode === "invite" ? "/api/invitations/accept" : "/api/login";
    if (mode === "setup") payload.bootstrap_token = $("#bootstrap-token").value;
    if (mode === "invite") payload.invitation_token = $("#invite-token").value;
    try {
      const data = await request(path, { method: "POST", body: JSON.stringify(payload) });
      if (mode === "setup") $("#bootstrap-token").value = "";
      if (mode === "invite") $("#invite-token").value = "";
      history.replaceState(null, "", "/");
      showApp(data.user, data.csrf_token, data.chat_available || false);
      $("#password").value = "";
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
    }
  });

  $("#logout").addEventListener("click", async () => {
    try { await request("/api/logout", { method: "POST", body: "{}" }); } catch { /* Expired sessions are locked locally too. */ }
    expireLocalSession();
  });
  $("#new-chat").addEventListener("click", resetTranscript);

  $("#task-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const due = $("#task-due").value ? new Date($("#task-due").value).toISOString() : null;
    try {
      await request("/api/tasks", { method: "POST", body: JSON.stringify({
        title: $("#task-title").value, due_at: due, priority: $("#task-priority").value,
      }) });
      form.reset();
      await loadWorkspace();
      notice("Task saved.");
    } catch (error) { notice(error.message, true); }
  });

  $("#memory-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      await request("/api/memories", { method: "POST", body: JSON.stringify({ content: $("#memory-content").value }) });
      form.reset();
      await loadWorkspace();
      notice("Memory saved.");
    } catch (error) { notice(error.message, true); }
  });

  $("#invite-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const generation = state.generation;
    try {
      const data = await request("/api/invitations", { method: "POST", body: JSON.stringify({
        email: $("#invite-email").value, role: $("#invite-role").value,
      }) });
      if (generation !== state.generation) return;
      const result = $("#invite-result");
      const link = `${location.origin}/?invite=${encodeURIComponent(data.invitation_token)}`;
      result.replaceChildren();
      const text = document.createElement("p");
      text.textContent = "Copy and deliver this invitation link through a trusted channel. It is shown only once.";
      const input = document.createElement("input");
      input.readOnly = true;
      input.value = link;
      input.setAttribute("aria-label", "Invitation link");
      input.className = "invite-link";
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "button secondary";
      copy.textContent = "Copy link";
      copy.addEventListener("click", async () => {
        await navigator.clipboard.writeText(link);
        notice("Invitation link copied.");
      });
      result.append(text, input, copy);
      result.hidden = false;
      form.reset();
      await loadWorkspace();
    } catch (error) { notice(error.message, true); }
  });

  function addBubble(role, content, className = "") {
    const transcript = $("#transcript");
    transcript.querySelector(".welcome-state")?.remove();
    const bubble = document.createElement("div");
    bubble.className = `chat-bubble ${role} ${className}`;
    bubble.dir = "auto";
    bubble.textContent = content;
    transcript.append(bubble);
    transcript.scrollTop = transcript.scrollHeight;
    return bubble;
  }

  $("#chat-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("#message");
    const message = input.value.trim();
    if (!message) return;
    const generation = state.generation;
    input.value = "";
    addBubble("user", message);
    const waiting = addBubble("assistant", "Connecting to IGRIS…");
    setCoreState("processing");
    $("#send-button").disabled = true;
    try {
      state.abortController = new AbortController();
      const result = await window.IgrisAssistantApi.sendMessage({
        message,
        conversationId: state.conversation,
        language: $("#language").value,
        signal: state.abortController.signal,
        onStart: ({ conversationId }) => {
          if (generation === state.generation) state.conversation = conversationId;
        },
        onDelta: (delta) => {
          if (generation !== state.generation) return;
          waiting.textContent = waiting.textContent === "Connecting to IGRIS…"
            ? delta : waiting.textContent + delta;
          $("#transcript").scrollTop = $("#transcript").scrollHeight;
        },
      });
      if (generation !== state.generation) return;
      if (!result || typeof result.reply !== "string" || !result.reply.trim()) {
        throw new Error("IGRIS returned an invalid response.");
      }
      state.conversation = result.conversationId || state.conversation;
      waiting.textContent = result.reply;
      if (state.voice) speak(result.reply);
      else setCoreState("idle");
      await loadConversationList();
    } catch (error) {
      if (generation !== state.generation) return;
      waiting.remove();
      const message = error.name === "BackendUnavailableError"
        ? error.message
        : error.name === "AbortError" ? "Request stopped." : error.message || "IGRIS could not connect.";
      addBubble("assistant", message, "error");
      $("#voice-status").textContent = message;
      setCoreState("error");
    } finally {
      state.abortController = null;
      $("#send-button").disabled = false;
    }
  });

  function speak(text) {
    if (!("speechSynthesis" in window)) {
      setCoreState("idle");
      return;
    }
    window.speechSynthesis.cancel();
    $("#stop-speech").disabled = false;
    $("#voice-status").textContent = "IGRIS is speaking · tap Stop Speaking to interrupt";
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = $("#language").value;
    utterance.rate = 0.96;
    utterance.pitch = 0.92;
    utterance.onstart = () => setCoreState("speaking");
    utterance.onend = () => {
      $("#stop-speech").disabled = true;
      setCoreState("idle");
      $("#voice-status").textContent = "Microphone ready";
    };
    utterance.onerror = () => {
      $("#stop-speech").disabled = true;
      setCoreState("idle");
      $("#voice-status").textContent = "Speech playback failed · read the transcript";
    };
    window.speechSynthesis.speak(utterance);
  }

  $("#voice-toggle").addEventListener("click", () => {
    state.voice = !state.voice;
    $("#voice-toggle").setAttribute("aria-pressed", String(state.voice));
    $("#voice-toggle").setAttribute("aria-label", state.voice ? "Spoken replies enabled" : "Spoken replies disabled");
    if (!state.voice) window.speechSynthesis?.cancel();
    notice(state.voice ? "Spoken replies enabled." : "Spoken replies disabled.");
  });

  $("#stop-speech").addEventListener("click", () => {
    window.speechSynthesis?.cancel();
    $("#stop-speech").disabled = true;
    setCoreState("idle");
    $("#voice-status").textContent = "Speech stopped";
  });

  $("#mic-button").addEventListener("click", () => {
    if (state.recognition) {
      state.recognition.stop();
      state.recognition = null;
      $("#mic-button").classList.remove("recording");
      $("#mic-label").textContent = "Tap to speak";
      $("#voice-status").textContent = "Listening stopped";
      setCoreState("idle");
      return;
    }
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      $("#voice-status").textContent = "Voice input is unsupported here · type your message below";
      notice("Speech recognition is not available. Text input remains available.", true);
      return;
    }
    const recognition = new Recognition();
    state.recognition = recognition;
    recognition.lang = $("#language").value;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => {
      $("#mic-button").classList.add("recording");
      $("#mic-label").textContent = "Listening · tap to stop";
      $("#voice-status").textContent = "Listening now · speak clearly";
      setCoreState("listening");
    };
    recognition.onresult = (event) => {
      $("#message").value = event.results[0][0].transcript;
      $("#message").focus();
      $("#chat-form").requestSubmit();
    };
    recognition.onerror = (event) => {
      state.recognition = null;
      $("#mic-button").classList.remove("recording");
      $("#mic-label").textContent = "Tap to speak";
      setCoreState("error");
      const code = event.error;
      const message = code === "not-allowed" || code === "service-not-allowed"
        ? "Microphone permission denied · allow microphone access in browser settings"
        : code === "audio-capture" ? "No microphone was found · text input remains available"
          : code === "no-speech" ? "No speech detected · tap the microphone to try again"
            : code === "network" ? "Speech recognition service is unavailable"
              : "Microphone unavailable · text input remains available";
      $("#voice-status").textContent = message;
      notice(message, true);
    };
    recognition.onend = () => {
      if (state.recognition === recognition) state.recognition = null;
      $("#mic-button").classList.remove("recording");
      $("#mic-label").textContent = "Tap to speak";
      if ($("#core-state").textContent === "LISTENING") setCoreState("idle");
    };
    try {
      recognition.start();
    } catch (error) {
      state.recognition = null;
      $("#voice-status").textContent = "Microphone could not start · check browser permission";
      notice("Microphone could not start. Check browser permission.", true);
    }
  });

  window.addEventListener("online", () => { $("#offline-banner").hidden = true; if (state.user) loadWorkspace(); });
  window.addEventListener("offline", () => { $("#offline-banner").hidden = false; });

  async function boot() {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
    if (!navigator.onLine) $("#offline-banner").hidden = false;
    const invite = new URLSearchParams(location.search).get("invite");
    if (invite) {
      $("#invite-token").value = invite;
      history.replaceState(null, "", "/");
      setAuthMode("invite");
      return;
    }
    try {
      const me = await request("/api/me");
      if (me.authenticated) {
        showApp(me.user, me.csrf_token, me.chat_available);
        return;
      }
      const status = await request("/api/status");
      setAuthMode(status.needs_setup ? "setup" : "login");
    } catch {
      try {
        const status = await request("/api/status");
        setAuthMode(status.needs_setup ? "setup" : "login");
      } catch {
        setAuthMode("login");
        $("#auth-error").textContent = "The IGRIS server is unavailable. Reconnect and try again.";
        $("#auth-error").hidden = false;
      }
    }
  }

  boot();
})();
