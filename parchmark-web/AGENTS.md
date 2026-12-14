Guidance for Claude Code working with the ParchMark web application. This file is a table of contents — follow links for depth.

> **Where this lives.** This is the web project inside the ParchMark meta repository, so every path and command below is relative to `parchmark-web/`. From the repository root the delegating `Makefile` forwards to it (`make test` there is `make -C parchmark-web test`). The meta-root files — `.forgejo/`, `.claude/`, `.karta/`, the root `README.md` and `AGENTS.md` — sit one level up.

## Project at a Glance

**ParchMark** — full-stack markdown note-taking app.

| Layer | Stack |
|-|-|
| Frontend | Vue 3 (`<script setup>` SFCs), TypeScript, Vite, custom DTCG design-token system, Vue composables (no Pinia, no router) |
| Backend | FastAPI, Python 3.14, SQLAlchemy 2.0 (async), JWT + OIDC auth, PostgreSQL |
| Deploy | Docker, Nginx, k3s, Forgejo CI |

Deeper references:
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — domain / layer maps, dependency rules
- [`docs/design-docs/index.md`](docs/design-docs/index.md) — core beliefs, UI design, code patterns, design context
- [`docs/PRODUCTION_DEPLOYMENT.md`](docs/PRODUCTION_DEPLOYMENT.md) — deployment runbook

Domain invariants live in [`docs/design-docs/core-beliefs.md`](docs/design-docs/core-beliefs.md). Tech debt is tracked in `docs/exec-plans/tech-debt-tracker.md`.

## Feature & Bug Workflow

**Every feature or bug fix MUST use a new branch. No exceptions.**

> **Docs-only exception:** If the change touches **only markdown / documentation files** and no code (`.ts`, `.tsx`, `.js`, `.py`, `.yml`, `.json`, etc.), you still need a branch + PR — the Forgejo pre-receive hook rejects direct pushes to `main`, docs included — but you may self-merge the PR as soon as CI is green, no review needed. The moment any code file is touched, the full branch + PR + CI workflow applies.

### 1. Create a Branch (first step)

```bash
git checkout main
git pull origin main
git checkout -b feat/<short-description>   # or fix/<short-description>
```

- Branch off `main` — never commit directly to `main`
- Worktrees are optional; if you prefer isolation, use `git worktree add .worktrees/<branch> -b <branch>` (`.worktrees/` is gitignored)

The `parchmark-branch-setup` skill automates this.

### 2. Implement & Test

- Run `make test` from `parchmark-web/` on the branch (the same command works from the repository root — the root Makefile delegates)
- Commit to the feature/fix branch

### 3. Open a PR on Forgejo using `tea`

```bash
git push -u origin <branch-name>
tea pr create --title "PR title" --description "## Summary ..." --base main --head <branch-name>
tea pr view <number>           # check CI status
tea pr merge -s merge <number> # merge after CI passes
```

Use `tea` for all Forgejo PR management. Do **not** use `gh` (GitHub only) or raw `curl`.

### 4. Wait for CI

**Work is NOT complete until CI is green on the PR.** If CI fails, fix on the branch, push again, wait for green.

### 5. Clean up

After merge, delete the local branch. If you used a worktree, `git worktree remove .worktrees/<branch>`.

## Commands

All run from `parchmark-web/`, or from the repository root where the delegating Makefile forwards them. `make help` for the full list.

```bash
# Development
make dev              # all: PostgreSQL + Backend + Frontend
make dev-ui           # frontend only (localhost:5173)
make dev-backend      # backend only (localhost:8000)
make docker-dev       # PostgreSQL container only

# Testing
make test             # full CI pipeline (UI + Backend)
make test-ui-all      # UI: lint + tests
make test-backend-all # Backend: lint + format + types + pytest

# User management
make user-create USERNAME=x PASSWORD=y
make user-list
make user-delete USERNAME=x

# Deployment
make deploy-verify    # production health check
make deploy-ssh       # SSH to production
make deploy-logs      # container logs
```

## Directory Structure

