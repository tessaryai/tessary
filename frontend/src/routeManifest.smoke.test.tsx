// SPDX-License-Identifier: Apache-2.0
/*
 * Route render smoke test: mounts the real <App/> in a MemoryRouter at every 'view' entry of the route manifest and
 * asserts it renders without throwing or an un-allowlisted console.error. Content is each view's own test's job.
 *
 * The real App picks its own provider stack per URL, so this cannot get that wrong. auth.me(), getCapabilities()
 * and listProjects() run on every mount and get realistic answers; FAKE_ME.orgs is the org list RootRedirect, Sidebar
 * and Link read.
 *
 * "Mounts" means the view's own Suspense fallback is gone and react-query is quiet, not just that the shell drew
 * text.
 *
 * Detail routes are reached with ids that 404, so the case, finding and RCA pages also mount once on real
 * payloads.
 *
 * Unlisted projectApi methods resolve undefined rather than a safe-empty default, so a capability key or API shape
 * that stopped resolving fails here instead of passing silently.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import App from "./App";
import { auth as mockedAuth } from "./api/client";
import { ThemeProvider } from "./ui/ThemeContext";
import { DensityProvider } from "./ui/density";
import { ChartPaletteProvider } from "./ui/chartPalette";
import { ApiError } from "./api/types";
import type {
  BehaviorFindingDetail,
  CaseDetail,
  ChartCard,
  EndUserCaseBlock,
  EndUserHitCounts,
  EndUserIssueList,
  EndUserOverview,
  ChartPoint,
  ClassifierCharts,
  EvidenceSpanPage,
  MalformedOutputDetail,
  MalformedOutputPage,
  MetricsQueryRequest,
  RcaReport,
} from "./api/types";
import type { components } from "./api/generated/schema";
import type { CapabilityWire } from "./api/types-auth";
import manifest from "./routeManifest.generated.json";
import { C118_ISSUE, ISSUE_LIST, overview, STOPPED_IDS } from "./test/usersFixtures";
import { preloadRouteChunk } from "./lib/routePreload";
import { chartCard, chartPoint, promptDetail, promptVersion } from "./test/fixtures";
import {
  GROUNDEDNESS_CASE_DETAIL,
  GROUNDEDNESS_FINDING_DETAIL,
  GROUNDEDNESS_REPORT,
} from "./test/groundednessFixtures";
import {
  DASHBOARD_LIST,
  DEFAULT_DASHBOARD,
  EMPTY_METRICS_RESULT,
  METRICS_CATALOG,
  resultFor,
} from "./test/metricsFixtures";

// ---- api/client mock -------------------------------------------------------------------------

// Mirrors CapabilityDefaults.open(): every wire key is on except these.
const OFF_IN_OPEN_EDITION: CapabilityWire[] = [
  "triage_automatic_enabled",
  "alerts_enabled",
  "rca_automatic_enabled",
  "fix_pr_enabled",
];
const ALL_CAPABILITY_KEYS: CapabilityWire[] = [
  "ci_integration_enabled",
  "rca_enabled",
  "api_access_enabled",
  "alerts_enabled",
  "slack_enabled",
  "custom_redaction_enabled",
  "byo_provider_keys_enabled",
  "duration_drift_enabled",
  "cost_drift_enabled",
  "tool_error_enabled",
  "frustration_enabled",
  "groundedness_enabled",
  "secret_leak_enabled",
  "malformed_output_enabled",
  "triage_automatic_enabled",
  "rca_automatic_enabled",
  "fix_pr_enabled",
  "prompt_management_enabled",
];
const OPEN_EDITION_CAPABILITIES: Record<CapabilityWire, boolean> = Object.fromEntries(
  ALL_CAPABILITY_KEYS.map((k) => [k, !OFF_IN_OPEN_EDITION.includes(k)]),
) as Record<CapabilityWire, boolean>;

const FAKE_ME = {
  id: "user-fake",
  email: "smoke@example.com",
  // RootRedirect, Sidebar and Link read the org list off GET /auth/me; an empty list would redirect every route to
  // /login.
  orgs: [{ id: "org-fake", slug: "fake-orgSlug", name: "Fake Org", role: "owner" }],
  platform_staff: false,
};
const FAKE_ORG = {
  id: "org-fake",
  workos_org_id: null,
  slug: "fake-orgSlug",
  name: "Fake Org",
  created_at: "2026-01-01T00:00:00Z",
  archived_at: null,
  settings: null,
};
const FAKE_PROJECT = {
  id: "project-fake",
  org_id: "org-fake",
  slug: "fake-projectSlug",
  name: "Fake Project",
  description: null,
  created_at: "2026-01-01T00:00:00Z",
  archived_at: null,
  settings: null,
  is_default: true,
};

/** Never invoked at mount; a stray call fails with a clear message. */
function unusedMutation(name: string) {
  return vi.fn(() => Promise.reject(new Error(`auth.${name} was not expected to run during a route smoke test`)));
}

