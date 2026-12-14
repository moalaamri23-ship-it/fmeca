# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **IMPORTANT:** Before implementing any feature or modification — no matter how small — you MUST invoke both skills:
> - `/reliability_app_Create` — for reliability engineering logic, feature design, and domain behavior
> - `/reliability-app-ui` — for all UI, styling, and layout decisions
>
> Do not write or modify any code without consulting these skills first.
>
> The canonical skill files are **global** (accessible across all projects), located at:
> `~/.claude/plugins/cache/local/reliability-tools/unknown/skills/`

## Changing the JA1011 derivation prompts

`FUNCTION_BREAKDOWN_TECHNICAL_RULES` and `JA1011_FAILED_STATE_RULES` in
`services/AIService.ts` are general rules applied to every subsystem. Two rules for
changing them:

1. **No equipment literals.** A specific tag value, substance, or rating in a general
   prompt is overfitting. Express it as a class ("each substance the subsystem holds
   in") rather than an instance ("compressed air and lubricating oil").
2. **Never validate on one subsystem.** These prompts were once tuned against a single
   live run of one screw compressor, which inflated every other subsystem's output.
   Before shipping a change, run it on a non-rotating, non-air subsystem — a control
   panel, a switchboard, a heat exchanger — and check the function count stays sane.

`npm run test` covers the deterministic half (cleaners, bucketing, coverage checks).
It cannot catch a prompt regression; only the live run can.

## Commands

```bash
npm install        # Install dependencies
npm run dev        # Dev server on http://localhost:3000
npm run build      # Production build
npm run preview    # Preview production build
```

No test runner is configured. Set `GEMINI_API_KEY` in `.env.local` before running.

## Architecture

This is a fully client-side SPA — no backend. AI calls go directly from the browser to provider APIs.

### Key files

- **`App.tsx`** — monolithic main component (~960 lines). Owns all state (30+ `useState` hooks) and business logic. All CRUD, export/import, and AI orchestration lives here.
- **`types.ts`** — domain model (Project → Subsystems → Failures → Modes with RPN scores)
- **`constants.ts`** — pre-loaded failure library (JSON)
- **`components/`** — stateless-ish children that receive props from App:
  - `Icon.tsx` — inline SVG icon system
  - `SmartInput.tsx` — AI-augmented input field with hover wand
  - `ModelSelector.tsx` — live model picker with search, tier groups, and favorites
  - `Chatbot.tsx` — floating RCM Consultant panel. RAG ON: calls `chatWithTools()` to select tools, `executeToolCall()` to fetch exact data, then `chat()` for the final answer. Falls back to JSON planner then keyword retrieval. RAG OFF: direct general-knowledge chat.
  - `SystemModesModal.tsx` — System Modes feature: import Component + Failure Mode + Occurrences by heading and preview component-grouped operational history
  - `OperatingContextModal.tsx` — SAE JA1011 Q1 operating context (summary, redundancy, duty cycle, environment, production-impact rule, safety/environmental regime). Stored on `Project.operatingContext` and exported with the project JSON; RCM Studio classifies failure consequences in this context instead of inferring one, so leaving it blank costs the downstream study a Minor gap.
  - `TreeNode.tsx` — tree visualization node
  - `AttachmentModal.tsx`, `SystemModesModal.tsx`, `MitigationBuilder.tsx`
- **`services/AIService.ts`** — all AI calls (~820 lines); supports Gemini, OpenAI, Anthropic, Azure, OpenRouter. Key additions:
  - `chatWithTools(req, tools)` — sends tool definitions to OpenAI (`tools` param + `tool_calls` parsing) and Gemini (`function_declarations` + `functionCall` parsing); falls back to `chat()` for Anthropic/errors. Returns `ToolChatResult` (`type: 'text' | 'tool_calls'`).
  - Exported interfaces: `ToolDefinition`, `ToolCall`, `ToolChatResult`
  - `fetchModels(provider, apiKey)` — live model list fetching with `TieredModels` classification (Pro / Balanced / Efficient), cached 24h.
- **`services/KnowledgeCards.ts`** — reads a knowledge file written in subsystem-card layout (`SECTION 3/<n> - SUBSYSTEM:` blocks, produced by the Copilot extraction skill in `docs/knowledge-extraction-skill/`). In file or hybrid mode MasterGen takes subsystem names, specs (Specifications plus stated limit values) and function descriptions from the cards instead of generating them, and each kept function line becomes one breakdown row (no `decomposeFunction` call), so duties stated in the operating context (standby, trips, cycling) are not re-added to subsystems that do not own them. Card rows carry a failure shape (`services/FailureShape.ts`): containment and protection from their class, value duties from one `AIService.classifyFailureShapes` call per subsystem, one shape per independent requirement (`failureShapes`, unioned by `allowedStatesForRow`); `generateFFsForBreakdownRows` drops failed states outside the shape. A primary row's standard is the card's own Delivers line; a pass-through subsystem (every Delivers value also on the Delivers line of the subsystem it receives from) gets standard `required`, and an unquantified primary row is `binary`. A `Limits` row goes into the specs of the subsystem named in its "executed by" column. Files without that layout fall back to `generateMasterStructure`. `cleanCards` removes the extraction agent's repeat errors in code: structure/skid subsystems, `NOT STATED` function lines, protection lines that only measure, and heat or air duties filed as support. Live check for one subsystem: `KNOWLEDGE_FILE=<path> SUBSYSTEM=<regex> OUT_DIR=<dir> npm run test:live -- live-cards`.
- **`services/CardReview.ts`** + **`components/CardReviewModal.tsx`** — the engineer's review between the extraction agent's cards and MasterGen. `reviewKnowledge` flags component duties (from `Items:` lines) no function covers, and protection lines that name another subsystem as the one acting; `AIService.selectMissingDuties` (one call) suggests which uncovered duties are functions in their own right, the rest default to "part of an existing function". Decisions are stored on `Project.cardReview` and applied to the knowledge text by `applyReview` (also the "Download corrected file" output), so MasterGen reads the corrected text. Nothing is added or moved without the engineer's choice. The same reviewed text (`knowledgeForAI` in App) feeds every other AI step: a blank Function or Specs wand fills from the matching card without a model call (`findCardSubsystem`), Auto-Fill and Redecompose use the card's rows while the function still reads as the card wrote it (`cardRowsFor`), and the field wands and failure-mode generation carry the card's boundary block (`boundaryBlock`: Receives, Delivers, Excludes). Live A/B for modes: `npm run test:live -- live-modes`. Live check: `KNOWLEDGE_FILE=<path> OUT_DIR=<dir> npm run test:live -- live-review`.
- **`services/TeamOwners.ts`** — the plant's maintenance teams as the engineer defined them: Mechanical, Electrical, Instrument, Automation, PRV, MI (material integrity), Operations. `TEAM_OWNER_RULES` is the one owner block every controls/mitigation prompt uses. A PM checklist's section headings only hint the owner; they are never written as team names. Current controls carry no owner (`stripControlOwners`): a control states a barrier exists, it is not a task. `normalizeMitigationOwners` rewrites every mitigation owner to the team list and applies the stated exceptions in code: motor bearing greasing → Mechanical, a motor's electrical work → Electrical, relief-valve testing → PRV, static-equipment inspection for corrosion, cracks or wall thinning → MI (a rotating part's crack stays with its owner; repairs stay Mechanical), watching or logging a reading → Operations.
- **`services/SystemModesService.ts`** — sanitizes and aggregates uploaded operational history, matches component groups to subsystem context, and builds catalog/scoped/chatbot prompt blocks
- **`services/RAGService.ts`** — client-side RAG + tool execution engine for the chatbot. Key methods:
  - `buildRichIndex(project)` — two-level orientation index (subsystems + all FF descriptions)
  - `resolveSubsystem(name, project)` — fuzzy name matching (exact → contains → word-overlap)
  - `executeToolCall(name, args, project)` — executes one of 5 named tools against real project data: `list_subsystems`, `get_subsystem_detail`, `get_failure_modes`, `search_project`, `get_rpn_summary`
  - `buildContextByPlan(plan, query, project)` — JSON-planner-driven retrieval (fallback path)
  - `retrieveContext(query, project, limit)` — keyword scoring fallback (last resort)