```
parchmark-web/
├── ui/                  # Frontend (Vue 3)
│   └── src/
│       ├── main.ts      # createApp(App).mount("#app"); imports tokens.css then base.css
│       ├── App.vue      # top-level auth gate: loading → LoginView → AppShell
│       ├── features/    # auth/, shell/, notes/, settings/, artifacts/ (feature-first; SFCs + .ts)
│       ├── design-system/  # base.css, tokens.css (generated), tokens/ (DTCG JSON + build.mjs), components/ (Ds*.vue), icons/
│       └── services/    # http.ts (ofetch) + auth.ts (incl. API-token calls) + notes.ts + attachments.ts + noteEvents.ts + settings.ts + artifacts.ts
├── backend/             # Backend (FastAPI)
│   └── app/             # auth/, database/, models/, routers/, schemas/, services/, artifact_settings.py
│                        # artifacts: routers/{artifacts,artifact_content}.py, services/{artifact_service,api_token_service}.py
│                        # attachments: routers/{attachments,attachment_uploads}.py, services/{attachment_service,attachment_upload_service}.py
├── makefiles/           # modular make targets
├── deploy/              # production scripts
├── docs/
│   ├── ARCHITECTURE.md  # domain / layer maps, dependency rules
│   ├── PRODUCTION_DEPLOYMENT.md  # deployment runbook
│   ├── AUTHELIA_OIDC.md # OIDC client registration + local testing
│   ├── design-docs/     # core beliefs, UI design, code patterns, design context
│   ├── exec-plans/      # tech-debt-tracker, completed/ handoff landing area
│   └── product-specs/   # feature specs
```

The meta repository root holds what spans projects: the CI workflows (`.forgejo/`), the Karta binder state (`.karta/`), the agent skills (`.claude/`) and the delegating `Makefile`.

## API Surface

The full, current API is discoverable at:
- Dev: <http://localhost:8000/docs>
- Prod: <https://assets-api.engen.tech/docs>

Notable non-obvious endpoints:
- `GET /api/health` (DB + version info).
- `/api/auth/tokens`: create (`POST`, plaintext returned once), list (`GET`), revoke (`DELETE /{token_id}`) personal API tokens.
- `/api/artifacts`: publish (`POST`), new version (`POST /{id}/versions`), list (`GET`), get (`GET /{id}`), visibility (`POST /{id}/visibility`), delete (`DELETE /{id}`), signed view link (`POST /{id}/view-link`), owner-only raw content (`GET /{id}/content`).
- `/api/notes/{note_id}/attachments`: list (`GET`), download (`GET /{attachment_id}`, always as an attachment), delete (`DELETE /{attachment_id}`). Upload is resumable (tus 1.0) under `/uploads`: `POST` creates the upload (`Upload-Length`, `Upload-Metadata: filename <base64>`; allowlisted extensions, size and per-note count from the settings below), `PATCH /{upload_id}` appends bytes at `Upload-Offset`, `HEAD /{upload_id}` reports the offset, `DELETE /{upload_id}` cancels. `GET /api/attachments/limits` returns the limits in force.
- `GET /a/{slug}`: public, outside `/api`, served on the content origin (`ARTIFACT_CONTENT_ORIGIN`); unlisted artifacts only unless the request carries a signed view link.

## Environment Variables

### Frontend (`ui/.env`)
```bash
VITE_API_URL=/api
```

### Backend (`backend/.env`)
```bash
DATABASE_URL=postgresql://parchmark_user:parchmark_password@localhost:5432/parchmark_db
SECRET_KEY=your-secret-key
ALGORITHM=HS256
ACCESS_TOKEN_EXPIRE_MINUTES=30
REFRESH_TOKEN_EXPIRE_DAYS=7
ALLOWED_ORIGINS=http://localhost:5173,http://localhost:8080
ARTIFACT_CONTENT_ORIGIN=http://localhost:8000   # required: scheme + host serving /a/<slug> share links
ARTIFACT_SIGNING_KEY=dev-artifact-signing-key-change-in-production   # required: >= 32 chars, never SECRET_KEY; signs view links
OIDC_ISSUER_URL=https://auth.engen.tech
OIDC_AUDIENCE=parchmark
OIDC_OPAQUE_TOKEN_PREFIX=           # optional: restrict opaque token format (e.g. "authelia_at_")
OIDC_DISCOVERY_URL=                 # optional: separate URL for discovery (e.g. internal cluster DNS)
OIDC_USERNAME_CLAIM=preferred_username
ATTACHMENT_MAX_FILE_MB=50           # optional: largest note attachment in MB (default 50, at most 1024)
ATTACHMENT_MAX_FILES_PER_NOTE=20    # optional: most attachments on one note (default 20)
```