vi.mock("./api/client", () => {
  const auth = {
    me: vi.fn(() => Promise.resolve(FAKE_ME)),
    getCapabilities: vi.fn(() => Promise.resolve({ capabilities: OPEN_EDITION_CAPABILITIES })),
    listProjects: vi.fn(() => Promise.resolve([FAKE_PROJECT])),
    getOrg: vi.fn(() => Promise.resolve(FAKE_ORG)),
    listMembers: vi.fn(() => Promise.resolve([])),
    listInvitations: vi.fn(() => Promise.resolve([])),
    listCapabilityOverrides: vi.fn(() =>
      Promise.resolve(
        ALL_CAPABILITY_KEYS.map((k) => {
          const on = !OFF_IN_OPEN_EDITION.includes(k);
          return { capability: k, enabled: on, default_enabled: on, has_override: false };
        }),
      ),
    ),
    loginUrl: vi.fn((returnTo?: string) => `/auth/login${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`),
    // Login and Signup call this on mount; unresolved, both hang on the loading screen.
    mode: vi.fn(() => Promise.resolve({ redirectFlow: false, firstRun: false })),
    login: unusedMutation("login"),
    signup: unusedMutation("signup"),
    logout: unusedMutation("logout"),
    addMember: unusedMutation("addMember"),
    revokeInvitation: unusedMutation("revokeInvitation"),
    updateMember: unusedMutation("updateMember"),
    removeMember: unusedMutation("removeMember"),
    createProject: unusedMutation("createProject"),
    updateOrg: unusedMutation("updateOrg"),
    makeProjectDefault: unusedMutation("makeProjectDefault"),
    archiveProject: unusedMutation("archiveProject"),
    unarchiveProject: unusedMutation("unarchiveProject"),
    deleteProject: unusedMutation("deleteProject"),
  };
  const link = {
    get: unusedMutation("link.get"),
    confirm: unusedMutation("link.confirm"),
    deny: unusedMutation("link.deny"),
  };
  // Unlisted methods resolve undefined, never a safe-empty shape (see the header).
  const proxyApi = (base: string, overrides: Record<string, unknown>) =>
    new Proxy(
      { base },
      {
        get(target, prop: string | symbol) {
          if (typeof prop !== "string") return undefined;
          if (prop in overrides) return overrides[prop];
          const own = (target as Record<string, unknown>)[prop];
          return own ?? (() => Promise.resolve(undefined));
        },
      },
    );
  const projectApi = (orgSlug: string, projectSlug: string) =>
    proxyApi(`/api/orgs/${orgSlug}/projects/${projectSlug}`, currentProjectApiOverrides);
  // Provider credentials are org-scoped; Settings > Providers calls this on mount.
  const orgApi = (orgSlug: string) => proxyApi(`/api/orgs/${orgSlug}`, currentOrgApiOverrides);
  return { auth, link, projectApi, orgApi };
});

// The active test's overrides, read lazily by the projectApi/orgApi factories after the module mock is wired.
// eslint-disable-next-line prefer-const
let currentProjectApiOverrides: Record<string, unknown> = {};
// eslint-disable-next-line prefer-const
let currentOrgApiOverrides: Record<string, unknown> = {};

// ---- console.error allowlist ------------------------------------------------------------------

// Known-benign jsdom and MemoryRouter noise, inventoried from a real run. Anything else fails the test it fires in.
const CONSOLE_ERROR_ALLOWLIST: RegExp[] = [
  // React Router v7's relative-splat warning, which some versions route through console.error.
  /Relative route resolution/i,
];

function isAllowlisted(args: unknown[]): boolean {
  const message = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
  return CONSOLE_ERROR_ALLOWLIST.some((re) => re.test(message));
}

// ---- param substitution -----------------------------------------------------------------------

type ManifestEntry = { path: string; kind: "view" | "redirect"; fullPath: string };
const ENTRIES = manifest as ManifestEntry[];
const VIEWS = ENTRIES.filter((e) => e.kind === "view");

/** Every `:paramName` in the manifest, mapped mechanically to `fake-<name>`. */
const PARAM_NAMES = Array.from(
  new Set(VIEWS.flatMap((v) => Array.from(v.fullPath.matchAll(/:(\w+)/g)).map((m) => m[1]))),
);
const FIXED_PARAM_VALUES: Record<string, string> = Object.fromEntries(
  PARAM_NAMES.map((name) => [name, `fake-${name}`]),
);
// The tenant params double as the fake org and project slugs, so a view cross-checking URL against fetched slug stays
// consistent.
if (FIXED_PARAM_VALUES.orgSlug !== FAKE_ORG.slug || FIXED_PARAM_VALUES.projectSlug !== FAKE_PROJECT.slug) {
  throw new Error("routeManifest.smoke.test.tsx: FAKE_ORG/FAKE_PROJECT slugs must match FIXED_PARAM_VALUES");
}

function resolveUrl(fullPath: string): string {
  return fullPath.replace(/:(\w+)/g, (_, name: string) => FIXED_PARAM_VALUES[name]);
}

// ---- per-route projectApi overrides ------------------------------------------------------------

/**
 * What the backend really answers for a `fake-<param>` id: a 404 ApiError, so detail views render their not-found
 * state deterministically. Resolving undefined is a shape the endpoint never produces.
 */
const NOT_FOUND = (resource: string) => () =>
  Promise.reject(new ApiError(404, { code: `${resource}.not_found`, message: `no ${resource} with that id` }));

/** A genuinely empty list is a real response for these endpoints. */
const EMPTY_TRIAGE = {
  cases: [],
  recently_resolved: [],
  // Triage's all-clear state reads this without `?.`.
  watching: { classifiers: 0, call_sites: 0, traces_last_day: 0, traces_total: 0, open_findings: 0 },
};
const EMPTY = () => Promise.resolve([]);

/** `useOnboarding` reads `.stage` without `?.`. */
const EMPTY_ONBOARDING = {
  stage: "watching" as const,
  listening: true,
  cases: 0,
  findings: 0,
  triaged_cases: 0,
  first_trace_at: null,
  last_trace_at: null,
  first_finding_at: null,
  first_triaged_case_at: null,
  baseline_buckets: 0,
  baseline_buckets_armed: 0,
  baseline_min_sample: 0,
  baseline_samples_in_flight: 0,
  baseline_best_window_count: 0,
};

/** A connected project: without it ProjectShell mounts ConnectGate in place of every project-scoped view. */
const CONNECTED_SUBSTRATE_STATUS = {
  has_live: true,
  untagged_spans: 0,
  has_tagged_span: true,
  spans_received: 1,
  tagged_spans: 1,
  last_span_at: "2026-01-01T00:00:00Z",
  service_name: "smoke-test",
};