- **`services/RcmFeedbackService.ts`** — the return leg of the RCM round trip. RCM Studio exports `RCM_Feedback_*.json` (`kind: 'rcm-feedback'`) carrying the approved JA1011 controls, mitigations, policies and task intervals per failure mode plus the gaps it found in the FMECA itself (unlisted protective functions, occurrence ratings contradicted by CM history, missing fields). `importJSON` detects that shape **before** the `isFmecaProject` guard and calls `applyRcmFeedback`, which matches on subsystem/mode ids (project ids are regenerated on import, so they never match), writes the approved text either replacing or appending to the FMECA lines at the user's choice, tags touched modes `RCM`, adopts the operating context when the FMECA has none, and stores the gaps on `Project.rcmFeedback` for the banner above the project header.
- **`services/SharePointFiles.ts`** + **`components/SharePointPicker.tsx`** — SharePoint folders and files through the OXY Connection Flow (router task `sp_files`, contract in `ai-router/docs/sp_files.md`). Replaces the local-folder helper popups, which Teams' iframe blocks. The client avoids calls whose answer it already has: listings cached a minute and stored in IndexedDB (`services/SharePointCache.ts`, `FmecaPro_SP`) so the Attachments panel shows the last listing at once while it refreshes; writes and deletes patch the cached listing instead of listing again; a folder seen to exist skips `mkdir`; uploaded and opened files are kept by etag (`readBlob`, 1 GB cap, least recently used out); uploads run 3 at a time; opening a project lists all its References folders in one call (`warm`, the flow's `tree` op, router v1.4; on an older flow selecting a subsystem prefetches that one folder instead); a listed folder's few small files are fetched behind the panel; `sites` is kept a day; slow small reads are asked a second time after 8 s (`hedgeMs`). Router v1.4 runs sp_files inside the router; when that route fails the client asks the child flow (`sp_files_child`) and stays on it for the session, and a failed plain overwrite is sent again that way. A call is given up after 150 s (`SP_CALL_TIMEOUT_MS`); a folder `mkdir` just created is cached as empty and added to its parent's cached listing. It retries reads, and plain overwrites, once after a failure or timeout, and renames `%` in file names to `pct` (the flow refuses `%`). The picker browses the flow's allowlisted sites in folder or files mode, with New folder. Calls take 3–20 s. Unit tests use a scripted transport; live check: `COPILOT_URL=<flow URL> npm run test:live -- live-sp-files` (writes only in a scratch folder it recycles).
- **`services/SharePointStorage.ts`** — Attachments in SharePoint behind `AttachmentProvider` (the interface in `FileSystem.ts` that the Attachments panel, viewer and citations use). The project's folder is `Project.spAttachmentRoot` (exported with the project JSON); entity folders under it are named as locally (`Subsystems/<sub>/Failures/<failure>`, `sanitizeName`). It reports `embedded: false`, so the panel takes its plain path; picking the root opens `SharePointPicker` through App's `pickFolder`. Which provider App uses: inside Teams always SharePoint (popups and local folders are blocked there; local links are ignored); everywhere else, Reliability Shell in a browser included, Settings → Attachments storage (`fmeca_attachment_storage`, default `sharepoint`; `local` keeps the old folder behaviour, through the popup helper inside the shell). Teams is `IN_TEAMS` in `FsBridge.ts`: a Microsoft 365 origin in `location.ancestorOrigins`, or a frame two or more levels deep (Teams → shell → app).
- **`services/ShellSettings.ts`** — inside Reliability Shell, asks the shell for the shared flow URL and engineer email (`{ cfg: 'request' }`) and lets filled values replace `aiRouterUrl` / `engineerEmail`. Replies are honoured only from the shell's origin (or localhost). Protocol in the shell's CLAUDE.md.
- **`services/FileSystem.ts`** — wraps the File System Access API; persists folder handles in IndexedDB (`FmecaPro_FS`)

