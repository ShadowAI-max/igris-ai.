# IGRIS private AI platform

IGRIS is being developed as a private, account-isolated personal AI platform. This repository originally contained four n8n workflow exports and no application or server code. The current implementation is the security and application foundation; it is not yet a complete AI operating system.

## Repository audit

The existing workflows are `IGRIS_WEB_APP.json`, `IGRIS_CORE_ORCHESTRATOR.json`, `IGRIS_AI_BRAIN.json`, and `IGRIS_ERROR_HANDLER.json`.

- `IGRIS_WEB_APP.json` serves a single-page chat client. It takes a shared `X-IGRIS-KEY` from the user in the browser and sends it directly to the n8n webhook, and hardcodes `session_id: "phone"`. The export does not contain a literal key, but this browser-to-webhook credential flow is not reused by the new app.
- `IGRIS_CORE_ORCHESTRATOR.json` authenticates with an n8n Header Auth credential, loads and saves conversation history by caller-provided session ID, and validates messages up to 4,000 characters. Its shared Data Table is not scoped by account.
- `IGRIS_AI_BRAIN.json` uses a configured Gemini credential and shared task/memory rows. The workflow itself warns that scheduled reminders, browsing, code execution, and deployments are unavailable.
- `IGRIS_ERROR_HANDLER.json` redacts some common credential patterns before writing workflow error details to a Data Table.
- The exports contain credential references and n8n Data Table/workflow IDs, but not the credential values. This repo has no deployment configuration, database migrations, or workflow documentation beyond the exports.

The old web workflow is retained as a historical export and must not be used as the new public application: it sends a user-entered shared credential from the browser and does not provide account isolation.

## Architecture and milestones

1. **Foundation (implemented):** standalone Python standard-library HTTP server, versioned SQLite schema, one-time owner setup, invitation-only account creation, secure cookie sessions, CSRF checks, process-local rate limits, audit events, and account-scoped tasks/memories/conversations.
2. **Private platform:** owner administration, invitation delivery/email verification, account suspension/session revocation, project sharing, password recovery, optional MFA, and complete authorization tests.
3. **Mobile interface:** responsive assistant dashboard, accessible purple visual system, PWA shell, offline fallback, and supported-browser voice.
4. **Assistant services (owner-only implementation):** backend-only provider adapters, streamed chat, persistent owner conversations and contextual memory/tasks are implemented. Reminder delivery and research remain future work; the legacy n8n tables still require tenant migration before invited-user AI can be enabled.
5. **Agents and integrations:** permissioned registry, coding/research/automation agents, GitHub integration, and controlled change proposals.
6. **Production readiness:** deployment hardening, operational monitoring, backup/restore, security and cross-account tests, and documented rollback.

No phase should claim a capability as ready until it is implemented and tested. Destructive or external actions require explicit approval. The existing n8n workflow is not modified in this milestone; its shared tables must be migrated before non-owner chat or tools can be enabled.

### Account-aware AI integration gate

The chat route authenticates the web session and derives account ownership from it; browser-supplied account/session IDs are ignored. Direct model providers use the app's account-scoped SQLite conversations, memories, and tasks. The optional legacy n8n bridge is owner-only and passes the authenticated owner's ID as its session ID, but n8n still uses globally shared conversation/task/memory tables and does not receive a cryptographically authenticated IGRIS principal. Do not enable this bridge for invited accounts.

Before multi-user AI is enabled:

1. Define an internal service contract that conveys an authenticated account ID from the backend, never from model output or caller JSON. Keep the n8n credential private and restrict the webhook to trusted backend traffic; authentication of the webhook alone is not account authorization.
2. Add `user_id` to all conversation, memory, and task rows; apply the trusted principal as a mandatory filter to every read, insert, update, completion, and deletion. Tool schemas must not permit agents to select or override `user_id`.
3. Backfill existing rows only to the verified owner. Keep unknown/unattributable rows inaccessible until manually reviewed; do not infer ownership from the caller-supplied `session_id`.
4. Test two-account read/write/delete isolation through the actual webhook, plus revoked-session, role, and tool permission cases. Enable invited-user chat only after those checks pass in the deployed workflow and the backend integration.

## Verification state

The automated Python and Node suites exercise HTTP authentication, authorization, account scoping, sessions, invitations, audit visibility, persistence across an HTTP server restart, provider streaming through a local mock endpoint, frontend SSE handling, and PWA assets. A live paid/external provider was not configured or tested. Tests do not prove email delivery/verification, push reminders, offline behavior on a physical device, or Android installation. Web Speech API availability depends on the browser and OS; microphone permission and speech quality require manual device testing.

## Run locally

