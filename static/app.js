(() => {
  const $ = (selector) => document.querySelector(selector);
  const state = { csrf: "", user: null, chatAvailable: false, conversation: null, page: "assistant", voice: false, generation: 0 };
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
    window.speechSynthesis?.cancel();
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

  function showApp(user, csrf, chatAvailable = false) {
    state.generation += 1;
    state.user = user;
    state.csrf = csrf;
    state.chatAvailable = chatAvailable;
    auth.hidden = true;
    app.hidden = false;
    $("#account-email").textContent = user.email;
    document.querySelectorAll(".owner-only").forEach((node) => { node.hidden = user.role !== "owner"; });
    $("#connection-badge").replaceChildren(document.createElement("span"),
      document.createTextNode(chatAvailable ? "Secure chat connected" : "Assistant not configured"));
    $("#connection-badge").classList.toggle("connected", chatAvailable);
    $("#assistant-status").textContent = chatAvailable
      ? "Your private assistant is ready."
      : "This platform is in its secure foundation milestone. AI chat is not configured yet.";
    $("#chat-form textarea").placeholder = chatAvailable
      ? "Ask IGRIS anything…"
      : "Chat becomes available when the owner configures the secure AI integration";
    $("#chat-form textarea").disabled = !chatAvailable;
    $("#send-button").disabled = !chatAvailable;
    $("#mic-button").disabled = !chatAvailable;
    $("#history-wrap").hidden = !chatAvailable;
    loadWorkspace();
  }

  function setCoreState(mode) {
    const core = $("#core-visual");
    if (!core) return;
    core.classList.remove("listening", "thinking", "speaking", "error");
    if (mode !== "idle") core.classList.add(mode);
    const labels = {
      idle: "SYSTEM STANDING BY", listening: "LISTENING", thinking: "THINKING",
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
      if (state.chatAvailable) await loadConversationList();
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
    memories.forEach((memory) => list.append(dataRow(memory.content,
      `Saved ${new Date(memory.created_at).toLocaleString()}`, async () => {
        try {
          await request(`/api/memories/${encodeURIComponent(memory.id)}`, { method: "DELETE" });
          await loadWorkspace();
        } catch (error) { notice(error.message, true); }
      }, "Forget")));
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
    const generation = state.generation;
    const data = await request("/api/conversations");
    if (generation !== state.generation) return;
    const list = $("#conversation-history");
    list.replaceChildren();
    data.conversations.forEach((conversation) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "history-item";
      button.textContent = conversation.title;
      button.classList.toggle("selected", conversation.id === state.conversation);
      button.addEventListener("click", async () => {
        const selectedGeneration = state.generation;
        try {
          const result = await request(`/api/conversations/${encodeURIComponent(conversation.id)}`);
          if (selectedGeneration !== state.generation) return;
          state.conversation = conversation.id;
          resetTranscript();
          result.messages.forEach((message) => addBubble(message.role, message.content));
          await loadConversationList();
          setPage("assistant");
        } catch (error) { notice(error.message, true); }
      });
      list.append(button);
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
      : "This platform is in its secure foundation milestone. AI chat is not configured yet.";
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
    if (!state.chatAvailable) return;
    const input = $("#message");
    const message = input.value.trim();
    if (!message) return;
    const generation = state.generation;
    input.value = "";
    addBubble("user", message);
    const waiting = addBubble("assistant", "Thinking…");
    setCoreState("thinking");
    $("#send-button").disabled = true;
    try {
      const data = await request("/api/chat", { method: "POST", body: JSON.stringify({
        message, conversation_id: state.conversation,
      }) });
      if (generation !== state.generation) return;
      state.conversation = data.conversation_id;
      waiting.textContent = data.reply;
      if (state.voice) speak(data.reply);
      else setCoreState("idle");
      await loadConversationList();
    } catch (error) {
      if (generation !== state.generation) return;
      waiting.remove();
      addBubble("assistant", error.message, "error");
      setCoreState("error");
      window.setTimeout(() => setCoreState("idle"), 2200);
    } finally { $("#send-button").disabled = false; }
  });

  function speak(text) {
    if (!("speechSynthesis" in window)) {
      setCoreState("idle");
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = $("#language").value;
    utterance.rate = 0.96;
    utterance.pitch = 0.92;
    utterance.onstart = () => setCoreState("speaking");
    utterance.onend = () => setCoreState("idle");
    utterance.onerror = () => setCoreState("idle");
    window.speechSynthesis.speak(utterance);
  }

  $("#voice-toggle").addEventListener("click", () => {
    state.voice = !state.voice;
    $("#voice-toggle").setAttribute("aria-pressed", String(state.voice));
    if (!state.voice) window.speechSynthesis?.cancel();
    notice(state.voice ? "Spoken replies enabled." : "Spoken replies disabled.");
  });

  $("#mic-button").addEventListener("click", () => {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) return notice("Speech recognition is not available in this browser.", true);
    const recognition = new Recognition();
    recognition.lang = $("#language").value;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => setCoreState("listening");
    recognition.onresult = (event) => {
      $("#message").value = event.results[0][0].transcript;
      $("#message").focus();
    };
    recognition.onerror = () => {
      setCoreState("error");
      notice("Microphone access failed. Text input is still available.", true);
    };
    recognition.onend = () => setCoreState("idle");
    recognition.start();
    notice("Listening…");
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