### Data model hierarchy

```
Project
  └── Subsystems[]
      └── Failures[] (Functional Failures)
          └── Modes[] (Failure Modes)
              ├── RPN { s, o, d }  // Severity, Occurrence, Detection
              └── mode, effect, cause, mitigation
```

### Persistence

Everything the app saves is in IndexedDB `FmecaPro_Data` (`services/LocalStore.ts`, the `appStore`
singleton). Nothing is in localStorage any more. `index.tsx` awaits `appStore.init()` before the first
render (a "Loading…" screen meanwhile), so every read stays synchronous from memory; writes go to
IndexedDB behind. Every access is wrapped: if IndexedDB fails (third-party frame in Teams, quota) the app
runs on the old localStorage keys exactly as before and logs it.

- **`records` store** — journal records, backed up through Reliability Shell. One record per object,
  keyed `[store, recordId]`, envelope `{store, recordId, updatedAt, deviceId, deleted, schema, data}` plus
  local `pending` / `hash`. Schemas all 1 (`BACKUP_SCHEMAS`).
  - `projects` — one per project (recordId = project id); list order kept locally
  - `settings` — `model-name`, `ai-source-mode`, `ai-provider`, `send-files-mode`, `chatbot-enabled`,
    `chatbot-style`, `hybrid-source-labels`, `system-type`, `system-context-enabled`,
    `attachment-storage`, `ai-mode`, `model-favorites.<provider>`
  - `knowledge` — `reference` (knowledge file) and `checklist` (PM checklist), `{name, text}`
  - `system-modes` — one per System Modes row (id from component + mode)
  - `chats` — RCM Consultant history per project (`no-project` without one); the greeting alone is not saved