/** Envelope-shaped: a bare `[]` would be the wrong-but-plausible shape this suite exists to catch. */
const EMPTY_PROVIDER_CATALOG = { models: [] as unknown[], platforms: [] as unknown[] };
const EMPTY_PROVIDER_CREDENTIALS = { credentials: [] as unknown[] };
const EMPTY_MODEL_SETTINGS = { groups: [] as unknown[], lanes: [] as unknown[], models: [] as unknown[], settings: [] as unknown[], configured_providers: [] as unknown[] };
const EMPTY_REDACTION_RULES = { rules: [] as unknown[] };
const EMPTY_SESSION_SPANS = { spans: [] as unknown[], spans_truncated: false };
const EMPTY_CHART_SCOPES = { days: 28, call_sites: [] as unknown[], tools: [] as unknown[], classifiers: [] as unknown[] };
const EMPTY_PROMPT_LEVEL = { folder: null, folders: [] as unknown[], items: [] as unknown[], page: 1, limit: 50, total: 0 };
const EMPTY_PROMPT_USAGE_SUMMARY = { days: 7, items: [] as unknown[] };
/** A project with no open case and none resolved in the last 7 days. */
const NO_HIT_COUNTS: EndUserHitCounts = { cases: [] };
/** A case before the project's first Users snapshot: the count is user ID values, and nothing is judged. */
const COLLECTING_CASE_BLOCK: EndUserCaseBlock = {
  case_id: "case-1",
  case_ref: "C-1",
  page_state: "collecting",
  count_kind: "id_values",
  user_ids_hit: 0,
  since_day: null,
  flagged_traces: 0,
  flagged_traces_no_user_id: 0,
  refusal: null,
  issue: null,
};

/** A project before its first Users snapshot: every end-user read answers "collecting" with no numbers. */
const COLLECTING_OVERVIEW: EndUserOverview = {
  page_state: "collecting",
  page_state_reason: null,
  reason_numbers: {},
  as_of: null,
  history_since: null,
  counted: null,
  set_aside: null,
  stages: null,
  stop_stage_state: null,
  stop_stage_numbers: null,
  banners: [],
  limits: [],
  trust: null,
};
const COLLECTING_ISSUES: EndUserIssueList = { page_state: "collecting", as_of: null, issues: [] };

/**
 * Applied to every tenant route. ShellChrome's nav badge reads getTriage; CapabilityGate briefly mounts Triage
 * (queryMetrics, onboarding, listBehaviorFindings) while its read loads; ProjectShell reads substrateStatus before anything mounts. Unmocked,
 * each logs "data cannot be undefined".
 */
const SHELL_CHROME_OVERRIDES: Record<string, () => Promise<unknown>> = {
  getTriage: () => Promise.resolve(EMPTY_TRIAGE),
  // PulseStrip reads `rows[0]`, so this is the empty window's one total row, never `rows: []`.
  queryMetrics: () => Promise.resolve(EMPTY_METRICS_RESULT),
  onboarding: () => Promise.resolve(EMPTY_ONBOARDING),
  substrateStatus: () => Promise.resolve(CONNECTED_SUBSTRATE_STATUS),
  // Triage reads `configured_providers` during that same transient mount.
  getModelSettings: () => Promise.resolve(EMPTY_MODEL_SETTINGS),
  // ...and its Findings section, below Cases.
  listBehaviorFindings: () => Promise.resolve({ findings: [] }),
  // ...and the user IDs each case hit.
  getEndUserHitCounts: () => Promise.resolve(NO_HIT_COUNTS),
};

