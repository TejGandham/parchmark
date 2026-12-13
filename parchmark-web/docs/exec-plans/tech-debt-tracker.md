# Tech Debt Tracker

Known shortcuts, deferred improvements, and open questions.

<!-- Items get added as features land. Mark resolved items with [x].
     Review this file during garbage collection sweeps. -->

## Pre-Implementation

<!-- Spec drift, open questions discovered before coding starts -->

### Open Questions

- [ ] **Open product decisions (carried from the retired v2 TODO list).**
      These block further wiring work until product decides:

      - Can users edit profile fields? Account details are display-only
        today; settings already covers password change, notes export, and
        account deletion.
      - Does workspace/preference persistence (theme, default view,
        editor/sort defaults surviving across devices) become product
        scope? No backend preference contract exists yet.
      - Is SSO provider management (connect, disconnect, provider switch,
        IdP links) in scope?
      - Does note deletion need a confirmation step?

      Out of scope unless product scope changes: server-generated
      single-note export, server-side note search/tag query params, and
      bulk tag management (colors, ordering, cross-note admin, saved
      views).

- [ ] **Open product decisions for note attachments.**

      - Do upload resume records stay in the browser after sign-out? They
        hold the file name, size and note id in localStorage, and they
        are what lets an upload continue after the next sign-in. On a
        shared browser the next person can read them.
      - Does the per-note attachment limit count unfinished uploads? It
        does today, for up to 24 hours, and the user cannot see them. The
        UI counts stored files only, so the server can refuse a file the
        UI allowed.

## During Implementation

<!-- Shortcuts taken, unexpected issues discovered during feature work -->

- [x] **Re-audit `auth_service.py` coverage after the auth-service
      extraction.** The extraction (`[karta:item-auth-service-extraction]`,
      merged 2026-07-02) moved `refresh_access_token()`'s error branches
      out of `routers/auth.py` into `services/auth_service.py`. Their
      coverage hasn't been re-checked since — needs Docker, since the
      exercising tests are integration-level.

### Note attachments

- [ ] **Deleting attachment bytes runs inside the request.** Deleting a
      file or a note deletes its chunk rows in the same request: about
      53 seconds for 1 GB, so about a minute for a note at the default
      limits (20 files of 50 MB). A proxy that gives up first shows an
      error while the deletion still completes. Move the deletion to a
      background task on the first report of a delete that shows an
      error, or before the file limit is raised.
- [ ] **No per-account storage cap.** The limits are per file and per
      note. Nothing bounds what one account stores, and the bytes live in
      PostgreSQL. Add a cap before the app has users who are not trusted
      with the database volume.
- [ ] **Expired uploads are first removed 15 minutes after a backend
      start.** `sweep_expired_uploads` sleeps before its first round, so
      a backend that restarts more often than every 15 minutes removes
      nothing. Run a round at startup if expired uploads are seen to
      stay.
- [ ] **A slow client gets a 504 on every upload request behind
      Traefik.** Traefik reads one request for at most 60 seconds, which
      a 16 MiB request from a client slower than about 2.2 Mbit/s
      exceeds. No bytes are lost and the upload continues from the stored
      offset. A smaller `UPLOAD_CHUNK_BYTES` or a longer Traefik
      `readTimeout` avoids the 504; act on the first report of an upload
      that crawls.
- [ ] **Each deploy takes the API away for 15 seconds or more.** The
      backend Deployment is `Recreate` with one replica (out-of-repo
      manifest), so `/api/` answers 5xx from the stop of the old pod
      until the new one is ready: 15 to 18 seconds in four measured
      deploys, 43 in a fifth. An upload in progress waits, shows
      "Upload interrupted. Trying again…" and continues; the retries
      last 119 seconds. A rolling update would close the gap, but the
      migrations would then run while the old code still serves. Act
      when the gap is felt.
- [ ] **The upload failure flows ran in Chromium only.** Network loss,
      reload, note switch, sign-out, token expiry and a backend restart
      during an upload were each run in Chromium. None was run in
      Firefox.
