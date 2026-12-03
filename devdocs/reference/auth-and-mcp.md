# Auth & MCP

How browser sessions, headless API keys, MCP tokens, and `POST /mcp` fit together. Imperative
rules for agents editing auth code live in
[`../../backend/AGENTS.md`](../../backend/AGENTS.md) § *Auth + tenancy*. Client setup for Claude
Code lives in [`../../claude-skill/evals-mcp/README.md`](../../claude-skill/evals-mcp/README.md).

## Surfaces

| Surface | Credential | Notes |
|---|---|---|
| Browser UI | WorkOS AuthKit (BYO) or built-in email/password (open-edition default, `PasswordAuthProvider`) → local AES-GCM sealed cookie (`tessary-session`) | Cookie preferred on `/api/**`; no JWKS on the hot path |
| Headless REST | `Authorization: Bearer` API key | Managed in Settings → API keys; scopes `write` / `query` / `admin` |
| MCP (`POST /mcp`) | Same bearer store; cookies ignored | Minted in Settings → MCP tokens (admin-scoped) or plugin device-link |
| Device-link | `/auth/link/start\|poll` + browser confirm | Bypasses cookie auth; the `device_code` is the credential until exchange |
| Actuator | `/actuator/health`, `/actuator/health/liveness`, `/actuator/health/readiness` | Exactly these three, so orchestrators can poll before anything holds a credential. Every other actuator path requires auth — health groups, the bare `/actuator` index, and anything added to `management.endpoints.web.exposure`. Exposing an endpoint does not publish it |

`AuthFilter` bypasses every request **only when `TESSARY_AUTH_DISABLED=true` is set** —
unconditionally, regardless of which `AuthProvider` (WorkOS or the
always-enabled `PasswordAuthProvider`) is active. Absent that flag, every guarded path fails
CLOSED and answers 401: an unconfigured WorkOS is the normal state of a self-hosted open-edition
instance and must not be read as consent to serve it open, and the open edition always
has a working provider (`PasswordAuthProvider`) anyway, so "no provider configured" is no longer a
real state. The dev stack and the test suite both set the flag explicitly. In the `production`
profile, `AuthRequiredInProdGuard` refuses to boot without `TESSARY_AUTH_COOKIE_PASSWORD`.

## One key store

All project-scoped bearer tokens live in the `api_key` table and are issued/verified by
`tenant/ApiKeyService`. There is no separate `mcp_token` table or `McpTokenService`.

| Family | Prefix | Typical use |
|---|---|---|
| `write` | `tsy_w_…` | Ingest (`POST /v1/traces`), plus prompt reads (`GET /v1/prompts`, `GET /v1/prompts/fetch`) |
| `query` | `tsy_q_…` | Aggregation-first query API, plus prompt reads |
| `admin` | `tsy_a_…` | Superset: write + query + `/mcp` tools + prompt writes (`POST`, `PATCH .../labels`, `DELETE` on `/v1/prompts`) + playground runs (`POST .../prompts/playground/runs`) |