/** Keyed by the manifest's raw `path`. */
const VIEW_OVERRIDES: Record<string, Record<string, () => Promise<unknown>>> = {
  "cases/:caseId": {
    getCase: NOT_FOUND("case"),
    // The case header offers "Connect repository" when the project has none.
    getGitIntegration: () => Promise.resolve(null),
    // The Users block of every case page mounted here, the real-payload ones included.
    getEndUserCaseBlock: () => Promise.resolve(COLLECTING_CASE_BLOCK),
    // The block reads the overview too: its banners decide the caveat on the issue note.
    getEndUsersOverview: () => Promise.resolve(COLLECTING_OVERVIEW),
  },
  sources: {
    listSources: EMPTY,
  },
  users: {
    getEndUsersOverview: () => Promise.resolve(COLLECTING_OVERVIEW),
    getEndUserIssues: () => Promise.resolve(COLLECTING_ISSUES),
  },
  // The issue page reads the overview too: its banners decide the caveat on the issue note.
  "users/issues/:caseId": {
    getEndUserIssue: NOT_FOUND("end user issue"),
    getEndUsersOverview: () => Promise.resolve(COLLECTING_OVERVIEW),
  },
  // The stage tabs wait for the overview; a collecting project has no stages, so no list is read.
  "users/ids": {
    getEndUsersOverview: () => Promise.resolve(COLLECTING_OVERVIEW),
  },
  traces: {
    // The real `TracesPage` shape: `useObservedFacets` reads `p.traces` without `?.`.
    listTraces: () => Promise.resolve({ traces: [], next_cursor: null }),
    // The Detected by filter offers the project's classifiers.
    listClassifiers: EMPTY,
  },
  "traces/:traceId": {
    getTrace: NOT_FOUND("trace"),
  },
  // SessionDetail issues both reads on mount; spans come in their own envelope.
  "sessions/:sessionId": {
    getSession: NOT_FOUND("session"),
    getSessionSpans: () => Promise.resolve(EMPTY_SESSION_SPANS),
  },
  classifiers: {
    listClassifiers: EMPTY,
    getTriage: () => Promise.resolve(EMPTY_TRIAGE),
    getClassifierChartScopes: () => Promise.resolve(EMPTY_CHART_SCOPES),
  },
  // No classifier has the fake id: the configure page's not-found state.
  "classifiers/:classifierId": {
    listClassifiers: EMPTY,
  },
  // A real groundedness finding, so the whole story renders rather than only not-found.
  "classifiers/findings/:findingId": {
    getBehaviorFinding: () => Promise.resolve(GROUNDEDNESS_FINDING_DETAIL),
  },
  metrics: {
    getMetricsCatalog: () => Promise.resolve(METRICS_CATALOG),
    listMetricDashboards: () => Promise.resolve(DASHBOARD_LIST),
    getMetricDashboard: () => Promise.resolve(DEFAULT_DASHBOARD),
    queryMetrics: () => Promise.resolve(EMPTY_METRICS_RESULT),
  },
  // No dashboard has the fake id: the page's not-found state. The list and catalog still load.
  "metrics/:dashboardId": {
    getMetricsCatalog: () => Promise.resolve(METRICS_CATALOG),
    listMetricDashboards: () => Promise.resolve(DASHBOARD_LIST),
    getMetricDashboard: NOT_FOUND("dashboard"),
    queryMetrics: () => Promise.resolve(EMPTY_METRICS_RESULT),
  },
  prompts: {
    listPromptLevel: () => Promise.resolve(EMPTY_PROMPT_LEVEL),
    getPromptFacets: () => Promise.resolve({ labels: [], tags: [] }),
    getPromptUsageSummary: () => Promise.resolve(EMPTY_PROMPT_USAGE_SUMMARY),
  },
  // The create form reads nothing until it is sent.
  "prompts/new": {},
  // Every read below the prompt waits for it, so the not-found path fires no other.
  "prompts/:promptId": {
    getPrompt: NOT_FOUND("prompt"),
  },
  // Legacy `/pipeline/*` still resolves to a view (triage), so it needs triage's queries.
  "pipeline/*": {
    getPipeline: () => Promise.resolve(null),
    getTriage: () => Promise.resolve(EMPTY_TRIAGE),
  },
  "rca/:reportId": {
    getRcaReport: NOT_FOUND("rca report"),
    // The "analyzed without repository access" notice reads this too.
    getGitIntegration: () => Promise.resolve(null),
  },
  // Settings sections each read at least one endpoint on mount and need its real empty shape.

  // `/settings` redirects to Sources, so it issues Sources' read.
  settings: {
    listSources: EMPTY,
  },
  import: {
    listSources: EMPTY,
    getGitIntegration: () => Promise.resolve(null),
  },
  // The client coalesces an empty body to `null`: a real "no repo connected" answer.
  git: {
    getGitIntegration: () => Promise.resolve(null),
  },
  models: {
    getModelSettings: () => Promise.resolve(EMPTY_MODEL_SETTINGS),
  },
  // The Fix PRs row says why this project cannot open a pull request.
  features: {
    getGitIntegration: () => Promise.resolve(null),
    getModelSettings: () => Promise.resolve(EMPTY_MODEL_SETTINGS),
  },
  notifications: {
    listAlertRules: EMPTY,
    listAlertChannels: EMPTY,
  },
  "mcp-tokens": {
    listMcpTokens: EMPTY,
  },
  "api-keys": {
    listApiKeys: EMPTY,
    listApiKeyAudit: EMPTY,
  },
  "pii-redaction": {
    listRedactionRules: () => Promise.resolve(EMPTY_REDACTION_RULES),
  },
  retention: {
    getRetention: () =>
      Promise.resolve({
        classes: [
          { data_class: "traces", ttl_days: 90, from_policy: false, platform_default_days: 90 },
          { data_class: "detections", ttl_days: 90, from_policy: false, platform_default_days: 90 },
        ],
        can_manage: true,
      }),
  },
  // "*" is both the project catch-all (Triage) and Settings' catch-all (Sources); listSources matters only to the
  // second.
  "*": {
    listSources: EMPTY,
  },
};

// Provider credentials are org-scoped, so the one route that reads them gets its own map.
const VIEW_ORG_OVERRIDES: Record<string, Record<string, () => Promise<unknown>>> = {
  providers: {
    listProviderCatalog: () => Promise.resolve(EMPTY_PROVIDER_CATALOG),
    listProviderCredentials: () => Promise.resolve(EMPTY_PROVIDER_CREDENTIALS),
  },
};

// Shapes follow the generated schema types, so an API rename fails `tsc` here.

const T0 = "2026-01-06T10:00:00Z";
const T1 = "2026-01-06T12:00:00Z";

const SECRET_LEAK: components["schemas"]["SecretLeakDetail"] = {
  basis: "Any high-confidence match opens a case.",
  confidence: "high",
  firstAt: T0,
  lastAt: T1,
  keys: [{ lastAt: T1, leaks: 2, masked: "sk-a…9f2c", storedRaw: true, traces: 2 }],
  leakCount: 2,
  leaks: [
    { at: T0, masked: "sk-a…9f2c", spanId: "span-1", stored: "raw", traceId: "trace-1" },
    { at: T1, masked: "sk-a…9f2c", spanId: "span-2", stored: "redacted", traceId: "trace-2" },
  ],
  rule: "openai_api_key",
  threshold: 1,
  traceCount: 2,
  windowEnd: T1,
  windowSeconds: 86400,
  windowStart: "2026-01-05T12:00:00Z",
};

const MALFORMED_OUTPUT: MalformedOutputDetail = {
  fields: [
    { depth: 0, failing: 0, name: "items", path: "items", required: true, type: "array" },
    { depth: 1, failing: 14, name: "sku", path: "items[].sku", required: true, type: "string" },
  ],
  notJson: 3,
  other: 0,
  rate: {
    bucketKey: "extract.order",
    criticality: 0.9,
    curRate: 0.17,
    deltaPp: 15,
    direction: "up",
    effectSize: 0.6,
    failingTraces: ["trace-3"],
    failuresCur: 17,
    nCur: 100,
    nRef: 400,
    onsetAt: T0,
    patterns: [],
    patternsTruncated: false,
    refRate: 0.02,
    statistic: 5.1,
    threshold: 3,
    windowClosedAt: T1,
    windowOpenedAt: "2026-01-05T12:00:00Z",
  },
};

const MALFORMED_OUTPUTS: MalformedOutputPage = {
  nextCursor: null,
  total: 1,
  rows: [
    {
      document: '{"items":[{"qty":2}]}',
      highlightLines: [1],
      message: "items[0].sku is required",
      name: "extract_order",
      spanId: "span-3",
      startedAt: T0,
      traceId: "trace-3",
    },
  ],
};