### Build-time (Docker)
```bash
GIT_SHA=                            # set at docker build for version info
BUILD_DATE=                         # set at docker build for version info
```

## Testing

| Side | Tooling | Notes |
|-|-|-|
| Frontend | Vitest + `@vue/test-utils` | `mount()`/`shallowMount` Vue SFCs (NOT React Testing Library); `environment: "jsdom"`; tests under `src/` (mixed: beside source and in `__tests__/`), matched by `src/**/*.test.ts` |
| Backend | Pytest + pytest-xdist | Each worker gets its own PostgreSQL (testcontainers); fixtures: `client`, `sample_user`, `auth_headers` |

Coverage floor: **90% frontend, 90% backend** (enforced by config).

Some unit tests (e.g. `TestGetCurrentUser`, `TestDependencyIntegration`) depend on conftest fixtures that need Docker and error locally without it, but pass in CI. Run focused tests without Docker: `cd backend && uv run pytest tests/unit/auth/test_oidc_validator.py -v`.

For code patterns, conventions, and style, see [`docs/design-docs/code-patterns.md`](docs/design-docs/code-patterns.md).

## Gotchas

### Docker Compose files
- `docker-compose.dev.yml` — PostgreSQL only (local dev)
- `docker-compose.yml` — full stack (container testing)
- `docker-compose.prod.yml` — production (GHCR images)
- `docker-compose.oidc-test.yml` — PostgreSQL + Authelia (OIDC integration testing)

### Design system (frontend)
- **DTCG token JSON → CSS pipeline.** Sources in `ui/src/design-system/tokens/`: `primitives.json`, `semantic.json` (light "Parchment"), `semantic.dark.json` (dark "Desk lamp"). W3C DTCG format (`$type`/`$value`), with a custom `$extensions["com.parchmark.cssName"]` to emit short var names (`--accent`, `--surface`, …)
- Built by `npm run build:tokens` (`node src/design-system/tokens/build.mjs`, via **style-dictionary**): light → `:root`, dark → `[data-theme="dark"]`, concatenated into the **generated** `design-system/tokens.css` (do not edit by hand)
- Reusable SFCs in `design-system/components/`: `DsMenu.vue`, `DsSegment.vue`, `DsToolButton.vue`. Icons are a hand-authored SVG factory in `design-system/icons/index.ts` (`createIcon(...)` → 19 components like `PlusIcon`, `SearchIcon`, `LockIcon`) — **no icon library dependency**

### Markdown
- Frontend rendering lives in `ui/src/features/notes/markdownRender.ts`: `marked` (GFM) → rewrite `language-mermaid` fences into `<div class="mermaid">` → sanitize with `dompurify` (allows GFM task-list `input`s). `stripTitle()` (in `noteMockHelpers.ts`) drops the leading H1 before rendering a note (`renderMarkdownBody`; artifacts use `renderMarkdown` and keep it); `MarkdownProse.vue` emits via `v-html`
- `useMermaidDiagrams.ts` draws each `.mermaid` block in the read view as an SVG. Mermaid is a dynamic import (`mermaidLoader.ts`), fetched the first time a page shows a diagram. `mermaidTheme.ts` holds its settings: `securityLevel: "strict"` (diagram text gets no more trust than the Markdown around it), the `dagre` layout and colours read from the design tokens, so a theme switch redraws. A diagram's own directives cannot change the security level, CSS, fonts or the layout, so no page fetches the ELK chunk. A block that cannot be drawn keeps its source with Mermaid's error line under it
- At `strict` Mermaid sanitizes its own SVG with DOMPurify. The app adds no second pass: the Markdown sanitizer would remove a diagram's HTML labels. A diagram can still hold a link or a form at `strict`, so `linksInNewTab` treats them as it treats the Markdown's own: `target`/`rel` on links, image-map areas and forms, and no link on a MathML element (Firefox follows one, and it cannot take a `target`)
- Backend (`backend/app/utils/markdown.py`) extracts the H1 title for note records; FE and BE title/H1 handling must stay in sync — use the `parchmark-markdown-sync` skill after editing either