- **`local` store** — key → string, never backed up, same key names as the old localStorage keys:
  `rcm_api_key_v44`, `fmeca_ai_router_url`, `rcm_azure_endpoint`, `rcm_engineer_email`,
  `fmeca_models_cache`, `rcm_chatbot_y`, `sp_picker_last_location`, `fmeca_copilot_session_v1`,
  `fmeca_copilot_ledger_v1`, `fmeca_fs_linked_<projectId>`; plus `__device_id`, `__migrated_v1`, `order:<store>`.
- **Rules** — `put` / `syncList` mark a record only when its stable-JSON hash changes (opening or
  re-rendering never does); a delete is a tombstone (`deleted: true`, `data: null`), kept. App's save
  effect waits for `booted` so the defaults are never written over stored values.
- **Migration** — first load reads the old keys (`readLegacy`), writes them, reads back and compares, sets
  `__migrated_v1`, then removes the keys. A failure keeps the keys. Keys written while running on the
  fallback set `fmeca_idb_fallback_dirty`, and the next good load imports them as changes.
- **Backup** — `services/ShellBackup.ts`, the app side of Reliability Shell's
  `docs/backup-protocol.md` (v1): `backupHello` on load when framed, `backupPut` of pending records when
  Shell's state is `ok` or `locked` (right after a real change, ≤ 200 records / 20 MB per message), clears
  `pending` on `backupAck stored`, merges `backupRestore` (never over a newer local record) and answers
  `backupRestoreAck`; App reloads its state on restore (`appStore.onRestore`). Shell origin checked; nothing
  sent standalone; no timers. Tests: `services/__tests__/LocalStore.test.ts` (fake-indexeddb).
- **Not in appStore** — folder handles in IndexedDB `FmecaPro_FS`, SharePoint listing/file cache in
  `FmecaPro_SP` (both device-only, not backed up). The exported interactive map keeps review notes in the
  viewer's own localStorage (`services/InteractiveMapReview.ts`): that is the exported file's page, not the app.

### AI integration

Multi-provider: Gemini, OpenAI, Anthropic, Azure OpenAI, OpenRouter. Provider is selected via tabs in the settings panel. Switching provider resets model to that provider's default.

`AIService` has two operation modes controlled by `AI_CONFIG.baseUrl`:
- **Direct (default)** — browser calls provider APIs directly
- **Remote** — proxies through a backend URL

**Live model fetching:** `AIService.fetchModels(provider, apiKey)` calls the provider's model list API, filters to chat-capable models only (allowlist per provider), and classifies into Pro / Balanced / Efficient tiers. Results cached 24h in `fmeca_models_cache`. Gemini, OpenAI, Anthropic support live fetch; Azure and OpenRouter do not.

The `aiSourceMode` state in App controls context injection:
- `ai` — general knowledge only
- `file` — reference file as context
- `hybrid` — combines RAG project context + reference file

### Views

| Tab | Description |
|-----|-------------|
| Dashboard | Project list and settings |
| Build | Tree editor (hierarchical) |
| ViewTable | Spreadsheet-style structured view |
| Map | Tree diagram visualization with PNG export |

### Chatbot RAG architecture

The chatbot uses a three-step pipeline when RAG is ON:

1. **Tool selection** — `AIService.chatWithTools()` sends the user query + a rich project index (subsystems + all FF descriptions) to the AI with 5 tool definitions. The AI calls the right tool(s) without answering yet.
2. **Tool execution** — `RAGService.executeToolCall()` runs the requested tool against real project data and returns exact structured text.
3. **Answer generation** — `AIService.chat()` receives the tool results as `RETRIEVED DATA` in the system prompt and generates the final answer.

Fallback chain if tool calling fails or provider doesn't support it:
- Step 1b: JSON planner (`SYSTEM_RETRIEVAL_PLANNER` prompt → `buildContextByPlan()`)
- Step 1c: Keyword retrieval (`retrieveContext()`)

RAG OFF bypasses all retrieval; the AI answers from general knowledge only.

### AI writing assistant (magic wand)

`AIService.generate(fieldLabel, currentText, ...)` dispatches by word count:
- **0 words** — from-scratch generation with field-specific structured prompts (Function, Spec, Subsystem, other)
- **1–5 words** — grammar/spelling fix only
- **6+ words** — field-specific enhancement: same output rules as from-scratch but incorporates the user's existing text

### Export formats

JSON (full project), Excel (merged cells via `xlsx-js-style`), PNG (tree via `html2canvas`)

### Styling

Tailwind CSS loaded via CDN at runtime (not PostCSS). The vite config injects `VITE_GEMINI_API_KEY` from `.env.local`. Custom Tailwind theme extends with `brand-500/600/700` and `slate-850/900` colors; fonts are Inter and JetBrains Mono.