const WITNESS_EVIDENCE: EvidenceSpanPage = {
  counts: { witness: 1 },
  recordedCounts: { witness: 1 },
  nextCursor: null,
  rows: [
    {
      attributes: {},
      cacheReadTokens: null,
      cacheWriteTokens: null,
      callSiteId: "extract.order",
      errorType: null,
      inputBytes: 11,
      inputPreview: "order #1182",
      inputTokens: 700,
      kind: "llm",
      latencyMs: 820,
      level: null,
      models: ["gpt-5"],
      name: "extract_order",
      notRolledUp: false,
      outputBytes: 21,
      outputPreview: '{"items":[{"qty":2}]}',
      outputTokens: 200,
      partialCost: false,
      payloadAvailable: true,
      projectVersionId: null,
      rank: 1,
      reasoningTokens: null,
      role: "witness",
      secretKey: null,
      sessionId: null,
      sessionTraces: null,
      spanId: "span-3",
      staleTotals: false,
      startedAt: T0,
      status: "ok",
      storedAs: null,
      totalCost: 0.002,
      totalTokens: 900,
      traceId: "trace-3",
      traceIndex: null,
      userId: null,
      violation: null,
    },
  ],
};

function caseDetail(detector: string, title: string, over: Partial<CaseDetail>): CaseDetail {
  const base = GROUNDEDNESS_CASE_DETAIL;
  return {
    ...base,
    groundedness: null,
    rca: null,
    rca_report_id: null,
    ...over,
    case: {
      ...base.case,
      call_site_id: "extract.order",
      detector,
      metric: detector,
      rca_verdict: null,
      subject_id: "extract.order",
      subject_label: "extract.order",
      title,
    },
  };
}

function findingDetail(
  detector: string,
  causeKind: BehaviorFindingDetail["finding"]["causeKind"],
  over: Partial<BehaviorFindingDetail>,
): BehaviorFindingDetail {
  const base = GROUNDEDNESS_FINDING_DETAIL;
  return {
    ...base,
    groundedness: null,
    ...over,
    finding: {
      ...base.finding,
      callSiteId: "extract.order",
      caseId: GROUNDEDNESS_CASE_DETAIL.case.id,
      causeKey: `${detector}:extract.order`,
      causeKind,
      detector,
      title: `${detector} finding`,
      workflowKey: "extract.order",
    },
  };
}

const FINISHED_RCA: RcaReport = {
  ...GROUNDEDNESS_REPORT,
  report_kind: "degradation",
  verdict: "behavior_change",
  metric: "tool_error_rate",
  current_value: 0.17,
  prior_value: 0.02,
  delta: -0.15,
  detailed_report: "The order extractor dropped `sku` after the prompt change.",
  causes: [{ ...GROUNDEDNESS_REPORT.causes[0], affected_count: 1 }],
  call_site_id: "extract.order",
  subject_id: "extract.order",
  subject_label: "extract.order",
  summary: "The prompt change dropped the sku field.",
  ruled_out: [
    {
      assessment: "ruled_out",
      check: "traffic_mix",
      detail: "Traffic mix unchanged.",
      measurement: null,
      passed: true,
      question: "Did the traffic mix change?",
    },
  ],
};

const resolved = <T,>(value: T) => () => Promise.resolve(value);

/** One point of a chart, `hours` long. */
const hoursPoint = (start: number, hours: number, d: Partial<ChartPoint>) =>
  chartPoint(new Date(start).toISOString(), new Date(start + hours * 3_600_000).toISOString(), d);

const CHART_FROM = Date.parse("2026-09-11T00:00:00Z");
const CHART_DAYS = 28;
/** One point a day, the last one still filling. */
const dailyPoints = (d: (i: number) => Partial<ChartPoint>) =>
  Array.from({ length: CHART_DAYS }, (_, i) =>
    hoursPoint(CHART_FROM + i * 86_400_000, 24, { open: i === CHART_DAYS - 1, ...d(i) }),
  );
/** Every 6-hour bucket of the range, as a 28-day count card carries them. */
const sixHourPoints = (d: (i: number) => Partial<ChartPoint>) =>
  Array.from({ length: CHART_DAYS * 4 }, (_, i) =>
    hoursPoint(CHART_FROM + i * 6 * 3_600_000, 6, { open: i === CHART_DAYS * 4 - 1, ...d(i) }),
  );


/** One call site and one tool, with a card of every kind: a rate with a baseline and an open case, a learning range, a count with an arming bar. */
const CHART_SCOPES: components["schemas"]["ChartScopesView"] = {
  days: 28,
  call_sites: [{ call_site_id: "extract.order", open_cases: 1, learning: false, turns: 500 }],
  tools: [{ tool_key: "tool:search_orders", label: "search_orders", open_cases: 0, calls: 900, callers: ["extract.order"] }],
  classifiers: [
    {
      id: "c-frustration",
      classifier_key: "frustration",
      name: "Frustration",
      status: "on",
      waiting_reason: null,
      covers: "call_sites",
      all_call_sites: false,
      call_site_count: 1,
    },
  ],
};

const chartsView = (scope: "call_site" | "tool", scopeId: string, cards: ChartCard[]): ClassifierCharts => ({
  scope,
  scope_id: scopeId,
  days: CHART_DAYS,
  from_day: "2026-09-11",
  to_day: "2026-10-08",
  cards,
  chips: [{ classifier_id: "c-malformed", classifier_key: "malformed_output", name: "Malformed Output", state: "waiting", reason: "no_schema", since: null }],
});