### Auth (frontend)
- Access tokens 30 min; refresh tokens 7 days (backend defaults)
- Frontend auth is a **composable singleton**, `features/auth/useAuth.ts` — module-level refs shared across every `useAuth()` call; **no Pinia/Vuex**. Session persisted via `@vueuse/core` `useStorage` under key `pm_auth` as `{ accessToken, refreshToken, user }`
- The single refresh-and-retry policy lives in `services/http.ts` (an `ofetch` instance, `retry: false`): on a `401` for any non-`/auth/refresh` call it calls the refresh hook **once** and retries once. Auth hooks are injected via `setAuthHooks()` so `http.ts` never imports the store (avoids a cycle). The same refresh-and-retry also backs the native-fetch helpers `requestRaw` (ZIP export) and `requestStream` (the note-events SSE stream)
- Route "protection" is the **auth gate in `App.vue`** — a `ready` ref gates first paint, then `v-if !ready` → `v-else-if !isAuthenticated` `<LoginView/>` → `v-else` `<AppShell/>`. There is **no router and no `requireAuth()` loader** in this worktree
- `App.vue` calls `restoreSession()` on mount (validates the stored token via `GET /auth/me`, clears on any error) before revealing `LoginView` vs `AppShell`
- Login (`POST /auth/login`) returns tokens only; `useAuth.login()` then fetches `/auth/me` for the user. Logout (`POST /auth/logout`) is best-effort

### Auth (backend)
- Hybrid auth: local JWT (HS256) + OIDC via Authelia (opaque or JWT access tokens). OIDC JWT path is **RS256** (JWKS); Authelia issues opaque tokens (`authelia_at_...`) by default — validated via userinfo endpoint, not JWT decode
- Logout is **stateless** — no server-side invalidation/blacklist
- Personal API tokens: a Bearer token with the `pmat_` prefix is resolved by its SHA-256 digest in `get_current_user` (`app/services/api_token_service.py`) and never falls through to JWT/OIDC. Created in Settings, used by the MCP server as `PARCHMARK_TOKEN`; revoking one stops it at once
- OIDC validator (`app/auth/oidc_validator.py`) uses a shared httpx client with discovery/JWKS caching (double-checked locking)

### Migrations
- Run automatically on container startup (`APPLY_MIGRATIONS=true`)
- Test locally before deploying: `cd backend && uv run alembic upgrade head`
- Downgrade may fail if data constraints are violated

### Git Remotes
- `origin` = Forgejo on brahma (`brahma.myth-gecko.ts.net:3000`) — the only remote developers push to; hosts CI and deploy
- GitHub (`github.com/TejGandham/parchmark`) is a read-only offsite backup mirror, populated by automated sync — no local remote is configured and developers never push to it manually
- Use `tea` for all Forgejo PR management