- [ ] **Small defects left open in the attachment code.**

      - 405, 422 and 500 answers on the upload routes carry no
        `Tus-Resumable` header. The client does not check it.
      - A request that declares no length can get a 413 although its
        upload completed. Browsers always declare the length.
      - The UI refuses a file named `.pdf` and a name that ends in a
        space; the server accepts both.
      - The panel shows no "2 of 5" for a batch and does not announce
        completion to a screen reader.
      - A message held for a hidden note is replaced by the list-load
        error when that note's list fails to load on return.
      - A slow first list load can overwrite a newer one, which hides a
        just-stored file until the next reload.
      - `heldMessages` keeps one short message until sign-out for a note
        that is never opened again.
      - A file that cannot be read from disk reports "could not reach the
        server".

### Cross-cutting

- [ ] **CORS `ALLOWED_ORIGINS` sanity check.** Nothing forbids `*`
      wildcards in production. Add a check once we've confirmed the deploy
      pipeline never sets a wildcard.

## Post-MVP

<!-- Improvements to make after core features land -->

- [ ] **Automated doc-drift sweeps.** Doc-drift checks are run manually
      today; schedule periodic sweeps once the repo grows past ~50
      docs or we catch our second stale cross-reference in review.
- [ ] **Alembic reversibility CI check.** Until we actually feel the pain
      of a broken downgrade, don't invest in this — deferred for this
      reason.

- **DECISION (January 2026): the backend stays Python/FastAPI.** The
  migration research that produced `docs/BACKEND_MIGRATION_RESEARCH.md`
  concluded against a rewrite; the doc is deleted. Revisit only under real
  performance or reliability pressure, not speculation.

- [ ] **Endpoint-removal test pattern accumulator.** With the
      `remove-for-you` retirement complete (F12-F22 landed),
      `backend/tests/integration/notes/test_endpoint_removal.py` is an
      accumulator file holding multiple feature class-pairs (HTTP-tier
      + grep-tier + filesystem-tier per removed endpoint). Surfaced by
      landing review during F14. Consider parameterized
      fixtures or a dedicated `removed_endpoints/` subdirectory if the
      pattern recurs in future retirements, or retire the grep-tier and
      filesystem-tier classes entirely across F12–F15 in a single
      follow-up sweep now that the retirement is complete.

- [ ] **Automated browser E2E for the Vue frontend.** The backend
      live-update flow has integration coverage and Forgejo-gated
      cross-user SSE isolation coverage, but nothing exercises the Vue
      frontend in a real browser — not the notes list, not persisted note
      mutations, not the live note-events stream, even though all three
      now flow through the backend notes API. Add Playwright coverage once
      manual browser verification of the live notes flow becomes
      recurring merge-gate work.

- [ ] **No virtualization for the rendered notes list (Vue rewrite).**
      The legacy React `NotesExplorer` used `react-window` to virtualize
      large lists; the v2 Vue shell renders the notes list in
      `SidebarDrawer.vue` (a plain `v-for` over `NoteCard`s) with no
      windowing. Harmless while per-user note counts stay low, but the
      list is now sourced from the backend and this needs revisiting
      before the app carries real note volumes. Threshold to act:
      re-evaluate past ~200 notes per user, or on the first slow-render
      report.

- [ ] **Superseded React frontend tech debt (`remove-for-you` / F16–F17).**
      The earlier `NotesExplorer.tsx` / `CommandPalette` deletion-fence
      items (TD-F17-1/2/3, the `forYou` substring fences, and the
      search-virtualization-at-scale gap) were all tied to the retired
      React app and the `remove-for-you` PRD. None of those files or
      symbols exist in the Vue rewrite (verified: no `forYou`,
      `NotesExplorer`, `CommandPalette`, `react-window`, or `*.test.tsx`
      under `ui/`). Recorded here only so the historical references aren't
      mistaken for live debt — nothing to action against the v2 tree.

- [ ] **Audit future migrations for brownfield-tolerance guards.** F20
      codified the pattern (inspect → `_table_exists` → return early on
      fresh DB) in CLAUDE.md "Migration history conventions". All nine
      migrations in the current chain follow the pattern (`170dd30cebde`
      had its guard added mid-PR, before merge — commit `4979715` fixed a
      CI failure ("relation notes does not exist" on a fresh vanilla
      `postgres:17` testcontainer) on the F20 branch itself, landing on
      `main` already guarded as part of the same merge; `be7aafff4947` was
      written guarded from the start). Going forward: every new migration MUST
      include the `_table_exists` / column / index inspector guards before
      mutating DDL, so the chain remains replayable on a literally-empty DB
      regardless of the `create_all` vs `alembic-first` boot ordering.