const CALL_SITE_CHARTS = chartsView("call_site", "extract.order", [
  chartCard({
    classifier_id: "c-frustration",
    headline: { value: 0.072, delta: 0.03 },
    baseline: { calls: 1000, failures: 42, rate: 0.042, pinned: false, p50: null, p95: null },
    points: dailyPoints((i) => ({ checked: i === 3 ? 0 : 100, flagged: i % 9 })),
    cases: {
      open_cases: 1,
      spans: [
        {
          finding_id: "f1",
          case_id: "case-1",
          case_reference: "C-43",
          case_title: "Users on extract.order grew frustrated",
          case_state: "open",
          start_at: "2026-10-04T09:00:00Z",
          end_at: null,
          resolution: null,
          disposition: null,
        },
      ],
    },
  }),
  chartCard({
    classifier_id: "c-duration",
    classifier_key: "duration_drift",
    name: "Duration Drift",
    kind: "range",
    measure: "turn_duration",
    unit: "ms",
    learning: { learned: 34, needed: 100 },
    headline: { value: 16_500, delta: null },
    points: dailyPoints((i) => (i < 20 ? { n: 0 } : { n: 40, p50: 4_000 + i * 10, p95: 11_000 + i * 50 })),
  }),
  chartCard({
    classifier_id: "c-secret",
    classifier_key: "secret_leak",
    name: "Secret Leak",
    kind: "count",
    unit: "count",
    headline: { value: 3, delta: null },
    arming: { threshold: 1, window_seconds: 86_400, basis: "event_count", confidence: "high" },
    points: sixHourPoints((i) => ({ count: i === 80 ? 2 : 0, total: i === 80 ? 3 : 0, reached: i >= 80 && i < 84 })),
  }),
]);

const TOOL_CHARTS = chartsView("tool", "tool:search_orders", [
  chartCard({ classifier_id: "c-tool", classifier_key: "tool_error", name: "Tool Errors", points: dailyPoints(() => ({ checked: 30, flagged: 1 })) }),
]);

/** One detail route on a real payload: its manifest entry, the reads it answers, and the heading it must draw. */
const DETAIL_FIXTURES: {
  name: string;
  path: string;
  overrides: Record<string, () => Promise<unknown>>;
  heading: RegExp;
}[] = [
  {
    name: "real charts for a call site and a tool",
    path: "classifiers",
    overrides: {
      getClassifierChartScopes: resolved(CHART_SCOPES),
      getClassifierCharts: (scope?: unknown) =>
        Promise.resolve(scope && typeof scope === "object" && "tool" in scope ? TOOL_CHARTS : CALL_SITE_CHARTS),
    },
    heading: /^Classifiers$/,
  },
  {
    name: "a secret-leak case",
    path: "cases/:caseId",
    overrides: {
      getCase: resolved(
        caseDetail("secret_leak", "OpenAI key in extract.order output", { secret_leak: SECRET_LEAK }),
      ),
      getBehaviorFindingEvidence: resolved(WITNESS_EVIDENCE),
    },
    heading: /OpenAI key in extract\.order output/,
  },
  {
    name: "a malformed-output case",
    path: "cases/:caseId",
    overrides: {
      getCase: resolved(
        caseDetail("malformed_output", "extract.order outputs failing their schema", {
          malformed_output: MALFORMED_OUTPUT,
        }),
      ),
      getBehaviorFindingEvidence: resolved(WITNESS_EVIDENCE),
      getMalformedOutputs: resolved(MALFORMED_OUTPUTS),
    },
    heading: /extract\.order outputs failing their schema/,
  },
  {
    name: "a secret-leak finding",
    path: "classifiers/findings/:findingId",
    overrides: {
      getBehaviorFinding: resolved(findingDetail("secret_leak", "armed_window", { secretLeak: SECRET_LEAK })),
      getBehaviorFindingEvidence: resolved(WITNESS_EVIDENCE),
    },
    heading: /openai_api_key in extract\.order output/,
  },
  {
    name: "a malformed-output finding",
    path: "classifiers/findings/:findingId",
    overrides: {
      getBehaviorFinding: resolved(findingDetail("malformed_output", "malformed_rate", { malformedOutput: MALFORMED_OUTPUT })),
      getBehaviorFindingEvidence: resolved(WITNESS_EVIDENCE),
      getMalformedOutputs: resolved(MALFORMED_OUTPUTS),
    },
    heading: /Schema failure rate 2\.00% → 17\.00%/,
  },
  {
    name: "a chat prompt with two versions",
    path: "prompts/:promptId",
    overrides: { getPrompt: resolved(promptDetail()), getPromptVersion: resolved(promptVersion()) },
    heading: /^support\/greeting$/,
  },
  {
    name: "a finished RCA report",
    path: "rca/:reportId",
    overrides: { getRcaReport: resolved(FINISHED_RCA) },
    heading: /RCA \(root-cause analysis\): extract\.order/,
  },
  {
    name: "the funnel and the issue list of the Users page",
    path: "users",
    overrides: { getEndUsersOverview: resolved(overview()), getEndUserIssues: resolved(ISSUE_LIST) },
    heading: /^Users$/,
  },
  {
    name: "the C-118 issue with its curve",
    path: "users/issues/:caseId",
    overrides: { getEndUsersOverview: resolved(overview()), getEndUserIssue: resolved(C118_ISSUE) },
    heading: /^Agent forgets facts the user shared in earlier chats$/,
  },
  {
    name: "the funnel's stages and a page of user IDs",
    path: "users/ids",
    overrides: { getEndUsersOverview: resolved(overview()), getEndUserIds: resolved(STOPPED_IDS) },
    heading: /^Active$/,
  },
  {
    name: "the default dashboard with data in every widget",
    path: "metrics",
    overrides: { queryMetrics: (req?: unknown) => Promise.resolve(resultFor(req as MetricsQueryRequest)) },
    heading: /^Metrics$/,
  },
];

// ---- rendering ----------------------------------------------------------------------------------

/** The router's path after the last render; it draws nothing, so a mount still waits for the view's own text. */
let renderedPath = "";
function LocationProbe() {
  renderedPath = useLocation().pathname;
  return null;
}