### Navigation & view switching
- **No router.** Inside the app, "navigation" is ref toggles in `features/shell/AppShell.vue`: `mode` (`"read"|"edit"`), `activeId` (selected note), `settingsActive`, `navOpen` (mobile drawer). Views are `v-if`/`v-else-if` `<section>`s (`SettingsView` vs read pane vs empty state)
- Shell pieces live in `features/shell/`: `AppTopbar`, `SidebarDrawer`, `UserFooter`, `BreadcrumbTrail`, `SearchBox`, `TagFilter`, `ReadEditSegment`, `ThemeToggleButton`, `OverflowNoteMenu`
- The notes list and persisted note mutations use the backend notes API through the `useNotes` composable (`features/notes/useNotes.ts`, a module-singleton mirroring `useAuth`); `AppShell.vue` calls `useNotes()` and `fetchNotes()` on mount. `services/notes.ts` (`listNotes()`, `createNote()`, `updateNote()`, `deleteNote()`, `NoteDTO`) is the notes API client. `NoteDTO.tags` comes from the backend `NoteResponse` contract and is copied into `NoteMock` for `TagFilter`/`NoteCard`. `AppShell.vue` persists new notes, draft saves, deletes, and tag add/remove through `useNotes`; tag edits use `PUT /notes/{note_id}` with the full replacement tag set. While authenticated, `AppShell.vue` also opens the note-events SSE stream through `useNoteEvents` (`features/notes/useNoteEvents.ts`, over `services/noteEvents.ts`) once the initial list loads; each created/updated/deleted event schedules one debounced `fetchNotes` via `useNotes().scheduleRefetch`, and when the refreshed list no longer holds the active note the shell reselects the newest remaining note. The stream is torn down on unmount and on sign-out (`cancelScheduledRefetch` drops any pending refetch) and reopened on re-authentication. Selection, search/tag filtering, copy, and single-note export remain local browser state/actions. Full-notes export runs from `SettingsView` through `useSettings()` and `GET /settings/export-notes`. Local-account password change also lives in `SettingsView`: `useSettings().changePassword` -> `services/settings.ts` `changePassword()` -> `POST /settings/change-password` (accounts without a local password hash — OIDC sign-ins — get a 400 pointing the user at their identity provider). The `SettingsView` danger zone deletes the account through `useSettings().deleteAccount(password)` -> `DELETE /settings/delete-account` (local users send their current password; OIDC/no-local-password accounts send the typed "DELETE" confirmation as the password), then calls `useAuth().logout()` so `App.vue` falls back to the login gate; API errors render inline and keep the session. `SidebarDrawer.vue` accepts `loading`/`error` props and emits a `retry` event to refetch.
- **API tokens flow.** `SettingsView` -> `useSettings()` (`fetchApiTokens`, `createApiToken`, `revokeApiToken`) -> `services/auth.ts` -> `/api/auth/tokens`. The plaintext of a new token is shown once in the view. The MCP server reads the token from `PARCHMARK_TOKEN`.
- **Artifacts flow.** The sidebar `Artifacts` button sets `artifactsActive` in `AppShell.vue` and shows `features/artifacts/ArtifactsView.vue` (list, visibility, delete via `services/artifacts.ts` -> `/api/artifacts`). `ArtifactViewer.vue` mints a view link (`POST /api/artifacts/{id}/view-link`) and frames HTML/SVG in a sandboxed iframe on the content origin; Markdown is fetched through `GET /api/artifacts/{id}/content` and rendered locally.

### Deployment
- Tests must pass before images build (CI gate)
- Deploy via k3s `kubectl rollout restart` (automated by Forgejo CI)
- SHA-tagged images enable rollback

## CI/CD (Forgejo)

| Workflow | Trigger | Purpose |
|-|-|-|
| `test.yml` | Push/PR to `main` or `develop` | UI lint+test, backend lint+format+types+pytest |
| `deploy.yml` | Push to main, unless only Markdown files changed | Build images → push to Forgejo registry → deploy to k3s |

Both files live at the meta repository root (`.forgejo/workflows/`) and invoke the web project's make targets with `make -C parchmark-web …`. GitHub mirror workflows are inactive.

## Visual QA

Before committing UI changes, use Chrome DevTools MCP:

1. `mcp__chrome-devtools__navigate_page` → `localhost:5173`
2. `mcp__chrome-devtools__take_snapshot` → element UIDs
3. `mcp__chrome-devtools__fill` → log in as `qauser` / `QaPass123!`
4. `mcp__chrome-devtools__list_console_messages` → verify no errors

## URLs

| Env | Frontend | Backend |
|-|-|-|
| Dev | localhost:5173 | localhost:8000/docs |
| Production | notes.engen.tech | assets-api.engen.tech/docs |

## Skills

### Project-specific (`.claude/skills/`, at the repository root)
- **`parchmark-branch-setup`** — fresh branch (or optional worktree) before any code change
- **`parchmark-land`** — session-end: commit, push, verify
- **`parchmark-markdown-sync`** — run after editing markdown utils to verify FE/BE parity
- **`migration-check`** — validate Alembic migrations before deploying

## Landing a PR (Session Completion)

**Work is NOT complete until `git push` succeeds AND CI is green.**

```bash
# 1. Run quality gates (if code changed)
make test

# 2. Commit + push on the feature/fix branch
git add <files>
git commit -m "..."
git pull --rebase origin main
git push -u origin <branch>

# 3. Open PR via tea (see Feature & Bug Workflow above)

# 4. Wait for CI — fix + push until green

# 5. After merge, delete the local branch
```

**Critical:**
- NEVER stop before pushing — that leaves work stranded
- NEVER say "ready to push when you are" — YOU push
- If push fails, resolve and retry until it succeeds

The `parchmark-land` skill automates steps 1–5.