Prompt reads on `/v1/prompts` are the one surface write and query keys share: an application that sends
traces fetches its prompts with the same key. Prompt routes check the scope themselves, because every
bearer key authenticates as role `member` and RBAC alone would let any key through: on `/v1/prompts` a read
takes a write, query or admin key; on the Prompts page routes (`/api/.../prompts/**`) a bearer read needs a
query or admin key; and every prompt write, and every playground run (it spends on the org's provider key), needs an admin key, else 403 `PROMPTS.WRONG_KEY_SCOPE`. A cookie
session passes the scope check and meets RBAC as usual, `/v1/prompts` takes no cookie session (403
`PROMPTS.TOKEN_REQUIRED`), and on `/v1/prompts` the scope check runs before the `PROMPT_MANAGEMENT` capability
check, so a key that may not read learns nothing about the org. On the Prompts page routes the class-level
`@RequiresCapability` interceptor runs first, so a wrong-scope key there can learn that prompt management is
off (403 `CAPABILITY.DISABLED`) and nothing more. `KeyScope` itself is unchanged.

The Users view reads (`/api/.../end-users/**`) check the scope the same way, because they list user IDs:
a bearer read needs a query or admin key, else 403 `END_USER.WRONG_KEY_SCOPE`. Its erasure takes no key at
all (403 `END_USER.ERASE_NEEDS_SESSION`).

MCP token UI (`McpTokenController`) and the plugin device-link handshake mint **admin**-scoped
keys via `ApiKeyService.issue(...)`. So do the three agent lanes, one short-lived key per run, revoked
in a `finally`: `rca-<job id>` (`AgenticRcaEngine`, issued to the person who pressed Run RCA, or to the org's earliest owner when Automatic RCA started the run),
`triage-<finding id> (system)` (`BehaviorTriageEngine`) and `<lane>-<subject id> (system)`
(`agentrun/AgentRunService`, `agent_run-…` for the `agent_run` lane), the last two issued to the
project org's earliest owner because nobody pressed them. The `fix` lane mints no key: its session has no MCP server. `AuthFilter` / `BearerTokenAuthenticator` verify any live
key and populate `TenantContext`; MCP tools always read `ctx.projectId()`.

**Verification is cached, and every revocation path must evict.** `ApiKeyService.verify` answers a
recently-seen token from `tenant/VerifiedTokenCache` without a query or a bcrypt — bcrypt at cost 10 was
62% of backend CPU on the ingest path, for a credential that never changes between requests. Because a
cache that outlives a revocation is an authentication bypass, three things hold rather than one TTL:
`revoke`/`rotate` evict the key in the same call that writes the revocation; **project deletion**
(`TenantService.deleteProjectAsync`, which revokes a project's whole key set straight at the repository)
calls `invalidateProject`; and every invalidation bumps a generation that a verification already in
flight must still match before its result is cached. `tessary.auth.token-cache.ttl-seconds` is the backstop
for changes that reached the database without going through this class at all, not the revocation
control. **Any new bulk-revocation path has to invalidate too** — the ingest front doors authenticate on
the key alone, so a stale entry there keeps a deleted project writable. Keys and bounds:
[config-keys.md](./config-keys.md).

## MCP server

Hosted in-process: `mcp/McpController` → `McpDispatcher` → `McpToolRegistry`. Streamable HTTP
over JSON-RPC 2.0; tools share the same services as REST (pipeline, cases, query,
substrate, findings). Tool inventory and wire details:
[`claude-skill/evals-mcp/README.md`](../../claude-skill/evals-mcp/README.md).

**The surface is read-only.** No tool writes a row, spends a token, or starts an agent run, and
`initialize` states that to every client on connect as a property of the surface rather than of any
one tool. Case lifecycle (close / absorb) and triggering an RCA are both
REST-and-UI actions, because each records a human judgement or spends the platform's money. So
adding a write tool is not one more registration: it is a decision that an agent may act on a
customer's project, and it invalidates that sentence. `McpCapabilityGateTest` pins the invariant —
no registered tool name is write-shaped, and none of the tools removed by the cutover
(`propose_grader_edit`, `run_triage`, `get_triage`, `latest_triage`, `list_rca_reports`,
`get_rca_report`) or by the removal of grading (`list_graders`, `get_grader`, `list_quality_dimensions`) is back.

**`get_finding_evidence` is the door the analysis lanes read through.** A detector enumerates the
population its claim rests on at finding-open — one `finding_evidence` ref per measured row, uncapped —
and this tool pages those rows back out joined to the span each names, so a row says what was measured
on it rather than only where to find it: `{role, rank, sessionId, traceId, spanId, name, kind, status,
level, errorType, startedAt, latencyMs, totalTokens, totalCost, models, notRolledUp, partialCost,
staleTotals, callSiteId, projectVersionId, userId, inputTokens, outputTokens, cacheReadTokens,
cacheWriteTokens, reasoningTokens, traceIndex, sessionTraces, inputBytes, outputBytes,
payloadAvailable, attributes}` + `nextCursor`
(camelCase, unlike the snake_case tools around it), plus `count_only=true` for the per-role sizes with
no rows, which answers in the ref shape under `refs`. The join is read-time, so it holds for evidence
already recorded. `FindingEvidenceRepository.spanPage` computes the extra fields in the same SELECT:
`startedAt` and `userId` fall back from the span to the trace to the session, so a session row has
both; the turn position counts top-level traces of the session ordered `(started_at, id)`, stopping at
`POSITION_CAP` (10,000); `attributes` is `SHORT_ATTRIBUTE_KEYS` filtered in SQL with
`jsonb_each_text`, so a payload's message arrays never leave Postgres, and each value is masked.
`FindingEvidenceSpanPageIntegrationTest` pins the null rules. Payload text is not on the page; the caller follows a row with `get_trace` /
`get_span` / `list_spans`, or reads the whole population through `export_finding_evidence`, which pages
every row of one finding with its text and every attribute, masked, under a row and byte budget. Rows carrying their own numbers is what lets a lane rank a population of
hundreds and open the handful it chose, instead of opening a handful and calling that the population. That is what lets triage and RCA
ship a dossier of the finding's *claim* alone and fetch the traffic on demand, rather than hydrating
traces into a prompt — the materialize-what-is-finding-specific, read-substrate-over-MCP posture both
lanes take. The RCA dossier also carries a `checks.md` computed over the evidence rows alone, before the
agent starts: the series and its change point, the flagged rows against the comparison rows by every
field that differs, and the mix within groups. It is finding-specific, so it is materialized. It is scoped and gated exactly like `get_finding` (same service, same project scope, a
cross-tenant id reads as not-found), and there is deliberately **no server-side sampling mode**: an
agent that wants a stride or a draw takes it and says so in its citation.

The launch product's own output is open (project, imported taxonomy, cases and the RCA reports they
carry, findings, query, the substrate list/read tools, and the managed prompts). The full catalogue is
**23 tools, and every one of them is listed**: `tools/list` returns all of them for any valid token.
`export_finding_evidence` joined in 2026-10 as the bulk read of one finding's evidence. It was 22 with
two gated on `GRADERS` until grading was deleted and took three with it: `list_graders` and
`get_grader` (the gated pair) plus the open `list_quality_dimensions`, whose axes each named a grader.
The per-tool capability field went later, once no tool declared one. The two prompt tools,
`list_prompts(folder?, label?)` (at most 100 prompts, newest change first) and
`get_prompt(name, version?, label?)` (one version; neither argument reads `production`), carry no such
field either: each checks `PROMPT_MANAGEMENT` in its handler and answers a tool error while it is off,
and both return the snake_case `PromptDtos` records. `McpCapabilityGateTest` pins the count alongside
the read-only invariant.

**No MCP tool is RCA-gated.** `Capability.RCA` used to gate five of them, for spend — `run_triage`
started a platform-paid agent session. Now that a finished report reaches MCP inlined on the case
that owns it (`get_case.rca`), an org without RCA simply has no report rows to inline: the gate
moved from the tool to the data, which is where it was always more honestly enforced. The flag
still gates the REST trigger and the UI. The reasoning is in `McpTool`'s javadoc.

**The triage ruling is redacted from three tools.** Layer-3 RCA must receive a finding id and
nothing else, and it reaches this surface with a project-scoped admin key like any other caller, so
`get_finding`, `list_findings` and `get_case` strip the triage ruling before it leaves the server:
`triageVerdict`, `triageAction`, `triageSummary`, `triageCitations` and `triagedAt` on the finding
views, and `ruling` on the case. `BehaviorFindingView.withoutTriage()` is the redaction and
`McpToolRegistry` applies it; `McpFindingToolsTest` pins it. Two deliberate survivals:
`triageStatus`, because it says only whether a ruling exists and the findings list needs it to
render, and the case's inline `rca`, because an earlier RCA report is this lane's own prior work
rather than the gate the firewall exists to check. It applies to **every** MCP caller, not to
RCA-minted keys alone: `TenantContext` carries no marker for the key family and `KeyScope` is too
coarse to tell them apart, and a firewall that depends on identifying its caller is a firewall with
a bypass. What the surface loses is a ruling a human can see one click away in the UI, which reads
these fields through `FindingController` (renamed from `BehaviorController`) and is untouched. Background:
[`architecture.md`](./architecture.md) § *The three analysis layers*. On a frustration finding or case, the
`frustration` block goes out with its `conversations` list emptied (`FrustrationDetail.withoutIds()`), so
no conversation or trace id reaches a caller through it; `get_finding_evidence` still pages the refs.
On a groundedness finding or case, the `groundedness` block goes out the same way
(`GroundednessDetail.withoutIds()`): `rate`, `flagThreshold`, `baselineTraces`, `learningUntil`, and
`arlTarget` survive, and `answers` is emptied and `answersNextCursor` nulled, so no flagged answer's
trace or span id reaches a caller through it. Its `rate.failingTraces` is always empty, because the
groundedness rate is read off the finding's flat payload rather than enumerated.

**`get_finding` carries a second, separate redaction: no sample, no trace or span id of any kind.**
It is a complete SUMMARY of every number a finding's classifier measured — a tool-error shift's
statistic and threshold, a metric shift's rolling-reference composition, a secret-leak facet's bar
— but never the instances behind them: `toolError.failingTraces`, `malformedOutput.rate
.failingTraces` and `secretLeak.leaks[].traceId`/`spanId` are stripped before the response leaves
the server, on both the RCA and the triage lane. `McpToolRegistry#agentView` is the redaction (the
same method that strips the triage ruling above); `McpFindingToolsTest` pins it. The UI's own `GET
/findings/{id}` renders `BehaviorFindingDetailView` unstripped — a human following a link is a
reading aid, not an undeclared sample presented as the whole population, which is what handing an
agent a handful of ids would be. `get_case` applies the same stripping to its `tool_error`,
`malformed_output`, `secret_leak`, `frustration`, and `groundedness` blocks and returns `exemplars` empty, since those are the
finding's evidence rows; the UI's `GET /cases/{id}` keeps every id. `get_finding_evidence` is where
an agent gets ids on purpose, one row per unit the detector measured, never a sample.

## Known limitations

- **`list_findings` truncates silently.** Each `TriageSource` (`BehaviorTriageSource` in this tree)
  caps its own page at its own `DEFAULT_FINDING_LIMIT = 200` — no `limit`/`cursor` args — and
  `FindingService` just concatenates every source's page, so the total returned scales with the
  number of registered sources (200 per source). Nothing in the response marks the
  list as partial. A project with more confirmed findings than the effective cap gets that many
  back with no signal that they aren't all of them.
- **The resolved-case page sorts, not seeks.** `list_cases` orders open cases off
  `ix_eval_case_live_rank`, but there is no index on `(project_id, resolved_at DESC)` for resolved
  cases — a `state=resolved` page sorts at query time instead of seeking through an index.
- **`get_trace` reports one span count, not two.** Its response carries the rollup's own
  `span_count` as the true total (even when `spans_truncated` is set); there is no separate
  `span_count_total` field.

## Code map

| Path | Role |
|---|---|
| `auth/AuthFilter` | Cookie + bearer resolution; `/mcp` bearer-only |
| `auth/BearerTokenAuthenticator` | Shared Bearer → `TenantContext` |
| `auth/link/*` | Device-authorization for Claude Code connect |
| `auth/SignupPolicyService` | The sign-up policy gate: `admit` after authentication, before any principal; `update` writes the governing org's `settings.signupPolicy` + an audit row |
| `tenant/SignupPolicy` | The policy record: `open` / `domain` / `invite`, parsed from and written into `organization.settings` |
| `tenant/OrganizationController` `GET`/`PUT …/signup-policy` | Owner/admin read and write of the instance policy; `PATCH …/orgs/{slug}` refuses a differing policy in the raw blob |
| `tenant/ApiKeyService` | Issue / verify / revoke (bcrypt at rest, prefix lookup); verification is served from `VerifiedTokenCache` |
| `tenant/VerifiedTokenCache` | Short-lived memory of verified tokens, so bcrypt is off the per-request path. Every revocation path must evict it |
| `tenant/ApiKeyController` | Managed API keys (scoped) |
| `tenant/McpTokenController` | MCP personal tokens (admin mint shape) |
| `mcp/*` | JSON-RPC MCP endpoint + tools |