Requires Python 3.11 or newer. No third-party packages are required.

```sh
export IGRIS_BOOTSTRAP_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
export IGRIS_COOKIE_SECURE=0
python3 server.py
```

Open `http://127.0.0.1:8000`. Enter the bootstrap token once to create the first owner. The setup endpoint permanently closes after the first account is created. The session cookie is Secure by default; disable that only for local HTTP development as shown above. For production, terminate TLS at a trusted reverse proxy, keep `IGRIS_COOKIE_SECURE=1`, configure a strong bootstrap token before first startup, and restrict network access to the application. Do not expose the development server directly to the Internet.

The database defaults to `./data/igris.sqlite3`; set `IGRIS_DATABASE` to an absolute path on persistent storage. Back up this database using a consistent SQLite backup procedure.

Run the automated suites with:

```sh
python3 -m unittest discover -s tests -v
node --test tests/frontend_api.test.js
```

### Optional n8n owner chat proxy

The backend can call the existing chat webhook only for the owner account, and only when both `IGRIS_N8N_CHAT_URL` and `IGRIS_N8N_API_KEY` are configured. The key stays server-side. The n8n workflow still has shared task/memory tables, so invited accounts are deliberately denied this integration until those workflows have been migrated and tested for tenant isolation. The backend does not claim chat is available when it is not configured.

The n8n credential must be configured to accept the `X-IGRIS-KEY` header. Use the existing deployment's exact webhook URL only after verifying it in the n8n instance. Do not put credentials in the frontend, source control, or logs.

### Direct AI provider configuration

The owner can use a server-side OpenAI-compatible or Gemini provider. Configure these environment variables before starting the server; never place provider credentials in browser code or commit them:

```sh
export IGRIS_AI_PROVIDER=openai
export IGRIS_AI_API_KEY="your-provider-key"
export IGRIS_AI_MODEL="gpt-4o-mini"
# Optional for OpenAI-compatible gateways; defaults to OpenAI's chat completions URL.
# export IGRIS_AI_API_URL="https://provider.example/v1/chat/completions"
python3 server.py
```

For Gemini, set `IGRIS_AI_PROVIDER=gemini` and the server uses Google's streaming API by default. `IGRIS_AI_MODEL` can override the default model. `IGRIS_AI_API_URL` can supply a custom endpoint where supported. The browser checks the authenticated `/api/me` status and only sends chat requests when the owner provider is configured; OpenAI-compatible and Gemini responses stream to the interface and persist after completion. If a provider is missing or fails, IGRIS displays an error instead of inventing a reply. The UI adapter uses the existing authenticated `/api/chat` and conversation routes; account identity and CSRF validation remain server-side.

The provider itself was validated against a local mock SSE endpoint only. A successful response from a real provider requires a valid key, network access, and provider-side account/model availability. Tasks and memories are stored per account and included as context; reminder scheduling and notification delivery are not implemented.

## Configuration and known gaps

| Variable | Purpose |
| --- | --- |
| `IGRIS_BOOTSTRAP_TOKEN` | One-time first-owner setup secret; required while no owner exists. |
| `IGRIS_DATABASE` | SQLite file path; defaults to `./data/igris.sqlite3`. |
| `IGRIS_HOST` / `IGRIS_PORT` | Bind address and port; defaults to `127.0.0.1:8000`. |
| `IGRIS_COOKIE_SECURE` | Defaults to `1`; set to `0` only for local HTTP development. |
| `IGRIS_N8N_CHAT_URL` | Optional verified n8n chat webhook URL. |
| `IGRIS_N8N_API_KEY` | Optional server-side n8n header credential. Never expose it to clients. |
| `IGRIS_AI_PROVIDER` | Optional `openai` (OpenAI-compatible), `gemini`, or legacy `n8n` provider selection. |
| `IGRIS_AI_API_KEY` | Server-only provider API key. |
| `IGRIS_AI_MODEL` | Optional provider model name. |
| `IGRIS_AI_API_URL` | Optional provider endpoint override; HTTPS is required except loopback development endpoints. |

The platform does not yet send invitation email or verify email ownership, recover passwords, provide MFA, schedule reminders, deliver push notifications, or implement user-facing projects/files/sharing. Invited-user AI remains disabled until the legacy n8n data has verified tenant isolation. The invitation link is returned once to the authenticated owner for secure out-of-band delivery. Speech synthesis can be interrupted with the dedicated Stop Speaking control; browser speech recognition availability and microphone permissions still require manual device checks. Rate limits are process-local and reset when the server restarts; production deployments with multiple app workers need an edge/shared rate limiter. These limitations are intentional and should be closed in later milestones rather than hidden behind nonfunctional controls.
