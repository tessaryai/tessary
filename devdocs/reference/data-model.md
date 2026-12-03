# Data model

A UML/ER overview of **the platform's core schema** — the net Postgres schema
after the open Liquibase master under
`backend/core/src/main/resources/db/changelog/changes/` is applied, plus, where a private
paid overlay is present, its own changelog. Not exhaustive — see the
SQL baseline for the full table list.

> **Keep this in sync.** Whenever you add, drop, or meaningfully alter a table or
> relationship in a migration, update the diagram and the inventory below **in the same
> change** (see [`../guides/common-tasks.md`](../guides/common-tasks.md) → "Schema change").

> **Migration numbers below `0000-baseline`** (e.g. `0085`, `0089`, `0092`–`0095`) are
> historical citations from before the 2026-08-15 baseline squash (commit `f858d66a`), not
> live files. A second squash (2026-09) folded that baseline's own `0001`–`0016`
> follow-on chain back in (`0016` is the removal that dropped the eval/grading tables, which
> landed BEFORE the partition, so the fold absorbed it too) and,
> in the same commit, partitioned the schema: 15 paid-owned tables moved out to the paid
> overlay's own `P0000-paid-baseline.sql`,
> applied by a second Liquibase bean strictly after the open one, and two dead tables plus the
> (already-unread) `classifier_detection_v` view were dropped outright. The net schema this
> page describes is the open master (`0000-baseline.sql`) plus that overlay; rows marked
> **Paid.** live in the overlay. The `0017`–`0023` chain was folded into `0000-baseline.sql` for
> the public cutover. New open migrations number from `0001`, not from the next number after the
> fold: the fold carried no history forward, so the open repo starts its own chain rather than
> continuing a private one. New paid ones number from `P0001` in the paid overlay's own changelog.
> Every migration number in the rationale prose below — the pre-2026-08 ones, `0001`–`0016` and
> `0017`–`0023` alike — names a changeset that is inside a baseline and not a file, so where the
> open chain has since reused a number, the file on disk is a *different* migration than the prose
> means; kept because it explains *why* a column or table looks the way it does.