function renderApp(url: string) {
  renderedPath = "";
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <DensityProvider className="contents">
          <ChartPaletteProvider>
            <MemoryRouter initialEntries={[url]}>
              <App />
              <LocationProbe />
            </MemoryRouter>
          </ChartPaletteProvider>
        </DensityProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

// Eagerly import every view once. Behind a MemoryRouter the production preload never fires, so a cold lazy import
// could still be in flight when the page looks settled. Test files are excluded: importing one would run its
// vi.mock() calls here.
const VIEW_MODULES = import.meta.glob(["./views/**/*.tsx", "!./views/**/*.test.tsx"]);

/** Mounts the real App at `url` and waits until the view has settled; throws if it never does. */
async function mountAndSettle(url: string): Promise<HTMLElement> {
  const { container, queryClient } = renderApp(url);

  await waitFor(
    () => {
      expect(container.textContent?.trim().length ?? 0).toBeGreaterThan(0);
    },
    { timeout: 5000 },
  );
  // Settled means the view's Suspense fallback ("Loading view") is gone, react-query is idle, and the query cache has
  // not changed for QUIET_MS; one idle snapshot can fall between two state changes of one query. Each poll is its own
  // short act() scope: React flushes queued work, including lazy imports, as a scope exits, and one long waitFor-
  // style act parked the imports so most routes asserted against a spinner.
  const QUIET_MS = 60;
  const TIMEOUT_MS = 5000;
  const snapshotQueries = () =>
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => [q.queryHash, q.state.status, q.state.fetchStatus])
        .sort(),
    );
  let lastSnapshot = snapshotQueries();
  let quietSince = Date.now();
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const suspended = container.querySelector('[aria-label="Loading view"]') !== null;
    const busy = queryClient.isFetching() > 0 || queryClient.isMutating() > 0;
    const snapshot = snapshotQueries();
    if (suspended || busy || snapshot !== lastSnapshot) {
      lastSnapshot = snapshot;
      quietSince = Date.now();
    }
    if (!suspended && Date.now() - quietSince >= QUIET_MS) break;
    if (Date.now() > deadline) {
      throw new Error(
        `route never settled while mounting ${url} (view still suspended: ${suspended}, react-query busy: ${busy})`,
      );
    }
  }
  return container;
}

describe("route manifest render smoke test", () => {
  beforeAll(async () => {
    await Promise.all(Object.values(VIEW_MODULES).map((load) => load()));
    // Bug: a view whose chunk main.tsx already warmed never renders, while every cold one mounts here. So warm every
    // chunk App registers before the first mount, and those views take the warm path.
    VIEWS.forEach((v) => preloadRouteChunk(resolveUrl(v.fullPath)));
  });

  it("has a distinct fullPath for every view entry (proves the collision fix, not just trusts it)", () => {
    const fullPaths = VIEWS.map((v) => v.fullPath);
    expect(new Set(fullPaths).size).toBe(fullPaths.length);
  });

  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  const unexpectedErrors: string[] = [];

  beforeEach(() => {
    currentProjectApiOverrides = {};
    currentOrgApiOverrides = {};
    unexpectedErrors.length = 0;
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      if (!isAllowlisted(args)) {
        unexpectedErrors.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
      }
    });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  for (const view of VIEWS) {
    const url = resolveUrl(view.fullPath);
    it(`mounts ${view.fullPath} (raw path "${view.path}") -> ${url}`, async () => {
      currentProjectApiOverrides = { ...SHELL_CHROME_OVERRIDES, ...(VIEW_OVERRIDES[view.path] ?? {}) };
      currentOrgApiOverrides = { ...(VIEW_ORG_OVERRIDES[view.path] ?? {}) };

      await mountAndSettle(url);

      expect(unexpectedErrors, `unexpected console.error while mounting ${url}:\n${unexpectedErrors.join("\n")}`).toEqual([]);
    });
  }

  // Bug: a crash in the success render of the case, finding or RCA page ships green, because the loop reaches them
  // only with ids that 404.
  for (const fixture of DETAIL_FIXTURES) {
    const view = VIEWS.find((v) => v.path === fixture.path);
    it(`mounts ${fixture.path} on ${fixture.name} and draws its heading`, async () => {
      if (!view) throw new Error(`no manifest view with raw path ${fixture.path}`);
      const url = resolveUrl(view.fullPath);
      currentProjectApiOverrides = { ...SHELL_CHROME_OVERRIDES, ...VIEW_OVERRIDES[fixture.path], ...fixture.overrides };

      const container = await mountAndSettle(url);

      within(container).getByRole("heading", { level: 1, name: fixture.heading });
      expect(unexpectedErrors, `unexpected console.error while mounting ${url}:\n${unexpectedErrors.join("\n")}`).toEqual([]);
    });
  }

  // The switcher renders on every page, so an Organizations section here would be far more visible than NewOrg ever
  // was.
  // Bug: the Users links are relative and resolve against ProjectShell's nested routes, so a link that works in the
  // page's own test can still leave the project, or point at the wrong page, in the real app.
  it("links the Users page to its ID list and its issue pages inside the project", async () => {
    const view = VIEWS.find((v) => v.path === "users")!;
    const url = resolveUrl(view.fullPath);
    currentProjectApiOverrides = {
      ...SHELL_CHROME_OVERRIDES,
      getEndUsersOverview: resolved(overview()),
      getEndUserIssues: resolved(ISSUE_LIST),
    };

    const container = await mountAndSettle(url);

    const href = (name: string | RegExp) => within(container).getByRole("link", { name }).getAttribute("href");
    expect(href("See user IDs →")).toBe(`${url}/ids`);
    expect(href(/^Probably stopped/)).toBe(`${url}/ids?stage=stopped`);
    expect(href(/^Agent forgets facts/)).toBe(`${url}/issues/C-118`);
    expect(unexpectedErrors).toEqual([]);
  });

  // Bug: the issue page's way back resolves against its own nested path and lands on users/issues/users.
  it("leads the issue page back to Users and on to its case", async () => {
    const view = VIEWS.find((v) => v.path === "users/issues/:caseId")!;
    currentProjectApiOverrides = {
      ...SHELL_CHROME_OVERRIDES,
      getEndUsersOverview: resolved(overview()),
      getEndUserIssue: resolved(C118_ISSUE),
    };

    const container = await mountAndSettle(resolveUrl(view.fullPath));

    const project = `/orgs/${FAKE_ORG.slug}/projects/${FAKE_PROJECT.slug}`;
    const trail = within(container).getByRole("navigation", { name: "Breadcrumb" });
    expect(within(trail).getByRole("link", { name: "Users" }).getAttribute("href")).toBe(`${project}/users`);
    expect(within(container).getByRole("link", { name: "Open case C-118" }).getAttribute("href")).toBe(
      `${project}/cases/${C118_ISSUE.case_id}`,
    );
    expect(unexpectedErrors).toEqual([]);
  });

  it("sidebar switcher has no Organizations section or New-organization action", async () => {
    currentProjectApiOverrides = { ...SHELL_CHROME_OVERRIDES };
    const url = resolveUrl("/orgs/:orgSlug/projects/:projectSlug/triage");
    const { container } = renderApp(url);

    // Wait for the switcher itself: a text check passes on ProjectShell's transient loading screen.
    await waitFor(() => {
      expect(container.querySelector('button[aria-haspopup="menu"]'), "project switcher button not found").toBeTruthy();
    });
    const switcherButton = container.querySelector('button[aria-haspopup="menu"]');
    // Click opens the dropdown reliably; a synthetic mouseenter does not.
    (switcherButton as HTMLButtonElement).click();

    await waitFor(() => {
      // Projects must render, so a missing Organizations heading means no section, not an unopened menu.
      expect(container.textContent).toContain("Projects");
    });

    expect(container.textContent).not.toContain("Organizations");
    expect(container.textContent).not.toContain("New organization");
  });

  // Bug: the notifications page reachable by URL while alerting is off, showing settings that deliver nothing.
  it("does not open the notifications page while alerting is off", async () => {
    const listAlertRules = vi.fn(EMPTY);
    currentProjectApiOverrides = { ...SHELL_CHROME_OVERRIDES, ...VIEW_OVERRIDES.notifications, listAlertRules };

    await mountAndSettle(resolveUrl("/orgs/:orgSlug/projects/:projectSlug/settings/notifications"));

    expect(listAlertRules).not.toHaveBeenCalled();
  });

  // Bug: the Prompts page reachable by URL while prompt management is off, where every one of its reads is refused.
  it("does not open the prompts page while prompt management is off", async () => {
    const listPromptLevel = vi.fn(() => Promise.resolve(EMPTY_PROMPT_LEVEL));
    vi.mocked(mockedAuth.getCapabilities).mockResolvedValueOnce({
      capabilities: { ...OPEN_EDITION_CAPABILITIES, prompt_management_enabled: false },
    });
    currentProjectApiOverrides = { ...SHELL_CHROME_OVERRIDES, ...VIEW_OVERRIDES.prompts, listPromptLevel };

    const container = await mountAndSettle(resolveUrl("/orgs/:orgSlug/projects/:projectSlug/prompts"));

    within(container).getByRole("heading", { level: 1, name: "Triage" });
    expect(listPromptLevel).not.toHaveBeenCalled();
  });
});

/*
 * Where the app sends a visitor before any view mounts. Bugs: a signed-in user with no organization left on a blank
 * screen, an org's only real project confused with its sample, and a project with no tagged span shown the shell
 * instead of the connect gate.
 */
describe("app entry redirects", () => {
  afterEach(() => {
    currentProjectApiOverrides = {};
  });

  // Not to /login: that sends a signed-in visitor back to the root, which sent them there, forever.
  it("tells a signed-in user who belongs to no organization so, and lets them sign out", async () => {
    vi.mocked(mockedAuth.me).mockResolvedValueOnce({ ...FAKE_ME, orgs: [] });
    const { container } = renderApp("/");

    await waitFor(() => expect(container.textContent).toContain("not a member of any organization"));
    // Signing in again mints a personal organization, so an invitation is not what they need.
    expect(container.textContent).toContain("Sign out and sign in again to get your own organization.");
    expect(mockedAuth.mode).not.toHaveBeenCalled();

    vi.mocked(mockedAuth.logout).mockResolvedValueOnce({ frontendUrl: "about:blank" });
    within(container).getByRole("button", { name: "Sign out" }).click();
    await waitFor(() => expect(mockedAuth.logout).toHaveBeenCalled());
  });

  it("sends an organization whose only project is the sample to create a real one", async () => {
    vi.mocked(mockedAuth.listProjects).mockResolvedValueOnce([{ ...FAKE_PROJECT, deleting_at: null, settings: '{"sample": true}' }]);
    const { container } = renderApp("/orgs/fake-orgSlug");

    await waitFor(() => expect(container.textContent).toContain("New project"));
  });

  it("puts a project with no tagged span behind the connect gate", async () => {
    currentProjectApiOverrides = {
      ...SHELL_CHROME_OVERRIDES,
      substrateStatus: () => Promise.resolve({ ...CONNECTED_SUBSTRATE_STATUS, has_tagged_span: false, tagged_spans: 0 }),
    };
    const { container } = renderApp(resolveUrl("/orgs/:orgSlug/projects/:projectSlug/triage"));

    await waitFor(() => expect(container.textContent).toContain("Connect your traces"));
    expect(container.querySelector('button[aria-haspopup="menu"]')).toBeNull();
  });

  // Bug: a bookmark to the page's old name lands on Triage through the catch-all, or loops, instead of on Metrics.
  it("sends the page's old address to Metrics", async () => {
    currentProjectApiOverrides = { ...SHELL_CHROME_OVERRIDES, ...VIEW_OVERRIDES.metrics };
    renderApp(resolveUrl("/orgs/:orgSlug/projects/:projectSlug/vitals"));

    await waitFor(() => expect(renderedPath).toBe(resolveUrl("/orgs/:orgSlug/projects/:projectSlug/metrics")));
  });
});