**Skim:** [How to read](#how-to-read-it) · [Diagram](#diagram) · [Inventory](#table-inventory-by-domain) · [Notes](#notes--gotchas)

## How to read it

- **Project-scoped by default.** Almost every business table has `project_id` → `project` → `organization`. Tenancy/auth is the exception.
- **Slug-id pipeline tables use composite `(project_id, id)` PKs** (`call_site`, `chain`, `grader_failure_mode`) — producer-chosen slugs recur across projects. Soft (dotted) edges = app-enforced TEXT refs, not DB FKs. Details in [Notes](#notes--gotchas).
- **Substrate identity is the producer's, scoped by project.** `session`, `trace` and `span` are keyed on `(project_id, <the id the producer sent>)` — the OTel trace id, the OTel span id, the session string — with no platform-minted surrogate anywhere in the substrate. A span's full key is `(project_id, trace_id, id)`: a span id alone is half a key.
- **There is no environment scope.** A project is the only scope below an org: `0016` dropped the `environment` table plus the `environment_id` column from `session`, `trace`, `span`, the (since-removed, `0017`) `embedding`, `api_key` and `metric_rollup`.
- **Typed subject grains** on subject-bearing tables: `session_id` (the session, or the trace when the producer sent no session) + optional `trace_id`/`span_id` + CHECK, with a `subject_kind` of `session`/`trace`/`span`. `0094` renamed the columns off v1's `context_id`/`observation_id` and migrated the discriminator to match — the all-databases reset is the sanctioned exception to the never-rename-a-persisted-string rule. Governance rows may still use `(subject_kind, subject_id)`.
- **Storage shapes.** ids are TEXT (ULIDs). Substrate + judgment core: `TIMESTAMPTZ` + `JSONB`. Ops/governance/alert/job: TEXT ISO-8601 timestamps.

## Diagram

```mermaid
erDiagram
    %% ===== Tenancy / Auth =====
    principal {
        TEXT id PK
        TEXT workos_user_id
        TEXT email
        TEXT kind
        TEXT parent_principal_id FK
    }
    organization {
        TEXT id PK
        TEXT slug
        TEXT archived_at
    }
    org_membership {
        TEXT org_id PK,FK
        TEXT principal_id PK,FK
        TEXT role
        JSONB scopes
    }
    org_invitation {
        TEXT id PK
        TEXT org_id FK
        TEXT invited_by FK
        TEXT email
    }
    project {
        TEXT id PK
        TEXT org_id FK
        TEXT slug
        BOOLEAN is_default
    }
    api_key {
        TEXT id PK
        TEXT project_id FK
        TEXT principal_id FK
        TEXT token_prefix
        TEXT scope
        TEXT expires_at
    }
    provider_credential {
        TEXT id PK
        TEXT org_id FK
        TEXT project_id FK
        TEXT provider
    }
    project_model_setting {
        TEXT project_id PK,FK
        TEXT lane PK
        TEXT model_key
    }
    audit_log {
        TEXT id PK
        TEXT project_id FK
        TEXT organization_id FK
        TEXT principal_id
        TEXT subject_kind
        TEXT subject_id
        TEXT occurred_at
    }
    org_feature_flag {
        TEXT org_id PK,FK
        TEXT flag_key PK
        BOOLEAN enabled
        TEXT created_at
        TEXT updated_at
    }

    organization ||--o{ org_membership : "has members"
    principal    ||--o{ org_membership : "belongs to"
    principal    ||--o| principal : "acts on behalf of"
    organization ||--o{ org_invitation : "invites"
    principal    ||--o{ org_invitation : "invited by"
    organization ||--o{ project : "owns"
    project      ||--o{ api_key : "issues"
    principal    ||--o{ api_key : "created by"
    organization ||--o{ provider_credential : "has credentials"
    project      ||--o{ project_model_setting : "pins lane models"
    organization ||--o{ audit_log : "governs"
    project      ||--o{ audit_log : "scopes"
    organization ||--o{ org_feature_flag : "overrides"

    %% ===== Ingestion / Sources =====
    ingestion_source {
        TEXT id PK
        TEXT project_id FK
        TEXT provider
        TEXT name
    }

    project          ||--o{ ingestion_source : "configures"

    %% ===== Pipeline content (per-project synthesized) =====
    pipeline_meta {
        TEXT project_id PK,FK
        TEXT version
        TEXT synced_commit_sha
    }
    call_site {
        TEXT id PK
        TEXT project_id PK,FK
        TEXT model
        TEXT invocation
    }
    chain {
        TEXT id PK
        TEXT project_id PK,FK
    }
    grader_failure_mode {
        TEXT id PK
        TEXT project_id PK,FK
        TEXT call_site_id
        TEXT grader_id
    }

    project ||--o| pipeline_meta : "has"
    project ||--o{ call_site : "discovers"
    project ||--o{ chain : "detects"
    project ||--o{ grader_failure_mode : "grader targets"

    %% ===== Telemetry substrate (run-independent, append-only) =====
    %% Three levels, fixed: session -> trace -> span. Sessions never nest; spans nest only
    %% within their own trace. Every key is the producer's own id, led by project_id.
    project_version {
        TEXT id PK
        TEXT project_id FK
        TEXT commit_sha
    }
    session {
        TEXT project_id PK
        TEXT id PK
        TEXT user_id
        TIMESTAMPTZ started_at
        TIMESTAMPTZ last_activity_at
    }
    trace {
        TEXT project_id PK
        TEXT id PK
        TEXT session_id FK
        TEXT parent_trace_id FK
        TEXT thread_id
        TEXT name
        TEXT project_version_id
        TEXT call_site_id
        TIMESTAMPTZ started_at
        TIMESTAMPTZ ended_at
        TIMESTAMPTZ created_at
        BIGINT latency_ms
        INTEGER span_count
        BIGINT total_tokens
        NUMERIC total_cost
        INTEGER unpriced_spans
        TIMESTAMPTZ rollup_due_at
        BOOLEAN is_settled
    }
    span {
        TEXT project_id PK
        TEXT trace_id PK
        TEXT id PK
        TEXT parent_span_id FK
        LTREE path
        TEXT session_id
        TEXT call_site_id
        TEXT kind
        TEXT name
        TEXT error_type
        TEXT error_message
        TIMESTAMPTZ started_at
        BIGINT latency_ms
        TEXT model_id FK
        BIGINT total_tokens
        NUMERIC total_cost
        TEXT cost_source
        TEXT price_book_version FK
        TEXT prompt_name
        TEXT prompt_version
    }
    span_payload {
        TEXT project_id PK
        TEXT trace_id PK
        TEXT span_id PK
        TEXT input
        TEXT output
        JSONB attributes
        JSONB provided_usage
    }
    tool_call {
        TEXT id PK
        TEXT project_id FK
        TEXT trace_id
        TEXT span_id
        TEXT name
        TEXT tool_call_id
        TEXT error_type
        TEXT error_message
    }
    retrieved_doc {
        TEXT id PK
        TEXT project_id FK
        TEXT trace_id
        TEXT span_id
        TEXT list_role
        INTEGER rank
    }
    media_ref {
        TEXT project_id PK
        TEXT media_id PK
        TEXT trace_id PK
        TEXT span_id PK
    }
    media_object {
        TEXT id PK
        TEXT project_id FK
        TEXT digest
        TEXT media_type
        BIGINT size_bytes
    }

    project         ||--o{ project_version : "versions"
    project         ||--o{ session : "scopes"
    session         ||--o{ trace : "has turns"
    trace           ||--o{ trace : "sub-agent of"
    trace           ||--o{ span : "has steps"
    span            ||--o{ span : "nested under (within one trace)"
    span            ||--|| span_payload : "input/output/attributes"
    span            ||..o{ tool_call : "invokes"
    span            ||..o{ retrieved_doc : "retrieves"
    price_book      ||--o{ span : "priced at"
    model           ||--o{ span : "ran on"
    media_object    ||--o{ media_ref : "referenced by"
    span_payload    ||--o{ media_ref : "references"
    project         ||--o{ media_object : "stores"

    %% ===== Classifiers =====
    classifier {
        TEXT id PK
        TEXT project_id FK
        TEXT classifier_key
        TEXT detector
        TEXT mode
        TEXT_ARRAY call_site_ids
    }
    pre_deploy_check {
        TEXT id PK
        TEXT project_id FK
        TEXT classifier_id FK
        TEXT surface
    }

    project    ||--o{ classifier : "defines"
    classifier ||--o{ pre_deploy_check : "registers"

    %% ===== Git integration =====
    git_integration {
        TEXT id PK
        TEXT project_id FK
        TEXT provider
        TEXT repo_owner
    }
    project         ||--o| git_integration : "binds repo"

    %% ===== Cases (Triage) =====
    eval_case {
        TEXT id PK
        TEXT project_id FK
        BIGINT seq
        TEXT detector
        TEXT subject_kind
        TEXT subject_id
        TEXT state
        TEXT resolution
        TEXT disposition
        TEXT locked_at "legacy: set only by the retired RCA lock"
    }
    fix_pr {
        TEXT id PK
        TEXT case_id FK
        INT  pr_number
        TEXT state
    }
    fix_run {
        TEXT id PK
        TEXT case_id FK
        TEXT rca_report_id FK
        TEXT status
        TEXT outcome
    }
    eval_case_event {
        TEXT id PK
        TEXT case_id FK
        TEXT project_id FK
        TEXT kind
        TEXT actor
    }

    project          ||--o{ eval_case : "owns"
    eval_case        ||--o{ eval_case_event : "activity trail"
    eval_case        ||--o{ finding : "case_id (ON DELETE SET NULL)"
    eval_case        ||--o{ fix_pr : "one open pull request"
    eval_case        ||--o{ fix_run : "fix steps"
    fix_pr           ||--o{ fix_run : "fix_pr_id (ON DELETE SET NULL)"

    %% ===== Findings (one table, every classifier) =====
    finding {
        TEXT id PK
        TEXT project_id FK
        TEXT classifier_key
        TEXT cause_key
        TEXT subject_kind
        TEXT subject_id
        TEXT status
        TEXT onset_at
        TEXT last_seen_at
        BIGINT sample_count
        JSONB payload
        TEXT case_id FK
    }
    finding_evidence {
        TEXT id PK
        TEXT project_id FK
        TEXT finding_id FK
        TEXT session_id
        TEXT trace_id
        TEXT span_id
        TEXT role
        INTEGER rank
    }

    project          ||--o{ finding : "owns"
    finding          ||--o{ finding_evidence : "what the claim is based on"

    %% ===== Alerts (consolidated) =====
    alert_rule {
        TEXT id PK
        TEXT project_id FK
        TEXT rule_type
        TEXT classifier_id FK
        INTEGER threshold
        BOOLEAN enabled
    }
    alert_channel {
        TEXT id PK
        TEXT project_id FK
        TEXT kind
    }
    alert_event {
        TEXT id PK
        TEXT project_id FK
        TEXT alert_rule_id FK
        TEXT classifier_id FK
        TEXT case_id FK
        TEXT rule_type
        TEXT window_start
    }
    alert_delivery_attempt {
        TEXT id PK
        TEXT alert_event_id FK
        TEXT channel_id FK
        TEXT project_id FK
        TEXT status
    }

    project       ||--o{ alert_rule : "configures"
    classifier    ||--o| alert_rule : "watched by (threshold)"
    project       ||--o{ alert_channel : "configures"
    alert_rule    ||--o{ alert_event : "fires"
    classifier    ||--o{ alert_event : "about"
    eval_case     ||--o| alert_event : "about (case_opened)"
    alert_event   ||--o{ alert_delivery_attempt : "delivered via"
    alert_channel ||--o{ alert_delivery_attempt : "target of"

    %% ===== Metric rollups (was usage metering) =====
    metric_rollup {
        TEXT id PK
        TEXT org_id FK
        TEXT project_id FK
        TEXT metric
        NUMERIC value
        TEXT bucket_start
        TEXT granularity
    }

    organization ||--o{ metric_rollup : "billed for"
    project      ||--o{ metric_rollup : "metered"

    %% ===== Per-call LLM ledger (the breakdown behind the llm_tokens rollup) =====
    llm_call {
        TEXT id PK
        TEXT project_id FK
        TEXT lane
        TEXT model
        TEXT funding
        INT input_tokens
        INT output_tokens
        INT cache_read_tokens
        INT cache_write_tokens
        INT total_tokens
        NUMERIC cost_usd
        TEXT subject_kind
        TEXT subject_id
        TIMESTAMPTZ created_at
    }

    project ||--o{ llm_call : "spent on"

    %% ===== Operational envelope (governance) =====
    retention_policy {
        TEXT id PK
        TEXT project_id FK
        TEXT data_class
        INTEGER ttl_days
    }

    project ||--o{ retention_policy : "retains"

    metric_dashboard {
        TEXT id PK
        TEXT project_id FK
        TEXT name
        JSONB definition
        TEXT created_by
    }

    project ||--o{ metric_dashboard : "charts"

    %% ===== Prompt library (managed prompts; latest is derived, never stored) =====
    prompt {
        TEXT id PK
        TEXT project_id FK
        TEXT name
        TEXT type
        JSONB tags
        INTEGER last_version
        TEXT created_by
        TIMESTAMPTZ updated_at
    }
    prompt_version {
        TEXT id PK
        TEXT project_id FK
        TEXT prompt_id FK
        INTEGER version
        JSONB body
        JSONB config
        TEXT commit_message
        TEXT created_via
    }
    prompt_label {
        TEXT prompt_id PK
        TEXT label PK
        TEXT project_id FK
        TEXT version_id FK
        TEXT updated_by
    }

    project        ||--o{ prompt : "authors"
    prompt         ||--|{ prompt_version : "numbered versions"
    prompt         ||--o{ prompt_label : "deployment labels"
    prompt_version ||--o{ prompt_label : "pointed at by"
    prompt         ||..o{ span : "named by prompt_name (no FK)"

    %% ===== End users (Users view; facts keyed by a salted user key, no FK between them) =====
    end_user_project {
        TEXT project_id PK
        BYTEA salt
        INTEGER history_start_day
        TIMESTAMPTZ hits_watermark
        JSONB page_state_memory
    }
    end_user_day {
        TEXT project_id PK
        BYTEA user_key PK
        INTEGER day PK
        INTEGER route_no PK
        INTEGER version_no PK
        INTEGER traces
        INT_ARRAY session_hashes
        BIT96 slot_mask
        BIGINT_ARRAY job_keys
    }
    end_user_hit {
        TEXT project_id PK
        TEXT finding_id PK
        TEXT role PK
        BYTEA user_key PK
        INTEGER day PK
        INTEGER route_no PK
        INTEGER refs
        TEXT source
        JSONB session_routes
    }
    end_user {
        TEXT project_id PK
        BYTEA user_key PK
        TEXT id_text
        TEXT shape_signature
        BOOLEAN session_token_link
        TEXT state
        TEXT stage
        INTEGER days_silent
    }
    end_user_snapshot {
        TEXT project_id PK
        INTEGER day PK
        TEXT page_state
        JSONB stage_counts
    }
    end_user_issue {
        TEXT project_id PK
        TEXT lineage_key PK
        TEXT case_id
        TEXT verdict
        INTEGER user_ids_hit
    }

    project          ||--o| end_user_project : "salt and watermarks"
    project          ||--o{ end_user_day : "one row per user key, day, route, version"
    project          ||--o{ end_user_hit : "evidence refs by user key"
    project          ||--o{ end_user : "one row per user key"
    project          ||--o{ end_user_snapshot : "one judge run per day"
    project          ||--o{ end_user_issue : "one row per case lineage"
    finding          ||..o{ end_user_hit : "finding_id (no FK)"
    eval_case        ||..o{ end_user_issue : "case_id (no FK)"

    %% ===== Unified job queue =====
    job {
        TEXT id PK
        TEXT project_id FK
        TEXT kind
        TEXT status
        TEXT lease_owner
        TEXT dedupe_key
        JSONB payload
    }

    project ||--o{ job : "queues"
```

## Table inventory by domain

Purpose-level summary. The SQL baseline (`db/changelog/changes/`) is the source of truth for exact columns. Jump: [Tenancy](#tenancy--auth--organization) · [Ingestion](#ingestion--sources) · [Substrate](#telemetry-substrate-run-independent-append-only) · [Pipeline](#pipeline-content-per-project-synthesized) · [Classifiers](#classifiers) · [Prompt library](#prompt-library) · [End users](#end-users-users-view) · [Jobs](#unified-job-queue) · [Notes](#notes--gotchas)

### Tenancy / Auth / Organization
| Table | Purpose |
|---|---|
| `principal` | An actor — `human` (mirrored from WorkOS) / `agent` / `service`. An agent/service principal may have a `parent_principal_id` and null email/workos id. |
| `organization` | The top-level tenant. |
| `org_membership` | Principal↔org join with `role` (`owner` / `member`) + a `scopes` permission-narrowing bag. |
| `org_invitation` | Pending email-keyed org invites, consumed on first login. |
| `project` | A project within an org — the primary tenancy scope for everything below. `deleting_at` is the one-way delete marker (ISO-8601 TEXT, set by the delete endpoint before it returns): a project carrying it is refused by every project-scoped route, excluded from every background sweep (`ProjectRepository.findActive`), and rendered in Settings as `deleting` until `ProjectPurgeWorker` finishes emptying it and drops the row. Deliberately not a second meaning for `archived_at` — archiving is reversible, `deleting_at` only ever ends in the row being gone. If the purge exhausts its retry budget the worker clears `deleting_at` back to `NULL` (the project reappears as normal) while leaving its API keys revoked, so a human can investigate via `job.last_error` without silently re-enabling write access. |
| `provider_credential` | One sealed LLM credential per `(org, provider)`, shared by every project in the org — models the customer brings and pays for. `project_id` is a nullable historical pointer to whichever project's row won the org-scope dedup (`0020`), not part of the key. |
| `project_model_setting` | Which model each `ModelLane` (rca, triage, agent_run, frustration) runs on. **A row is an override and nothing else** — it exists only because someone chose a model on the settings page. Project creation writes no rows (it cannot: a brand-new org holds no provider credential, so there is no model it could run), and there is no seeder SPI any more. **A lane with no row is the normal state**: it resolves through `llm/LanePriority` — **provider first, model second**. Each lane carries an ordered list of providers, and each provider carries every model that lane offers on it plus the one that is its default; the lane runs the default of the first provider the org holds a `provider_credential` for. No provider configured means no model at all, which is what the settings page says rather than naming a default the org cannot run. Adding a higher-priority provider later moves every lane nobody has pinned by hand. Provider order is per lane: RCA leads with Bedrock (Claude Sonnet 5.5), then Anthropic direct, OpenAI, Bedrock mantle, Gemini, xAI, Zhipu, Moonshot, OpenRouter, Custom. **TRIAGE is exactly RCA's list** — same providers, same order, same defaults — because there is no honest argument that an unattended ruling deserves a worse model than RCA would run on the same finding; a triage price ceiling used to give TRIAGE its own cheaper list and that is gone. Most providers also carry a smaller current-generation model, selectable on either lane but the default on neither, for a project that wants to point unattended TRIAGE at something cheaper on purpose. A model priced above its own provider's default is accepted; the settings page warns before saving one, reading the live price book rather than a fixed threshold, and does not warn when either price is missing. All ten providers the sandbox launcher supports appear on both lanes (`sandbox-runner/launcher/server.js` now has a mode for every one of them, including Anthropic direct, OpenRouter and Moonshot), so whichever single key an org holds, both lanes resolve. `CUSTOM` is last everywhere and is the one model whose price cannot be checked. Reset (`DELETE .../model-settings/{lane}`) **deletes the row**, returning the lane to that automatic answer. Writes are validated against `llm/BedrockModelProfile` + `llm/ModelCatalog` rather than by an FK: the model must exist, the model must be agentic for an `agent_vm` lane, it must be offered **on that lane**, and the org must hold a credential for its provider (`PROVIDER_NOT_CONFIGURED`). A stored row that stops satisfying any of those — a credential deleted, a tier withdrawn, a model removed — is left in the table and read as unset, so re-adding the credential brings the choice back. `ck_project_model_setting_lane` was narrowed to five by `0007`, to three (`assistant`, `rca`, `triage`) by the pre-fold `0016` (folded into `0000-baseline.sql` at the 2026-09 partition), and to two (`rca`, `triage`) by `0018`, which deleted the in-app assistant feature and its `assistant` row; the open `0014` widened it to three with `frustration`, the one `decision_calls` lane, which takes only decision models (`TYPESAFE:jev-latest`, `OPENROUTER:~typesafe/jev-latest`, TypeSafe first) while no other lane takes one, so its row is in effect a choice of gateway. `0033` widened it to four with `authoring`, the third `agent_vm` lane, which shares RCA's list exactly as TRIAGE does, and `0039` renamed that lane `agent_run` (the agents an extension runs on the platform), moving its rows here and in `llm_call` with it. `0055` widened it to five with `fix`, the `agent_vm` lane that writes fix pull requests: it checks the catalog's `frontier` flag in place of `agentic` and offers only the models `llm/ModelCatalog` and `llm/BedrockModelProfile` flag frontier, never Custom or Platform, so an org with none of those keys resolves no fix model, and the agent runner refuses the lane (`FRONTIER_MODEL_MISSING`) rather than fall back to the deployment default. Rows leave only with their project, by `ON DELETE CASCADE`, or by a reset. |
| `api_key` | Hashed project-scoped bearer keys (`scope` `write`/`query`/`admin`). Admin-scoped rows are also what Settings → MCP tokens and device-link mint; one store for headless REST + MCP. |
| `audit_log` | Append-only trail for any governed subject: typed `(subject_kind, subject_id)`, `organization_id`, `principal_id`, `occurred_at`, `changes`. |
| `org_feature_flag` | Per-org override of one capability flag, written by Settings → Features. Sparse: no row means no opinion (falls through to the build's `CapabilityDefaults`); `delete` is how an operator reverts to that default rather than writing a value that means the same thing. `updated_at` moves only when `enabled` changes, so for an on row it is when the flag was turned on (`OrgFeatureFlagRepository.enabledSince`); `RcaAutoTrigger` reads it for `rca_automatic_enabled` so Automatic RCA counts only windows created after that moment. `plan/NewOrgCapabilities` writes on-overrides for `rca_automatic_enabled` and `fix_pr_enabled` when an organization is created (`insertIfAbsent`), in every build; `CapabilityDefaults` keeps both off, so an organization created before they shipped holds no row and stays off. |

### Ingestion / Sources
| Table | Purpose |
|---|---|
| `ingestion_source` | A configured trace source (OTLP / SDK push). |

### Telemetry substrate (run-independent, append-only)
| Table | Purpose |
|---|---|
| `session` | One continuous interaction with one user: `(project_id, id)` where `id` is the producer's own session string, verbatim. `started_at` / `last_activity_at` are the only in-place updates in the substrate and are `LEAST`/`GREATEST`, so they are idempotent under replay. Sessions never nest — a provider's conversation or thread id is `trace.thread_id`, a column, not a second tree level. |
| `trace` | One turn — one thing the user asked for and waited on — keyed `(project_id, id)` on the OTel trace id. Carries identity (`session_id`, `parent_trace_id` for a detached sub-agent, `thread_id`, `name`, denorm `project_version_id`/`call_site_id`), timing (`started_at`/`ended_at`, generated `latency_ms`; `created_at` is the ingest time, added in `0024` so billing counts a trace in the hour it arrived), and **the rollups**: `span_count`, `error_count`, the five token buckets, the costs, and `unpriced_spans`. Every rollup column is written by the rollup worker as a wholesale REPLACEMENT, never a delta; NULL means "not rolled up yet", which is a different sentence from 0. `rollup_due_at` / `is_settled` are the worker's own bookkeeping, on the same row so claiming and settling are one row lock. The session timeline reads a session's traces latest end first through two partial indexes (`0038`): `ix_trace_session_unended` holds the traces with no settled end (not settled, or settled with no ended span), read whole, and `ix_trace_session_ended` holds the settled traces with an end in `(ended_at, started_at, id)` descending order, read a page at a time after the last trace read, so a tail of a long session reads only its newest rows. The traces list reads `ix_trace_project_started_id` `(project_id, started_at DESC, id DESC)`, its own order (`0043` replaced `ix_trace_project_started`, which lacked `id`): a page stops after its last row even inside a run of traces that share a start instant, which is what keeps a content search from checking the payloads of every trace in such a run. |
| `span` | One step — an LLM call, a tool call, a sub-agent — keyed `(project_id, trace_id, id)` on the OTel span id. **The full key is all three**: a span id alone does not identify a row. Nests within its trace via `parent_span_id` + a materialized ltree `path`; `correlation_state`/`path_state` are the resolvers' terminal-state flags. Correlation handles (`session_id`, `call_site_id`, `trace_name`) are denormalized onto every row so no read joins upward — `environment_id` was one of them until `0016` (see the no-environment-scope note at the top of this page). Usage and cost are typed columns — `cost_source` says how a row was priced and `price_book_version` says at what, so a recorded cost is a fact about what a call was billed at rather than a derivation that moves when a rate changes. `error_type` holds the CLASS of a failure (the producer's `error.type` attribute, or a capped signature of its status message) and `error_message` the prose, capped at write — `0001` split them because the class column held the whole status message, so a facet key was routinely kilobytes of agent markdown and no two failures of one kind ever grouped. Metrics reads a window's llm spend and tokens (its `llm_calls` view) through `ix_span_llm_usage` (`0042`), a partial index over the live llm spans keyed `(project_id, started_at)` that carries every column the sum reads, so the read never touches span rows; it costs a write only for llm spans. `ix_span_untagged` (`0044`) holds a project's spans with no `call_site_id`, which the substrate status counts up to 1,000, so a project that tags every span answers zero without reading any; a tagged span is never written to it. A trace's turn is its first live parentless span by `(started_at, id)`, and `ix_span_root` (`0045`) holds exactly those rows in that order with their `ended_at`, so the turn-duration reads (the Classifiers chart, the metric drift sweep, the latency measures of Metrics' `traces` view) find a trace's turn from the index alone instead of fetching and sorting every span of the trace. `prompt_name` and `prompt_version` (`0058`) are the managed prompt a span was produced from, read at ingest from `tessary.prompt.*` and kept as the producer's text, so a version may be a label; a name or version over 512 characters drops that part of the link, not the span. Neither has an FK and ingest never looks a prompt up: spans predate and outlive prompts, every read keys on the name, and the text keeps a deleted prompt's link readable. `ix_span_prompt`, partial on `prompt_name IS NOT NULL`, is keyed `(project_id, prompt_name, started_at DESC)` with `prompt_version` included, so one prompt's per-version usage scans only its window. `ix_span_prompt_window` holds only linked, live llm spans, keyed `(project_id, started_at DESC, prompt_name)` with `trace_id` included, so the call count per prompt reads its window from the index alone. |
| `span_payload` | The heavy half of a span, split out: `input`, `output`, `attributes` jsonb, and `provided_usage` (an audit copy of the producer's raw usage object, never read for arithmetic). One row per span, written in the same transaction under the same `event_ts` guard, so the two can never disagree about which version they hold. It ages out ahead of `span`: a span whose payload has been purged stays fully functional on every list and rollup surface. `redactions` jsonb (`0003`) is what the `Credentials` redaction rule removed from this payload, as `[{rule, field, anchored, masked}]` and never any part of the credential; `masked` (forward-only, null on a row written before it existed) is the provider prefix plus the last 4 characters of the credential that was there, computed before the substitution — it is written in the same statement as the text it describes, so a newer version of the span replaces both, and it is how `secret_leak` names a leak, and which key leaked, whose credential is already gone. |
| `tool_call` | A tool invocation hung off the span that made it, by producer key (`trace_id`, `span_id`): provider `tool_call_id`, `tool_type`, `error_type`/`error_message` (the same class/prose split `span` carries), `arguments`/`result` jsonb. Its own `id` is derived from `(project, trace, span, seq)`, which is what makes an at-least-once redelivery collide on the primary key instead of minting a second row. The `arguments_ref`/`result_ref` media columns were dropped by `0001`: declared with FKs into `media_object` and NULL on every row ever written, they were the fiction that made the media leak invisible. Tool Errors names a call `COALESCE(NULLIF(name, ''), 'unnamed')` and filters one tool with that expression, so `st_tool_call_tool_name` (`0046`) keeps statistics on it: without them Postgres guesses 0.5% of calls match one tool and plans those reads as a serial nested loop over span, trace and span_payload. |
| `retrieved_doc` | A retrieved passage hung off its RETRIEVAL/RERANKER span, same producer keying and same derived id: `list_role` (candidate/result), `rank`, `title`, `source_uri`, `data_source_id`. Its `content_ref`/`media_ref` columns went the same way as `tool_call`'s in `0001`, and for the same reason. |
| `media_object` | Externalized, content-addressed media bytes: base64/large payloads live here (`bytes` BYTEA, `digest` dedup key), deduped per `(project_id, digest)`. Referenced only through `media_ref`. |
| `media_ref` | Which span's payload references which `media_object` — the reference made visible to the database. The reference itself is an `image_ref`/`document_ref` string inside the payload JSON, so before this table nothing could tell whether an image was still in use: media only ever grew, and "delete this project's data" left every image behind. The FK is to `span_payload` **ON DELETE CASCADE**, not to `span`, because media's lifetime IS the payload's — retention ages payloads out ahead of spans, and the `image_ref`/`document_ref` strings go with them. `RetentionRepository.deleteOrphanedMedia` then collects any `media_object` with no surviving row here, for every project regardless of policy, past a grace window that protects bytes stored by a batch still in flight. |

### Pricing (versioned rates)
| Table | Purpose |
|---|---|
| `model` | Model identity — the id a reported model name resolves to (lowercased), plus LiteLLM's provider route prefix and the key's original spelling. Populated from the rate snapshots by `PriceBookImporter`; a name that is not here is honestly unresolved rather than quietly mistyped. |
| `price_book` | One version of the rate table: `version` (`<source>-<12 hex of the file's sha256>`), `digest` (the full sha256, `0006`; what home.tessary.ai names a published book by), `source` (`litellm`), `published_at`. The book in force is the newest `published_at`. Books arrive two ways and are dated by when their content was published, not when they were imported: the file bundled in the jar by the jar's build time (`PriceBookImporter`, on boot), and a book fetched from home by the manifest's `published_at` (`PriceBookFetcher`, on the telemetry tick). The same bytes from both share a version and are stored once. |
| `model_price` | A model's USD rates per million tokens in one book: input / output / cache-read / cache-write. A NULL bucket means never billed for it; a MISSING row means we hold no rate, which is what makes a span unpriced rather than free. |

### Pipeline content (per-project synthesized)
| Table | Purpose |
|---|---|
| `pipeline_meta` | One row per project: taxonomy, packs, runtime, synced commit. |
| `call_site` | A discovered LLM call site in the product. |
| `chain` | A detected sequence / ensemble of call sites. |
| `grader_failure_mode` | A potential failure of a call site / chain, as the plugin's bundle declares it. The `grader_` prefix is a name history — nothing grades it any more — and the table is kept under that name because renaming a live table buys nothing. |

> A classifier files a **finding**, and a finding is judged by a triage ruling stamped on its own
> row. Nothing in this schema stores graders, datasets, experiments or human labels.

### Classifiers

Everything a classifier persists sits in one of five layers, and each layer is a claim about the one
before it carrying a database reference back to what it is a claim about.

| layer | tables | who owns it |
|---|---|---|
| substrate | `session` / `trace` / `span` / `span_payload` | the ingest path; append-only, never edited or re-parented |
| detections | `*_detection`, one table per classifier, stitched at query time by `DetectionTableRegistry` | the classifier. Private working notes, not a public surface |
| finding (+ evidence) | `finding`, `finding_evidence` | shared by every classifier — one row per CAUSE, plus references to the substrate it was seen in |
| analysis | the `triage_*` columns ON `finding`, `rca_report` | Layer-2 triage and the RCA press. A ruling decides whether a case opens or the finding closes; it never mutates detector state (status, allowlist and reference stay a human's to move) |
| case | `eval_case`, `eval_case_event` | Triage. A case reads its findings through the reverse pointer, `finding.case_id` (`ON DELETE SET NULL`); it opens from one and any later positive on the same cause joins it, so "case → findings" is one-to-many now (`0011`) |

The chain `finding → evidence` is a real foreign key, and so is `finding → case` in the reverse
direction of the arrow above (`finding.case_id`, `0011`) — a case's findings, not a finding's case,
is the direction the product actually reads. The last hop, evidence → substrate, is deliberately
**not** an FK (see `finding_evidence`) — it is a pinned reference enforced by the retention predicate
instead.

What that shape replaced, and where the replacement lives:

| removed | replacement |
|---|---|
| `verdict` as the classifier detection store (`source='automatic'`, `timing='online'`, `mode`) | per-classifier `*_detection` tables (`0088`) + a query-time union built by `DetectionTableRegistry` (superseding the `0089` view); the three columns/values left the schema in `0095` |
| `signal_event_v` | `DetectionTableRegistry`'s query-time union, projecting the same column vocabulary verbatim |
| `behavior_finding`, `conformance_finding` | `finding` (`0085`) |
| `exemplar_trace_id`, ids-in-JSON, read-time exemplar re-sampling for the "before" side | `finding_evidence` rows, captured at open time, `role='baseline'` for the before side (`0085`) |
| `eval_case.source_ref` (a text ref you had to branch on `detector` to resolve) | `eval_case.finding_id`, a real FK (`0086`) |
| grader CUSUM watcher: trend-as-detector, the `grader_degradation` case source, `signal_trend_rollup` | nothing. It became Layer-2-only in `0089`/`0090`, and grading was then removed outright — `0016` drops the `grader*` tables and takes `grader_degradation` out of `eval_case_detector_check` |
| `grader_run_trigger` escalation attribution | finding-anchored analysis (`0090`). The `grader_run` job kind it hung off is itself gone since `0016`, which deletes those rows and narrows `job_kind_check` |
| threshold `alert_rule` rows as the per-span classifiers' door into Triage | classifier-internal arming (`classifier.config_json.arming`) filing findings; `case_opened` is the only notification path (`0089`) |

| Table | Purpose |
|---|---|
| `classifier` | A project-scoped classifier definition (built-in or user-authored); `signal` until `0093` renamed it, key column included (`signal_key` → `classifier_key`). Also where a per-span classifier's **arming** lives: `config_json.arming` says how many detections in what window open or refresh a finding, translated off the threshold `alert_rule` rows by `0089`. An optional `confidence` member (`high`/`any`) sets the band that counts independently of `mode`, so a built-in can keep its low band listed (discovery) without counting it. Secret Leak ships armed at one high-band detection a day and files one finding per call site and pattern, counted on the window each span happened in rather than when the sweep wrote it; its `cause_key` is `<classifier_id>:<call_site_id>:<pattern>`. Its finding's `payload.confidence` is `high` once any counted detection was high-band, and stays `high`, so it outlives the detection rows retention removes. `paused_reason` / `paused_at` (`0015`, set together or not at all): a classifier that calls a provider on the org's own key stops on `provider_rejected` (401/402/403) or `no_provider` (no key for its lane), and one on a deployment-supplied provider on `no_credit` or `platform_unavailable` (`0027`); a paused sweep sends nothing and advances past what it skips, and the pause clears when a later sweep finds a usable key. `call_site_ids` (`0031`): the call sites the classifier runs on, NULL for every call site and never empty. Tenant-controlled like `enabled` and `mode`, so a catalog re-sync never writes it. A span with no call site of its own takes its trace's, from any of its spans; while a list is set, traffic with no call site is skipped. Frustration took it in `0032`, which moved its picks over from `frustration_scope` and dropped that table; a Frustration with no picks became NULL, so it scores every call site. |
| `classifier_model` | **Removed** (`0017`) with the centroid-over-embeddings user classifier — dropped alongside `embedding`/`embedding_space`. No successor; a user-authored classifier's state now lives entirely in `classifier.config_json`. |
| `pre_deploy_check` | Retained but unwritten: the pre-deploy loop that registered a check when a production classifier fired was deleted with its endpoints. Keyed `(project_id, classifier_id, surface)`. |
| `finding` | **One row per CAUSE, for every classifier** (`0085`). It replaced `behavior_finding` (shared by behaviour drift, metric drift and tool error) and `conformance_finding`, which were the same concept written twice with per-classifier vocabulary in the columns. `classifier_key` says who filed it — a column now, not a derivation from `cause_kind` — and the scope it fired against is the typed `(subject_kind, subject_id)` pair (`FindingRow.SubjectKind`). Everything classifier-private lives in `payload` jsonb: the shift and its quantiles, the expectation test's statistics, `consecutive_confirmations`, and the native vocabulary the scoped key folds in (`cause_kind`, `workflow_key`, `native_cause_key`). **`cause_key` carries the scope a cause used to be unique within** — `<profile>:<kind>:<key>:<workflow>`, `<baseline>:<key>` (the baseline id carries environment scope; collapsing it merges staging into production), the tool-error key verbatim, `<rule>:<kind>` (0072 widened conformance's open-uniqueness to (rule, kind), so a fit-time baseline audit and a windowed drift test on one rule keep separate rows) — which is what lets ONE partial unique index, `ux_finding_live (project_id, classifier_key, cause_key) WHERE status IN ('open','blocked')`, replace the four scoped ones the old tables carried. **`blocked` is inside the live predicate deliberately**: a blocked row that left the index would conflict with nothing, the next firing would INSERT beside it, and the human verdict would be silently discarded (0033's bug class). `sample_count` is how much traffic the claim has been observed over in the classifier's own unit — traces, window samples, activations — and is **not** a label count: nothing labelled a trace on a distribution shift. `onset_at` is the CURRENT spell's start and moves only across an observed recovery, because `CaseLedger.isNewSpell` reads an advanced onset as a fresh spell. Both `onset_at` and `last_seen_at` are wall-clock for every classifier except metric drift and tool error. `recordShift` writes metric drift's closing window's own EVENT time into them [R11] — the same clock `metric_baseline.control_json` now keys and weighs on. `recordRecomputedCause` does the same for tool error: `last_seen_at` is the spell's last hourly bucket the detector folded, not the moment the sweep ran, and the 28-day replay itself anchors to the project's newest tool-call event rather than to wall-clock now, so a backfill whose traffic predates the anchor by months still falls inside the window. A confirmed-regression exclusion, a reopen, and liveness ordering all follow event time for these classifiers' findings; a replayed backfill therefore reads a historical regression as already over rather than as freshly firing, whichever of the two found it. Malformed Output shares tool error's `recordRecomputedRate` write but not its anchor — it has no traffic clock of its own, so it passes its sweep's wall clock through unchanged and stays wall-clock like every other classifier. `title` is written by the rate writers that have one: `recordRecomputedRate` takes a nullable title and writes it on the insert and on the conflict refresh, so a title with rates in it follows the spell, and `FindingTitle.of` reads it for a cause that has no sentence of its own (else the native cause key). The open rate writers pass none, so no open finding's wording comes from the column. The `triage_*` set (`triage_verdict` ∈ positive/negative, `triage_action` ∈ opened_case/closed, summary, citations, `triaged_at`) replaced the `adjudication_*` columns in `0009`, which DROPPED them and discarded every stored value: `expected|deviation` was a judgement about intent and `negative` is one about the detector, so no value read forward, and the drop also deleted the rows fail-open had written for runs that never happened. Triage rules on the CLAIM only — never on direction or impact, so a cost DROP is as `positive` as a rise — and the verdict fixes the action (`positive` → a case, `negative` → closed), which is why they are written in one statement under `finding_triage_paired_check`. A NULL verdict is not a ruling: a run that did not happen, never reached the evidence, or did not settle the question leaves it NULL and lets its job retry into the dead letter — `unclear` is gone (`0010`), which rewrote every stored `unclear` to `negative` and narrowed `finding_triage_verdict_check` to the two-way vocabulary. Closing does not touch `status` — the row stays live so its cause keeps firing against it, `recurrences_since_verdict` counts those firings, and the re-open rule sends it back through triage. **`payload` freezes once a ruling stands** (`triage_action` or `human_verdict_at` set): a firing after that still bumps `sample_count`, `last_seen_at` and `recurrences_since_verdict`, but the recorder's upsert leaves `payload` alone rather than re-pointing the claim a human or Layer 2 already read — the same gate `finding_evidence`'s MEMBER/BASELINE refs already carried. `reopenForTriage` nulls `triage_action`, which is what unfreezes both. `escalated_at` is the schedule-once marker both the button and the scheduler write, cleared by a re-open. **`0011` replaces all of that with one rule**: `status` is `open`/`closed` only (`graduated`/`allowlisted`/`blocked`/`resolved`/`absorbed` are gone), `ux_finding_live` narrows to `(project_id, classifier_key, cause_key) WHERE status='open' AND triage_verdict IS NULL`, and a ruling — machine or human, `recordTriage`/`recordHumanRuling` — leaves that index by construction, so the freeze `payload`'s CASE branches used to need is now structural: no upsert can conflict onto a ruled row at all, and the same cause firing again INSERTs a fresh open row rather than reopening a settled one. `positive` keeps the row open for as long as the case it opened or joined (`case_id`, the reverse of the old `eval_case.finding_id`) stays unresolved; `negative` closes it outright. `recurrences_since_verdict` and the reopen machinery it drove (`TriageAutoEscalator.reopenRecurring`) are deleted with no replacement — a finding that disagrees with the traffic again is a new finding, triaged like any other. |
| `finding_evidence` | **The substrate a finding's claim is based on — references, never copies** (`0085`). Multiplicity is row count, grain is which column is set (`session_id` alone / `trace_id` alone / `trace_id` + `span_id`, since span identity under substrate v2 is the composite `(project_id, trace_id, id)` and a bare span id resolves to nothing / `trace_id` + `session_id`, a turn that names its session, which `0053` added to `finding_evidence_grain_check` for Frustration), and set membership is `role` ∈ exemplar/member/baseline/witness/changepoint. `baseline` may be a declared sample: a drift finding against the rolling control writes a spread sample of up to 200 rows from the control's days, declared under `control.baseline` in the payload. On a drift finding `changepoint` is up to 10 rows from the change point on, and `baseline` also holds up to 10 rows just before it. **Append-only, with two narrow exceptions**: metric drift re-points `member`/`baseline` at the window that just fired on every close (`FindingEvidenceRepository#replace`), but only while the finding is unruled — a ruling freezes it (spec §5); and Frustration takes out a turn row once another turn stands for its conversation-hour (`FindingEvidenceRepository#remove`). It replaced `behavior_finding.exemplar_trace_id` — literally one trace per finding — which is why a rate shift's witnesses had to live inside a JSON blob and a conformance rule's ranked violations inside another. **Deliberately no FK into `trace`/`span`/`session`**: a NO ACTION FK would block retention from ageing out substrate referenced by a CLOSED finding, and v2's own dependent-table pattern is loose project-scoped producer columns. The pin lives in the retention predicate instead, scoped to LIVE findings and unresolved cases. **The writer does not cap.** `record` writes the whole list it is given, because `member` and `baseline` promise enumeration (a declared `baseline` sample is drawn before the call); a classifier filing `witness` rows, which promise none, caps its own through `recordUpTo` (Secret Leak and Malformed Output keep 50 per finding), so a cause that keeps firing does not pin an ever-growing slice of retention. Frustration caps neither side, because its witnesses are a rate's numerator: like Tool Error it writes one row per trial its rate counted as `member`, a turn row naming its session for each conversation-hour (the last scored turn of a calm one, the first flagged turn of a frustrated one), and each frustrated one's row again as `witness`. Its findings filed before `0053` held `session` rows; `0053` converted the open ones in place and left the closed ones as they were. `ux_finding_evidence_ref` makes a repeated reference a no-op, which is what lets the tool-error recompute write its evidence on every pass. `ix_finding_evidence_project_created (project_id, created_at, id)` (`0059`, built `CONCURRENTLY`) serves the Users view's hourly hit sweep, which reads a project's evidence from its watermark on. |

> `workflow_key` (a `behavior_baseline_event` column, and a member of a finding's `payload`) is
> always `__global__`.

> A detection is a row in its classifier's OWN table (migration `0088`). The detection tables' column
> vocabulary is stitched for the query API and the events feed
> by **`DetectionTableRegistry`** (`backend/shared`), building the identical `UNION ALL` shape at
> QUERY TIME from whatever `DetectionTable` beans are registered on the running classpath, rather than
> by a fixed database view. Five open tables (a module outside this tree can register more):
> `secret_leak_detection`, `malformed_output_detection`, `groundedness_detection` and
> `user_classifier_detection` at span grain (unique on `(project_id, classifier_id,
> subject_trace_id, subject_span_id)`), and `frustration_detection` at trace grain per call site (unique on `(project_id, classifier_id,
> subject_trace_id, COALESCE(evidence->>'call_site_id', ''))` since `0030`, because a turn is a trace and
> each call site in it is judged on its own). Each `DetectionTable` carries two flags: `shownInTraceViews` (the trace and session views mark and filter by its rows, and the classifier's view says `shown_in_trace_views`) and `clearable` (it has `cleared_at`, and a cleared row is not a flag; `DetectionTableSchemaCheck` refuses boot, naming the table, when a clearable table lacks the column). `OpenDetectionTables` registers `frustration_detection` as both, `secret_leak_detection` as shown, and the other open tables as neither. Each mark carries its table's grain, so Conversation draws a trace-grain flag on the person's message and a span-grain flag on what that span said. The subject ids are producer-keyed loose pointers, never FKs;
> `created_at` is `timestamptz`; a NULL `confidence` means HIGH. `frustration_detection` is created by
> the open changelog (`0016`, `IF NOT EXISTS` over the paid overlay's copy) with a nullable
> `subject_span_id`, `subject_session_id` holding the flagged trace's `session_id` (`0034`; rows written
> before it hold a thread id, match no session and stop nothing), the call site in `evidence.call_site_id`, one row per flagged turn, and `cleared_at` (a
> human clear of the session's flag, NULL while it stands) read through the partial index
> `ix_frustration_detection_uncleared` `(project_id, classifier_id, subject_session_id,
> COALESCE(evidence->>'call_site_id', ''), subject_started_at) WHERE cleared_at IS NULL`: the sweep stops
> sending a session's turns, a session being a conversation on one call site, while it has an uncleared
> row. The trace and session views read the uncleared rows by `subject_trace_id` through
> `TraceDetectionRepository` (substrate), probing the unique index from the project's `classifier` rows.
> The only writer of `cleared_at` is a `false_alarm` resolve of a frustration case
> (`FrustrationSessionClearer`), which clears every session a witness row names on any of the
> case's findings, on that finding's call site, which is every frustrated conversation-hour of the spell,
> each witness row naming its session. The open
> `OpenDetectionTables` registers it, and `0022` emptied it of the encoder scorer's rows and turned off
> every existing built-in `frustration` row in `classifier` (it seeds disabled). **Migration `0012` adds
> `subject_started_at` (nullable `timestamptz`)** alongside `created_at`: the latter is when the
> classifier CHECKED the span (run time — metering, alert digests and retention keep reading it, since
> event time would let a backfill dodge billing, miss the digest window it ran through, or get deleted
> the moment it's written); the former is when the span (or, with no span, the trace) it judged
> actually RAN (event time). The writer fills it from the span or trace it references, and it is NULL
> only for a row whose span and trace have both since aged out of retention. The Classifiers page, the
> `classifier_events` query dataset, the daily volume chart, and each per-span classifier's own arming
> gate all read this clock, so a backfill charts, pages and arms on the days its traffic actually ran
> rather than the day the sweep happened to check it.
>
> **The maintenance contract moved from a view changeset to a bean.** A new per-classifier detection
> table means the table itself (owned by whichever module's Liquibase changelog creates it) AND one
> `@Bean DetectionTable(yourKind, yourTable, Grain)` registered somewhere on the classpath — see
> [`classifier-extension-interface.md`](classifier-extension-interface.md) §2/§8. A table with no registered `DetectionTable`
> is invisible to the events feed, the `classifier_events` query dataset and metering, exactly as a
> table missing an arm from the old view was; a `DetectionTable` registered for a table that does NOT
> exist fails BOOT loudly instead (`DetectionTableSchemaCheck`), which the old view could not do — a
> view referencing a dropped table failed at query time, not at boot. The classifier KEY (not the
> detection tables' `classifier_id` row-id column) is still what `DetectionTableRegistry#unionSql()`'s
> `classifier_id` output column holds, preserving the wire vocabulary `signal_event_v` established.
>
> **This history starts at the cutover.** Detections used to be `verdict` rows with
> `source='automatic'`; migration `0089` deleted every one of them with per-key counts logged and
> copied nothing (plan §1, start fresh). The findings those detections rolled up into, and their
> evidence, live in `finding`/`finding_evidence` and are untouched. `signal_trend_rollup` was dropped
> in the same migration.
>
> **A classifier's own arming replaces the threshold `alert_rule`.** N detections in window W open or
> refresh a `finding` (`subject_kind='classifier'`, `subject_id` = the classifier row's id) with the
> flagged spans as `role='member'` evidence, in the classifier's sweep. The configured numbers were
> translated onto `classifier.config_json.arming` by `0089` and the rules disabled, not deleted.
>
> Classifier sweep work rides `job` rows with `kind='classifier'` (`'signal'` until `0093`, which
> migrated the rows, the CHECK, the payload's own `signal_id` key and `ux_job_signal` together).

#### Metric drift (window-grain, per bucket × measure)

Windowed distribution drift on duration and cost. Signal-slice convention throughout — `text` ids,
ISO-8601 `text` timestamps.

| Table | Purpose |
|---|---|
| `metric_baseline` | One window state per `(project, classifier, measure, bucket_kind, bucket_key)` — `ux_metric_baseline_scope`. It used to carry an `environment_id`, wrapped in a `COALESCE(..., '')` because NULL is distinct from itself in a unique index; `0016` dropped the column and recreated the index without the wrapper. Rows that collided under the narrower key were **deleted rather than merged**: a baseline is a population statistic (see `MetricBaselineRow`), and two populations do not add. `measure` ∈ `turn_duration`/`tool_duration`/`cost`/`tok_input`/`tok_output`/`tok_cache_read`/`tok_cache_write` and `bucket_kind` ∈ `call_site`/`tool` are **persisted strings, never renamed**. The bucket is the trace's call site (or an `ActionSymbol` `kind:name` for tools) and deliberately **excludes model and project version**: anything you want to detect a change in must not be in the key, or a silent reroute to a model costing 30× more redefines normal and the detector goes quiet through the exact event it exists to catch. `state` ∈ `learning`/`armed`; a thin bucket stays `learning` and keeps accumulating rather than being skipped, so a rare tool is watched on a slower clock. Two references over `log(value)`, because one is insufficient in one direction each: `pinned_sketch_json` (pinned after the last deploy, with `pinned_at`/`pinned_by_version_id`) catches cumulative creep but screams forever once something legitimately changed, and `control_json` (0056) catches sudden breaks but never notices a slow boil. `current_sketch_json` is what both are compared against. `control_json` is the **rolling control**: one slot per UTC EVENT day over 21 days, each an exact merge of the windows that closed in it, weighted `2^(-age/7)` per sample — age measured back from the judged window's own event day, never wall-clock now [R11] — and reported to the detector at Kish's effective sample size. Retention is anchored on the newest day the ring holds rather than on wall-clock now, so an out-of-order import can never evict a day more recent than the one it is importing; a live install's event clock and wall clock stay within seconds of each other, so this only shows up on a backfill or a history import. It replaced `prev_sketch_json` — one arbitrary closed window was as noisy as the window it judged, took whatever shape the clock gave it, and forgot a step change immediately since the next window's previous IS the new level. The days a **confirmed** regression ran through are excluded from it, decided on every read rather than when the day was folded, so a Layer-2 verdict landing hours after the window closed acts retroactively and the shift under investigation never becomes the bar it is judged against. Each day slot also keeps up to 100 refs (`r`) of the rows it folded, sampled rank-even and shared in proportion to each window's sample count, and a finding against the control writes a spread sample of the used days' refs as `baseline`, once, declared under `control.baseline`. `prev_sketch_json` and `prev_workload_json` were dropped by `0092`, having been unwritten since `0056`. The pinned slot and each control day carry two sidecar blobs beside the sketch, moving in lockstep. `*_workload_json` is what the **user** asked for over the same samples (prompt size, message length, thread depth), never what the agent chose to do — an agent decomposing "what's my balance" into eleven tool calls IS the bug, so span count is neither a key nor a covariate. `*_tokens_json` (0043) is what a **cost** window's dollars were made of — the four token buckets and the cache-read share — and it is a separate blob precisely because the workload one is the ask and output tokens are the answer; folding them together would break the flat-inputs-beside-moved-outputs argument in the one block that exists to make it. It is null on every duration baseline. All of them are persisted rather than recomputed because a reference window is history: by the time a finding is written, the traffic the pinned sketch summarizes is weeks past and no query can re-derive what its input, or its cache-read share, looked like then. |
| `behavior_baseline_event` | The **baseline changelog** — append-only. The only event written now is `baseline_repinned`, when a human presses *Legitimate — absorb* on a metric-drift finding and moves that baseline's reference onto the current level. Scoped by `profile_id` or `baseline_id`, exactly one set, mirroring `finding`'s typed subject. This is the disclosure half of the boiling-frog problem: an online learner cannot be stopped from absorbing drift, but every absorption can be recorded — and a re-pin, the one absorption a person deliberately chose, is the one that most needs to still be readable a quarter later. |
| `frustration_assessment` | One row per user turn the Frustration classifier sent to its decision model, flagged or not (`0017`): trace, span, `conversation_id` (the trace's `session_id`, `0034`), the scored span's `call_site_id`, `turn_started_at` (the trace's start), `frustrated` (score above the threshold when scored), `scorer_version` (a hash of the question, its instruction, the threshold and the conversation key), provider, the model the provider echoed, the exact `request` (state and questions) and `response` bodies as jsonb, input tokens, the booked `cost_usd` and `latency_ms`. Unique on `(project_id, classifier_id, trace_id, COALESCE(call_site_id, ''), scorer_version)` (`0030`), so a re-sent page writes each turn of each call site once and a changed question writes new rows beside the old. No per-probability columns: the answer lives whole in `response`. A fact table: the scorer inserts, nothing updates a row except retention, which nulls `request` when the turn ages past the traces TTL (same pin as `span_payload`), and every reader lists columns rather than selecting `*`. Joins the substrate by key and never edits it. |
| `frustration_state` | The Frustration rate test's CUSUM state, one row per `(project, call_site_id)` (`0018`). Columns match `malformed_output_state` one for one, key apart, because `ToolErrorStateRepository` reads and writes both. `baseline_calls`/`baseline_failures` hold the learned reference in conversation-hours and frustrated ones (judged from 100, learning until 1,000, then frozen). The replay rebuilds the accumulator every pass from `frustration_assessment` grouped by `(conversation_id, call_site_id, UTC hour of turn_started_at)` (a conversation-hour is a trial, failing when a turn in it was flagged and that turn's own `frustration_detection` on the call site is uncleared); the row keeps the reference, the last accumulator for the Tuning view, and `reset_*`. A reset (a resolve, or `tuning changed` when `state_epoch` no longer matches the scorer version and dials) clears the reference too, and the replay skips every hour before `reset_at`. `0051` cleared every row's reference, watermark and accumulator, because they were learned before labels settled, and set `learn_before` to the onset of the call site's open finding, if it has one. `0053` cleared every row again, with `learned_through`, for the trial change, and re-fenced `learn_before` the same way; with no reference left, the first sweep's retune takes the new epoch and keeps `learn_before` and `reset_at`. Its own table so no other classifier's ruling can touch it. |
| `groundedness_assessment` | One row per answer the Groundedness model scored, flagged or not (`0025`): trace, span, session, the span's `call_site_id` (`''` when unattributed), `unsupported` (the strongest sentence's P(unsupported)), `flagged` (at or above the one threshold), `scorer_version` (a hash of the model revision, the threshold and the input layout), `observation_started_at` (the span's start, the clock the replay buckets on) and `scored_at`. Unique on `(project_id, classifier_id, subject_trace_id, subject_span_id, scorer_version)`, so a rewound sweep counts each answer once. Answers the detector skips write nothing: they are not trials. Insert only. `groundedness_detection` holds the flagged answers' sentences; this table is the denominator it cannot give, and its newest `scored_at` is the "No scores since" time. |
| `groundedness_state` | The Groundedness rate test's CUSUM state, one row per `(project, call_site_id)` (`0025`). Columns match `frustration_state` one for one, because `ToolErrorStateRepository` reads and writes both. A trace is one trial on its call site, bucketed in the UTC hour its first scored answer started, and fails when any of its flagged answers still has an uncleared `groundedness_detection` (`cleared_at` is set when a person resolves the case as a false alarm). The engine judges from 200 traces and folds whole buckets into `baseline_calls`/`baseline_failures` until 1,000, then freezes the reference. `0051` cleared the reference as it did `frustration_state`'s, and for the same reason. |
| `malformed_output_state` | Malformed Output's CUSUM state, one row per `(project, call_site_id)` (`0004`). The same accumulator `tool_error_state` carries per tool, because Malformed Output replays each call site's hourly checked/failed tallies through tool_error's engine (`ToolErrorTrend` over `ToolErrorDetector`); columns match `tool_error_state` apart from the key, since `ToolErrorStateRepository` reads and writes both. Its own table so the tool-error sweep never loads a call site as a tool. Unlike tool_error it rebuilds the accumulator every pass against the frozen reference instead of resuming from `watermark_bucket`: a backfill or a schema-triggered rewind re-checks hours already tallied, and a resume would keep the first, partial count of each. The `pending_pin_*`/`reset_*` columns have no writer yet. All four rate state tables carry `learned_through` and `learn_before` (`0051`). `learned_through` is the newest hour folded into the reference: an hour joins it only once it has settled, so it can lag the watermark, and a null reads as `watermark_bucket`. `learn_before` is a learning fence: an hour that ends after it (the hour holding the onset included) is judged but never learned. A sweep never writes it, and `resetAndRelearn` clears it. |
| `tool_error_reference` | The **accepted failure rate** for one tool, written only when a human presses *Legitimate — absorb* on a `rate_shift` finding (migration `0050`). One row per `(project, tool_key)`. This is the tool-error classifier's **only** stored state, and it exists because absorbing had nowhere to be recorded: the detector recomputes the whole replay from an hourly aggregate on every sweep pass, so closing the finding alone accomplished nothing — the next pass re-learned the same reference off the same leading buckets and wrote the finding straight back within minutes. `calls`/`failures` are the counts the human accepted, which is exactly the shape `ToolErrorDetector.baselineRate` already consumes (Jeffreys-smoothed), so the detector needs no new arithmetic. `accepted_at` is load-bearing beyond provenance: `ToolErrorTrend.replay` resumes from the bucket after it, or the evidence behind the absorbed spell would be re-accumulated against the reference that replaced it and the tool would re-alarm on the history a person just accepted. It is a **reference, not a suppression** — a tool accepted at 8% still alarms at 30% — which is why it is the rate's analogue of `metric_baseline`'s re-pin. It holds counts, never a cursor or watermark, so §5's double-count guarantee is untouched: the replay is still idempotent. |

> **Two clocks, deliberately.** `current_opened_at` / `last_event_at` are EVENT time
> (`COALESCE(started_at, created_at)`), because a backfill lands a whole corpus in one ingest burst and
> a window cut on ingest time would swallow a month of traffic and compare it against nothing.
> `counted_through_at` / `counted_through_id` are the INGEST `(created_at, id)` keyset, which is the
> monotonic gap-free clock. Do not collapse them.

> **Why the watermark is on this row.** `current_count` is a running sum and the sweep's cursor lives on
> the `job` row, which has a different lifetime: clearing a stuck queue restarts the sweep from a null
> cursor and re-folds samples the baseline already holds. It is **not** reset on window close — `current_count` is per window, the
> watermark is per row, and resetting it would re-admit the tail of the closed window into the new one.

> Metric-drift sweeps ride the ordinary `job` `kind='classifier'` row of their classifier; there is no new job
> kind and no new scheduler. Findings reuse `finding` (one row per **cause**, not per firing)
> rather than getting a table of their own — same columns, `cause_kind='distribution_shift'`, scoped by
> `baseline_id` instead of `profile_id`. The correction loop branches on that cause: *Legitimate — absorb*
> moves `pinned_sketch_json` onto the closed window and appends a `baseline_repinned` changelog row;
> *Real deviation* leaves the reference **exactly** where it was, because a reference that absorbed a
> confirmed regression would make the next window compare a broken system against its broken self.

### Git integration / Change-history
| Table | Purpose |
|---|---|
| `git_integration` | Per-project git provider binding. Whether Tessary can write to the repository is not stored: `GitIntegrationService.writeAccess` asks the provider on each read (a GitHub App's installation permissions, or a personal access token's push permission on the repo), and the answer reaches the API as `can_write` and `write_reason`. A personal access token is one credential: the clone and the pull request both use it. A GitHub App has two tokens, a full one for `contents` and `pull_requests` writes that only the backend uses, and one minted with `{"permissions":{"contents":"read"}}` that `GitCloneUrls` hands to every sandbox clone, cached apart from the first. |
| `project_version` | A lazily-materialized project version keyed by commit SHA. |

> **The observer's own tables are gone.** `0016` dropped `observer_alert`, `diff_classification`,
> `risk_stat` and `org_observer_settings` with the git observer and the change-history risk model.
> `git_integration` survives because the RCA and fix lanes still check the repo out, and the fix step writes to it. Rebuilding the
> risk forecast on classifier detections is future work.

### Cases (Triage)
| Table | Purpose |
|---|---|
| `eval_case` | One detection that crossed its detector's bar, in the one shape that reaches a human. Cause-neutral: `detector` ∈ behavior_drift/classifier/metric_drift/tool_error/**sop_conformance** (`0063`, narrowed by `0016`) is the only field that says what noticed. Identity is `(project, detector, subject_kind, subject_id, metric)`; `ux_eval_case_live` enforces one non-resolved case per key. `finding_id` (`0085`, replacing `source_ref`) is a real FK to `finding` with **ON DELETE RESTRICT** — a case is what a human is looking at, so deleting the finding under it would leave a triage row that can no longer say what it is about, and the delete fails instead. It is what the case page reads its ruling, citations and exemplars from, in ONE lookup: the old column branched on `detector` to decide which finding table to ask, and asking the wrong one returned nothing silently. A forward CHECK (`ck_eval_case_finding_forward`) is `finding_id IS NOT NULL OR state = 'resolved'` since `0095`: a LIVE case points at a finding, and a resolved one may not. It carried two escape arms before that — a detector list (`grader_degradation`/`classifier`, whose spells were computed rather than stored) and `opened_at < '2026-08-13T00:00:00Z'` — which `0089`/`0090` could not remove, because retiring a source *force-resolves* its live cases, and that sets `state` without backfilling `finding_id` while the CHECK had no state arm. `0095` gave it one, after force-resolving every remaining finding-less live case (no stub findings — `0086` refused that in as many words). `eval_case_detector_check` narrowed with it, to exactly the detectors `CaseRow.Detector` declares — six then, five since `0016`, seven since `0007`, eight since `0019` (open numbering): `behavior_drift`/`classifier`/`metric_drift`/`tool_error`/`sop_conformance`/**`secret_leak`**/**`malformed_output`**/**`frustration`**. `grader_degradation` left when grading was removed; `0016` deletes its surviving cases (and their `eval_case_event` rows) before re-adding the CHECK, because no detector remains that could re-assert or close one. `0089` had added `secret_leak`/`malformed_output`/`groundedness`/`frustration`/`regex` as detectors and `0016` folded all five back under `classifier`, every per-span case filing generically. `0007` reopens exactly two of the five under their own names — `SecretLeakCaseSource` and `RateCaseSource` — because a generic `classifier` case can't carry what their own finding pages need: a high-confidence secret leak opens with no triage gate at all, and never recovers on its own: its source lists every live high-confidence finding with no recency window or cap, since a credential that stopped leaking still needs rotating, and resolving the case resolves the finding (`0009` backfills the `confidence` its finding now records), and a malformed-output case wants its own subject (`call_site`) and measured rate rather than the classifier row. `groundedness`/`regex` stay under `classifier`; nothing about them needed that. `0019` reopens `frustration` under its own name for `RateCaseSource`: a call site whose share of frustrated conversations rose above its learned rate (subject `call_site`, measure `frustration_rate`), opened with no triage gate, since each spell's finding is ruled positive when `FrustrationRateService` files it. `resolution` ∈ recovered/human/**absorbed** (`0052`) — `absorbed` means the detector's reference moved to include the shift, so the same level will not open a second case, which `human` does not. **`0011` drops `finding_id`** (and `ck_eval_case_finding_forward`/`ix_eval_case_finding_live` with it): a case's findings are read through the reverse pointer, `finding.case_id`, instead of a forward one the case row carried and had to keep in step on every refresh. `locked_at` is legacy. Pressing Run RCA used to set it, so the cause's next positive opened a NEW case rather than joining one an agent was mid-analysis on. Nothing sets it any more: a case stays live after RCA, and `rca_report.finding_ids` records what each report read. The column and `ux_eval_case_live`, which stays `state <> 'resolved' AND locked_at IS NULL`, remain so a case locked before the change stays frozen (it takes no new findings, and a key may have any number of such cases beside its one live case). There is no data migration, and `CaseView.locked_at` still reaches the wire for those cases. `disposition` (`0020`, nullable, CHECK `fixed`/`false_alarm`) is what a person said a resolved frustration case was, and is refused on any other detector's case. Either value restarts the call site's `frustration_state` and clears its learned reference (`resetAndRelearn`); `false_alarm` also sets `cleared_at` on the `frustration_detection` rows of every conversation the case cites. Both land in the resolve's transaction, before the case's findings close, and the `resolved` trail line carries `{disposition, conversations_cleared}` in its `detail`. A frustration case resolved with no disposition restarts the call site and clears nothing. `0036` removed Mute: `state` is `open` or `resolved`, `muted_at`/`muted_by` are dropped, every muted case went back to open, and `ck_eval_case_resolution_reason` is dropped so a human close may carry no reason. The case page sends no `disposition`; the API still takes one. |
| `eval_case_event` | The activity trail. `kind` ∈ opened/reopened/escalated/rca_requested/rca_completed/recovered/resolved/muted/unmuted/absorbed/**recurred** (`0052`, `0011`)/**fix_pr_opened**/**fix_pr_updated** (`0056`). `rca_requested` is written once per new RCA job, whoever asked (a person, or the automatic trigger, whose line says so). `muted` and `unmuted` are history only since `0036`, which removed Mute and returned every muted case to open with an `unmuted` line. `reopened` and `recovered` are history only since `0011`: nothing writes either any more (no periodic sweep to notice a recovery, and a closed case is final), but old rows keep them so an old trail still reads. `recurred` is `0011`'s replacement for the live half of `reopened` — a second finding joining a still-open case, not a resolved one coming back. Written in the same transaction as the state change it describes — a case with no trail entry is one a reader cannot account for. |
| `rca_report` | One immutable RCA run about one finding: the subject, window and value columns are a snapshot taken at the press, and `verdict`, `summary`, `ruled_out`, `causes`, `detailed_report`, `repo_available` and `coverage` are stamped once at completion. A current report has verdict `causes_identified` or `no_cause_found`; each cause (jsonb) carries `title`, `confidence` (`high` or `medium`), `change` (`change` or `standing`), `type`, `what_changed`, `how_it_caused_this`, `next_step`, `attribution`, `evidence_trace_ids`, `evidence_session_ids`, `affected_count` and `affected_of`, high first. `affected_count` is held between the flagged rows the cause cites and the flagged total, which `affected_of` stores; a cause that cites no flagged row is dropped. `coverage` (`0052`, jsonb) holds `read` (one `role` and `count` per role, each count held to what the detector recorded) and `how_chosen`. Reports and causes from before them read `coverage` and `affected_of` as null. `ruled_out` holds one entry per candidate the analysis ruled out, with the sentence in `question` and no `detail`. Reports written before the one-prompt design keep their stored shape and still read: the verdicts `behavior_change`/`traffic_shift`/`model_change`/`definition_change`/`inconclusive`, causes with no `change` (a `low` cause, `attribution.kind`), and checklist entries in `ruled_out` with a `detail`. `hypotheses` is no longer written: a metric report from before the cause shape was shared stored its causes there, and `RcaDtos.causesOf` maps it at read time. `finding_ids` (`0054`, jsonb) is the case's finding ids at the moment a worker claimed the job, so a window that joins the live case afterward reads as unread; a report with it NULL counts as having read every finding of its case created before the report. `CaseService.detail` shows the newest report for the case, not for its latest finding, and `windows_since_rca` counts the findings the newest finished report did not read. `report_kind` (`0021`, NOT NULL) is still set from the classifier, or is `owned_causes` (`0040`) when a `FindingAdapter` owns the finding, and only steers the case page's links to sessions or answers. |
| `fix_pr` | One pull request the fix step opened, as Tessary last read it (`0056`): `branch` (`tessary/fix-<case>-<epoch seconds>`), `pr_number`, `pr_url`, `state` ∈ open/merged/closed (closed means without a merge), `head_sha`, `causes` (jsonb, the cause keys `type:path` it addresses so far) and the open and update times. `ux_fix_pr_open_case` allows one open pull request per case. `GithubPrDestination.start` reads the open pull request from the provider before each fix run and marks it `merged` or `closed` through `FixPrRepository.markState`; nothing listens for webhooks. A closed row keeps its `causes`, which later runs on the case leave out, so a rejected fix is not proposed again. Deleted with its case. |
| `fix_run` | One fix step, and its own queue (`0056`): `status` ∈ queued/running/done/failed, and `outcome` (set exactly when done, by `ck_fix_run_outcome`) ∈ pr_opened/commit_added/no_change/no_fix/skipped. `reason` is a snake_case code, never model text: a gate (`fix_pr_off` when the capability was turned off between queue and claim, `no_repo`, `read_only`, `no_frontier_model`, `no_fixable_cause`, `declined`), or why the agent made no change (`agent_declined`, `check_failed`, `empty_patch`, `patch_over_limit`, `patch_refused`), or `interrupted`. `note` is the agent's own sentence, `checks` is `[{command, result, note}]` as it reported them, `causes` the keys the run was given, `patch_files` the count it wrote. `rca_report_id` is UNIQUE, so one run per report; `ux_fix_run_running_case` allows one running run per case, so two never write one branch at once. `FixTrigger` creates the row after every finished RCA when `fix_pr_enabled` is on: queued when the gates hold, done and skipped with the missing gate as `reason` when not. `FixWorker` claims queued rows and opens an `agent_run` on lane `fix`. Cost books to `llm_call` under subject `("fix_run", id)`. |

### Alerts (consolidated)
| Table | Purpose |
|---|---|
| `alert_rule` | The ONE unified alert config: `rule_type` ∈ threshold/digest/brief/**case_opened**/anomaly/trace/log/exception. Threshold/anomaly are per-classifier (`classifier_id`, `basis`, `threshold`, `window_seconds`); digest/brief are per-project scheduled roll-ups (`digest_cron`/`brief_cron`); `case_opened` is one per project and carries cadence + quiet hours in `attributes` (`AlertPolicy`) with `last_evaluated_at` as its anchor. `enabled` + `snoozed_until` are the two suppression controls. **`threshold` is a retired rule type with live history**: `0089` translated every threshold rule's parameters onto its classifier's `config_json.arming` and then **disabled** the rules rather than deleting them (parameters logged, rules still inspectable), because a raw-detection-volume notification is exactly the door the pipeline closed — the per-span classifiers file findings now, and `case_opened` is the only path from a classifier to a human. `anomaly`, `trace`, `log` and `exception` are schema-only: nothing creates or evaluates them. The digest/brief activity roll-up reads `DetectionTableRegistry`'s query-time union. |
| `alert_channel` | A delivery target: `kind` ∈ slack/webhook/sentry/linear/pagerduty; `config_enc` SecretBox-sealed. |
| `alert_event` | A fired alert: a **real** `alert_rule_id` FK. Two idempotency keys, as partial uniques (`0053`): `(alert_rule_id, window_start)` where `case_id IS NULL` (window-shaped rules) and `(alert_rule_id, case_id)` otherwise — a case-opened rule fires once per case, and two cases opening in the same second share a `window_start`. |
| `alert_delivery_attempt` | One outbound send per `(event, channel)`; at-most-once guard on `(alert_event_id, channel_id)`. |

### Metric rollups
| Table | Purpose |
|---|---|
| `metric_rollup` | One aggregated **metric** per `(org, project, metric, bucket_start, granularity)`: an open `metric` vocabulary, a NUMERIC `value` (so a fractional metric — cost, latency — is representable) and a `granularity`. Billing reads from it. `0016` dropped `environment_id` from the key and SUM-merged the rows that collided, because a metric summed over environments is the same metric summed over one scope. The metered units (`UsageUnit`) are `ingested_spans`, `ingested_traces` (the billable one, on `trace.created_at`) and `l1_evals`. |
| `llm_call` | One row per LLM call the **platform** made for a project: the `lane` (`ModelLane` wire value, plus `observer` on historical rows and `playground` for a prompt-playground run, funding `byo`, subject kind `prompt_version` when the run named one), model, `funding` (`platform`/`byo`), the four token buckets kept apart (`input`/`output`/`cache_read`/`cache_write`, summed into a GENERATED `total_tokens`), and cost. A sandbox-run row carries the cost OpenCode reported from models.dev rates and no `price_book_version`; a decision call carries OpenRouter's reported cost (no version) on OpenRouter, or the book's price (with its version) on TypeSafe direct. **This is the ledger that survived the eval-half removal intact** — it is written at the call, not derived from a verdict, so removing grading did not touch it. |

> Usage-rollup work rides `job` rows with `kind='usage_rollup'`.

### Operational envelope (governance)
| Table | Purpose |
|---|---|
| `metric_dashboard` | One Metrics dashboard of a project (`0047`): `name` (unique per project, `ux_metric_dashboard_name`), `description`, and `definition`, a jsonb document at version 1 that holds every widget inline with its saved query and its grid placement. A dashboard is read and written whole, so there is no widget table and no widget is shared between dashboards. The service validates every write against the metrics catalog, and the strict Jackson mapper refuses a stored field it does not know, which is the version gate. The built-in `default` dashboard is a Java constant (`metrics/dashboard/DefaultDashboard`), never a row. Deleted with its project (`ON DELETE CASCADE`). See [metrics.md](../concepts/metrics.md). |
| `retention_policy` | Per-class TTLs: `data_class` (traces/detections — `0016` narrowed the CHECK when the verdict class lost its table, `0017` narrowed it again when the embeddings class lost its), `ttl_days`, `cold_after_days`. **Enforced hourly by `RetentionSweeper`**, overriding the `tessary.retention.*` platform defaults (90 days each); `ttl_days = 0` keeps forever. |

> **Sampling is gone.** `0016` dropped `sampling_policy` with `SamplingGate` and `tessary.ingest.sampling.*`. Every span a producer sends is ingested; a customer who wants less sends less.

### Prompt library

| Table | Purpose |
|---|---|
| `prompt` | A managed prompt (`0057`): a name per project (`ux_prompt_project_name`; a `/` in the name makes folders, and `ck_prompt_name` backs the Java name rule, allowing whitespace inside a name and refusing it at either edge), a `type` of `text` or `chat` fixed at creation, `tags` (a jsonb array), and `last_version`, the highest version number ever handed out, which only grows. `updated_at` moves on every version, label and tag write, which is what the public list's `fromUpdatedAt` and `toUpdatedAt` filter on. Every version and label write takes `SELECT ... FOR UPDATE` on this row first, so writes to one prompt queue. Cascades from `project`. |
| `prompt_version` | One immutable numbered version: `version` is positive and unique per prompt, and the next one is `prompt.last_version + 1` taken under the prompt lock, so a deleted number is never reused. `body` is a JSON string for text and an array of messages and placeholders for chat, `config` a jsonb object, `commit_message` at most 500 characters, `created_via` `ui` or `api`. There is no version cap. `latest` is neither a column nor a label row: it is the highest version, derived on every read, so deleting the top version moves it with no write. |
| `prompt_label` | A deployment label pointing at one version: primary key `(prompt_id, label)`, so a label names one version at a time and moving it is an upsert. `ck_prompt_label_name` holds the label rule and refuses `latest`. Deleting a version deletes its labels with it. `production` is the label a read with neither version nor label resolves. |

### End users (Users view)

`0059` adds fifteen tables that keep the Users view's facts after the traces age out. Every table has
`project_id text NOT NULL REFERENCES project(id) ON DELETE CASCADE` and no other FK: a day is replaced whole, and the
horizon sweep and an erasure delete by key, so no table waits on another. A user ID is stored as `user_key`
(`bytea`, 16 bytes): the first 16 bytes of HMAC-SHA-256 over the trimmed ID, keyed by the project's salt. A trace with
no user ID counts under the all-zero key. The readable text is only in `end_user.id_text`. A day is a UTC day number,
`floor(epoch seconds / 86400)`, stored as `integer`. A route is one (trace name, call site) pair and a version one
`project_version_id`, each numbered per project in `end_user_route` and `end_user_version`; a NULL trace name or
version is a route or version of its own (`UNIQUE NULLS NOT DISTINCT`). The project purge deletes `end_user_day`,
`end_user_day_null`, `end_user_hit`, `end_user_issue_hit`, `end_user_alias_edge`, `end_user_erased` and `end_user` in
batches, because they grow with traffic or hold a user key; the other eight leave by cascade.

| Table | Key | Columns |
|---|---|---|
| `end_user_project` | `project_id` | `salt` (`bytea`, 32 random bytes, made on first use), `history_start_day` (`t0`, the earliest day folded with traces; a later fold of an older day lowers it), `hits_watermark`, `fold_created_watermark`, `fold_rollup_watermark` (`timestamptz`), `page_state_memory` (jsonb array, the last two page states), `created_at`, `updated_at` |
| `end_user_route` | `(project_id, route_no)` | `trace_name` (nullable), `call_site_id` (`__unattributed__` for none), `route_class` (`A`/`A2`/`S`/`M`/`B`/`C`, NULL before the first learn; each learn classes the routes with traces in its 28 days, and also every unclassed route with day rows in the judge window, from that route's live traces of the window), `class_since_day`, `statistics` (jsonb object), `near_cut`; unique `(project_id, trace_name, call_site_id)` |
| `end_user_day` | `(project_id, user_key, day, route_no, version_no)` | `traces`, `session_hashes` (`integer[]`, the 32 smallest), `hour_mask` (`integer`, 24 bits), `slot_mask` (`bit(96)`, 15-minute slots), `job_keys` (`bigint[]`, at most 32 crc32 values of `input_preview` joined with the slot), `traces_with_input`, `traces_with_parent`. Index `ix_end_user_day_project_day (project_id, day)` for day replacement and the horizon sweep |
| `end_user_day_null` | `(project_id, day, route_no, version_no)` | `traces` (every trace), `traces_no_user_id` |
| `end_user_version` | `(project_id, version_no)` | `project_version_id` (nullable), `first_trace_day`, which stands for the deploy day, because `project_version` has no deploy time |
| `end_user_alias_edge` | `(project_id, from_key, to_key, via, day)` | `via` is `session` or `thread`: one in which `from_key`'s last trace is before `to_key`'s first. Index `ix_end_user_alias_edge_project_day (project_id, day)` for day replacement, the horizon sweep and the judge load |
| `end_user_hit` | `(project_id, finding_id, role, user_key, day, route_no)` | `refs` (above 0), `source` (`evidence` or `detection`), `session_routes` (jsonb array, set exactly when `route_no` is 0). `role` is the evidence role; every role is kept and the detector's hit rule picks the hit roles when read. Route 0 holds refs to a session only, resolved to the session's user ID and last trace day; `session_routes` then has one entry per session merged into the row, `{refs, routes}`, where `routes` maps a route number to the session's live traces on it, with or without a user ID. The judge spreads each entry's refs over its routes for the reach. No session ID is stored. Indexes `ix_end_user_hit_project_key (project_id, user_key)` and `ix_end_user_hit_project_day (project_id, day)` for the horizon sweep |
| `end_user_hit_summary` | `(project_id, finding_id)` | `refs_total`, `refs_no_user_id`, `session_only_refs`, `complete`, `hit_rule`, `updated_at` |
| `end_user` | `(project_id, user_key)` | `id_text` (nullable; the horizon sweep clears it when the ID's last trace is gone), `shape_signature`, `cluster_hash` (`bytea`), `account_label`, `first_seen_day`, `last_seen_day`, `session_token_link` (true while every session seen with the ID holds an 8-character piece of the ID text, and while no session has been seen; each fold ANDs in its own day's, so it is never set back; no session ID is stored), and the judge's `state`, `substate`, `grade`, `p_stop`, `p_nominal` (`double precision`), `days_silent`, `set_aside_reason`, `stage` (`active`/`silent`/`stopped`, NULL for held and set-aside IDs), `updated_at`. Index `ix_end_user_stage_silent (project_id, stage, days_silent DESC, user_key)` for the ID list |
| `end_user_silence_event` | `(project_id, scope, start_day)` | `end_day`, `state`, `members` (a count), `i`, `i0`, `rho` |
| `end_user_snapshot` | `(project_id, day)` | `logic_version`, `page_state`, `page_state_reason`, `reason_numbers`, `banners`, `limits`, `trust`, `stage_counts`, `set_aside`, `stop_stage_state`, `stop_stage_numbers`, `calibration` (jsonb), `h`, `f` (`integer`), `created_at`. Codes and numbers only: the frontend words them. NULL means not computed. A banner is `{code, numbers, route_nos}`; the read turns `route_nos` into the routes' trace names, so no name is stored |
| `end_user_issue` | `(project_id, lineage_key)` | `day` (the snapshot day), `case_id`, `finding_ids` (`text[]`), `rank`, `user_ids_hit`, `compared`, `lost`, `low`, `high` (`double precision`), `verdict` (one of the 15 codes of `Verdict`), `shown`, `group_id`, `curve`, `diagnostics` (jsonb object, the record `IssueDiagnostics`: `stopped`, `expected`, `upper`, `h`, `late_hits`, `unmatched`, `t_vis`, `pop_high`, `first_evidence_day`, `estimated`, `accounts`, and `account_lines`, up to 3 of `{account, ids, hit, silent, silent_since_day}` with an account number, never ID or cluster text; a key is null where the verdict computed none) |
| `end_user_issue_hit` | `(project_id, lineage_key, user_key)` | `first_hit_day`, `in_estimate` (false for a late hit) |
| `end_user_fold_day` | `(project_id, day)` | `folded_at`, `traces`, `gap`, `outage` |
| `end_user_erased` | `(project_id, user_key)` | `erased_at`. The tombstone of an erased key: the fold, the hit rebuild and the judge's issue-hit write drop rows of a key listed here, so the traces still kept cannot bring it back. Holds the salted key only and is kept for good |

### Unified job queue
| Table | Purpose |
|---|---|
| `job` | Unified work queue by `kind` ∈ `classifier`/`pull`/`usage_rollup`/`rca`/`behavior_profile`/`triage`/`sop_compile`/`project_delete`/`end_users`/`end_user_hits`. `0059` added the last two: `end_user_hits` sweeps a project's new evidence once an hour (`dedupe_key` `<project>:<hour>`) and `end_users` runs the daily Users view stages for a closed UTC day (`<project>:<day>`); `ux_job_end_users` and `ux_job_end_user_hits` hold each key for good, so a done hour or day is never queued again. `0016` narrowed `job_kind_check` when `observer`, `synth`, `grader_run` and `dataset_run` lost their workers; `0017` narrowed it again when `embedding` lost its. Leased kinds share SKIP-LOCKED claim; `usage_rollup` has its own claim SQL. `page_retries` (`0015`) counts consecutive holds of the page past a classifier job's cursor: a page whose provider calls mostly failed is held and re-sent, then skipped after `tessary.frustration.page-retries`; any cursor move resets it. `hold_code` (`0048`) is the error code of a refusal only a person can clear (a key the provider rejects, a launcher older than the backend) on a triage job held for its re-check window; a Run triage press on a held job brings it forward and clears it. `lease_owner` on a triage job is set only while a worker runs it, so the finding page can tell a running run from one waiting out a retry or a hold. `queued_at` (`0050`) is when a triage or RCA job was last asked for: set on enqueue and when a press runs it again, never by a claim or a release, so a run that bounces off a full launcher keeps its queued clock; older rows read `created_at` instead. |
| `agent_run` | One triage, RCA or fix agent run (`0049`; `0055` added lane `fix`), opened by the worker that runs a `job` and closed with its `outcome` (`done`/`retrying`/`held`/`dead`/`failed`/`released`/`abandoned`) and the `stop_code` it stopped on, an error code such as `CLASSIFIER.TRIAGE_PROVIDER_REJECTED`. `subject_id` is the finding (lane `triage`) or the `rca_report` (lane `rca`); `job_id` has no FK, since job rows are deleted on their own. `attempt` is the job's attempt; an RCA job carries no count, so its runs count on from the job's earlier runs. `session_id` is the launcher session. `step_count` counts every step, stored or not. `note` is what the agent last said in its own words between tool calls: its newest whole sentence, at most 160 characters with markdown and token-shaped words removed, or `Writing the ruling` / `Writing the analysis` while it writes its answer; `note_ms` is when, from `started_at`. The runner writes it at most once a second, and the live line shows it when it is newer than the newest step. Opening a run prunes the subject's runs down to its newest one, so a subject holds at most the current run and the one before it. Deleted with its project, and emptied by the project purge ahead of `job`. |
| `agent_run_step` | One tool call of an `agent_run` in plain words (`0049`), keyed `(run_id, seq)`: `words` (done form, or `Could not ...`) and `doing` (the live line), each at most 200 characters, and `started_ms`/`ended_ms` from the run's `started_at`. At most 400 steps per run are stored. Raw tool input and output are never stored. Deleted with its run. |

> **Vector store — removed (`0017`).** `embedding_space` (the per-project space registry)
> and `embedding` (the vector rows themselves, `space_id` → `embedding_space` + a typed
> `subject_kind`/`subject_id` + a `vector(1536)` HNSW-indexed column) backed the durable
> embed-on-ingest lane, the centroid user-classifier, and global search's semantic leg. None of
> the open edition's surfaces read them any more, so both tables — and the `vector` extension
> itself — were dropped rather than left seeding an unused index.

## Notes & gotchas

- **Slug-id composite PKs.** Pipeline content tables key on `(project_id, id)` because producer slugs recur across projects; children often use soft TEXT refs (dotted edges on the diagram).
- **Substrate is timestamptz + jsonb.** `*Row` records keep ISO-8601 `String` + `::timestamptz` casts; ops/governance/alert/job tables stay TEXT.
- **Deferred:** substrate time-partitioning.
