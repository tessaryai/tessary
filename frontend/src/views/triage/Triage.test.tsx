// SPDX-License-Identifier: Apache-2.0
/*
 * Triage, the front door. The bugs worth catching: a row that opens another case, a lens that shows
 * the wrong bucket or cannot be left, an empty lens that says nothing, the analysis's summary
 * printed as a certainty, a pulse strip that disagrees with Metrics about spend or latency, and a
 * findings list that shows a finding already in Cases, drops one that is not, or opens the wrong page; and a user IDs
 * chip put on another case's row, a loss mark without evidence of loss, or cases reordered by the users they hit.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectApi } from "../../api/client";
import type { BehaviorFinding, Case, MetricsQueryRequest, TriageView } from "../../api/types";
import { currentLocation, pending, renderRoute } from "../../test/render";
import { GROUNDEDNESS_CASE_DETAIL } from "../../test/groundednessFixtures";
import { totalResult } from "../../test/metricsFixtures";
import { Triage } from "./Triage";
import { TRIAGE_POLL_MS } from "../classifiers/shared";
import { RUN_POLL_MS } from "../components/runWords";
import { api } from "../../test/api";
import { HIT_COUNTS } from "../../test/usersFixtures";
import { endUserQueries } from "../users/usersQueries";
import { TRIAGE_FOOTER } from "../users/usersWords";

vi.mock("../../tenant/TenantContext", () => import("../../test/api"));
vi.mock("../../capabilities/useCapabilities", () => ({ useCapabilities: () => ({ isEnabled: () => true }) }));

const kase = (id: string, over: Partial<Case> = {}): Case => ({
  ...GROUNDEDNESS_CASE_DETAIL.case,
  id,
  reference: `CASE-${id}`,
  title: `Case ${id}`,
  opened_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...over,
});
const WATCHING = { traces_total: 100, open_findings: 0, classifiers: 3, call_sites: 2 } as TriageView["watching"];
const triage = (over: Partial<TriageView> = {}): TriageView => ({
  cases: [
    kase("a", { rca_verdict: "inconclusive", cause: "a prompt change" }),
    kase("b", { rca_verdict: null, call_site_id: null }),
  ],
  recently_resolved: [
    kase("r", { state: "resolved", title: "A resolved case", resolved_at: new Date(Date.now() - 2 * 60_000).toISOString() }),
  ],
  watching: WATCHING,
  ...over,
});
const pulse = (usd: number | null, p95: number | null, prevUsd: number | null, prevP95: number | null) => ({
  spend: totalResult("llm_calls", { cost_usd: usd, usd_per_trace: null }, 1, { cost_usd: prevUsd, usd_per_trace: null }),
  p95: totalResult("traces", { latency_p95_ms: p95 }, 1, { latency_p95_ms: prevP95 }),
});
const answerPulse = (current: ReturnType<typeof pulse>) =>
  api.queryMetrics.mockImplementation((req: MetricsQueryRequest) =>
    Promise.resolve(req.view === "traces" ? current.p95 : current.spend),
  );

beforeEach(() => {
  api.getTriage.mockResolvedValue(triage());
  answerPulse(pulse(512.4, 4200, 399.06, 4496.8));
  api.getModelSettings.mockResolvedValue({ configured_providers: ["anthropic"] });
  api.onboarding.mockResolvedValue({ stage: "case" });
  api.listBehaviorFindings.mockResolvedValue({ findings: [] });
  api.getEndUserHitCounts.mockResolvedValue({ cases: [] });
});

const renderPage = () => renderRoute(<Triage />, { route: "/orgs/acme/projects/default/triage" });
const lens = (name: RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const section = (title: string) => screen.getByRole("heading", { level: 2, name: title }).closest("section")!;

// Bug: the page still titled "Cases", or the lens buttons left in the page header where they read as
// filters for the findings too.
it("the page: is titled Triage, with the case lenses in the Cases section and Findings below it", async () => {
  renderPage();

  await screen.findByText("Case a");
  expect(screen.getByRole("heading", { level: 1, name: "Triage" })).toBeTruthy();
  const cases = section("Cases");
  expect(within(cases).getByRole("button", { name: /Closed 7d · 1/ })).toBeTruthy();
  expect(within(section("Findings")).queryByRole("button", { name: /Closed/ })).toBeNull();
  expect(cases.compareDocumentPosition(section("Findings")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

describe("the open cases", () => {
  /** Catches a "Likely:" prefix on a summary that already says whether anything was proven. */
  it("prints the summary as the analysis wrote it, proven or not", async () => {
    api.getTriage.mockResolvedValue(
      triage({
        cases: [
          kase("p", { rca_verdict: "behavior_change", cause: "The prompt dropped the sku field." }),
          kase("u", { rca_verdict: "inconclusive", cause: "No change was located." }),
        ],
      }),
    );
    renderPage();

    const p = (await screen.findByText("Case p")).closest("button")!;
    const u = screen.getByText("Case u").closest("button")!;
    expect(p.textContent).toContain("The prompt dropped the sku field.");
    expect(u.textContent).toContain("No change was located.");
    expect(p.textContent).not.toContain("Likely:");
    expect(u.textContent).not.toContain("Likely:");
  });

  it("lists each case with its summary and where it happened, and opens the one pressed", async () => {
    renderPage();

    const a = (await screen.findByText("Case a")).closest("button")!;
    expect(a.textContent).toContain("a prompt change");
    expect(a.textContent).toContain("CASE-a");
    expect(a.textContent).toContain("support-agent");
    expect(a.textContent).toContain("5m ago");
    const b = screen.getByText("Case b").closest("button")!;
    expect(b.textContent).not.toContain("support-agent");
    // Reference, classifier, and age: no separator left dangling for the call site it does not have.
    expect(b.textContent!.match(/·/g)).toHaveLength(2);
    expect(a.textContent!.match(/·/g)).toHaveLength(3);
    expect(screen.getByText(/Closed 7d · 1/, { selector: "p" })).toBeTruthy();

    fireEvent.click(b);
    expect(currentLocation()).toBe("/orgs/acme/projects/default/cases/b");
  });

  it("says why the queue could not be read", async () => {
    api.getTriage.mockRejectedValue(new Error("triage unavailable"));
    renderPage();

    expect(await screen.findByText("triage unavailable")).toBeTruthy();
  });

  // Bug: a watched project with nothing open shows two empty tables, and loses the pipeline that proves its
  // traces are arriving and being evaluated.
  it("shows the pipeline and no tables while no case or finding is open", async () => {
    api.getTriage.mockResolvedValue(triage({ cases: [] }));
    renderPage();

    expect(await within(section("Cases")).findByText("Nothing to review")).toBeTruthy();
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "Findings" })).toBeNull();
  });

  // Bug: open findings with no case get the full-page setup screen in place of the Cases list, pushing the
  // findings out of sight.
  it("says nothing needs you above the findings once a finding is open and no case is", async () => {
    api.getTriage.mockResolvedValue(
      triage({ cases: [], watching: { ...WATCHING, open_findings: 1 } as TriageView["watching"] }),
    );
    api.listBehaviorFindings.mockResolvedValue({ findings: [finding("a")] });
    renderPage();

    expect(await within(section("Cases")).findByText("Nothing needs you.")).toBeTruthy();
    expect(screen.queryByText("No open cases")).toBeNull();
    expect(await within(section("Findings")).findByText("Finding a")).toBeTruthy();
  });

  // Bug: the setup screen dropped with the empty list, so a project with no classifier running reads as all
  // clear and is never told what to do next; or a stopped exporter hidden behind "Nothing needs you.", which reads
  // as all clear while nothing arrives.
  it.each([
    ["while a stage still needs action", { classifiers: 0 }, "No classifiers running"],
    ["when traces have stopped, even with every stage running", { traces_last_day: 0 }, /No traces have arrived in the last 24 hours/],
  ])("keeps the setup screen in the Cases section %s", async (_, watching, said) => {
    api.getTriage.mockResolvedValue(triage({ cases: [], watching: { ...WATCHING, ...watching } as TriageView["watching"] }));
    renderPage();

    expect(await within(section("Cases")).findByText(said)).toBeTruthy();
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "Findings" })).toBeNull();
  });
});

describe("the case marks", () => {
  afterEach(() => vi.useRealTimers());

  // Bug: a case whose RCA waits, runs or stopped looked the same in the list as one never analyzed.
  it("a case row shows a ring while RCA is queued, a spinner while it runs and a red dot when it stopped; nothing otherwise", async () => {
    const since = new Date(Date.now() - 3 * 60_000).toISOString();
    api.getTriage.mockResolvedValue(triage({
      cases: [
        kase("q", { rca_run_state: "queued", rca_run_since: since }),
        kase("r", { rca_run_state: "running", rca_run_since: since }),
        kase("s", { rca_run_state: "stopped", rca_run_since: since }),
        kase("n", { rca_run_state: null, rca_verdict: null }),
        kase("d", { rca_run_state: null }),
      ],
    }));
    renderPage();

    const row = async (id: string) => (await screen.findByText(`Case ${id}`)).closest("button")!.parentElement!;
    expect(within(await row("q")).getByRole("img", { name: "RCA queued" })).toBeTruthy();
    const running = within(await row("r")).getByRole("img", { name: "RCA running" });
    expect(within(await row("s")).getByRole("img", { name: "RCA stopped" })).toBeTruthy();
    for (const id of ["n", "d"]) expect(within(await row(id)).queryByRole("img", { name: /^RCA / })).toBeNull();

    fireEvent.mouseEnter(running.parentElement!);
    expect(screen.getByRole("tooltip").textContent).toBe("RCA running · 3m");
  });

  // Bug: the list kept a running mark after the RCA ended, or read the queue every few seconds for ever.
  it("the cases list reads again while an RCA is queued or running and stops when none is", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.getTriage
      .mockResolvedValueOnce(triage({ cases: [kase("a", { rca_run_state: "running" })] }))
      .mockResolvedValue(triage({ cases: [kase("a", { rca_run_state: null })] }));
    renderPage();
    expect(await screen.findByRole("img", { name: "RCA running" })).toBeTruthy();

    await act(() => vi.advanceTimersByTimeAsync(RUN_POLL_MS));

    await waitFor(() => expect(screen.queryByRole("img", { name: "RCA running" })).toBeNull());
    const reads = api.getTriage.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(RUN_POLL_MS * 3));
    expect(api.getTriage.mock.calls.length).toBe(reads);
  });
});

describe("the user IDs hit", () => {
  /** The six open cases of the Triage design, in the order the cases read ranks them. */
  const BOARD_CASES = HIT_COUNTS.cases.map((h) => kase(h.case_id, { reference: h.case_ref, title: `Case ${h.case_ref}` }));
  const caseRow = (ref: string) => screen.getByText(`Case ${ref}`).closest("button")!.parentElement!;

  beforeEach(() => {
    api.getTriage.mockResolvedValue(triage({ cases: BOARD_CASES }));
  });

  // T2. Bug: chips joined to rows by position, so a count or a loss lands on another case's row.
  it("lossMark_onlyWithEvidenceOfLoss: about 23 lost (11 to 35) in red on the C-118 row, none on the others", async () => {
    api.getEndUserHitCounts.mockResolvedValue({ cases: [...HIT_COUNTS.cases].reverse() });
    renderPage();

    const loss = await screen.findByText("about 23 lost (11 to 35)");
    expect(loss.className).toContain("text-error");
    expect(within(caseRow("C-118")).getByText("about 23 lost (11 to 35)")).toBe(loss);
    expect(within(caseRow("C-118")).getByText("112 user IDs hit")).toBeTruthy();
    for (const h of HIT_COUNTS.cases.slice(1)) {
      const row = caseRow(h.case_ref);
      expect(within(row).getByText(`${h.user_ids_hit} user IDs hit`)).toBeTruthy();
      expect(within(row).queryByText(/lost/)).toBeNull();
    }
  });

  // T4. Bug: the list reordered by user IDs hit or by loss, or the footer that says it is not left out.
  it("orderOfCases_doesNotChange: rows keep the cases order, with the footer line under the list", async () => {
    api.getEndUserHitCounts.mockResolvedValue({ cases: [...HIT_COUNTS.cases].reverse() });
    renderPage();
    await screen.findByText("208 user IDs hit");

    const titles = within(section("Cases"))
      .getAllByText(/^Case C-/)
      .map((t) => t.textContent);
    expect(titles).toEqual(["Case C-118", "Case C-125", "Case C-121", "Case C-119", "Case C-127", "Case C-123"]);
    const footer = screen.getByText(TRIAGE_FOOTER);
    expect(caseRow("C-123").compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // T5. Bug: a failed hit-count read replaces the cases with an error, or leaves a footer about chips that are not there.
  it("chipReadFailure_doesNotBreakTheList", async () => {
    api.getEndUserHitCounts.mockRejectedValue(new Error("hit counts unavailable"));
    const { queryClient } = renderPage();

    await screen.findByText("Case C-118");
    const key = endUserQueries.hitCounts(api as unknown as ProjectApi).queryKey;
    await waitFor(() => expect(queryClient.getQueryState(key)?.status).toBe("error"));
    expect(within(section("Cases")).getAllByText(/^Case C-/)).toHaveLength(6);
    expect(screen.queryByText(/user IDs hit/)).toBeNull();
    expect(screen.queryByText("hit counts unavailable")).toBeNull();
    expect(screen.queryByText(TRIAGE_FOOTER)).toBeNull();
  });

  // Bug: the chip sits inside the row button, so pressing it opens the case and a keyboard cannot reach it.
  it("opens the case from its title and the Users view from its chip", async () => {
    api.getEndUserHitCounts.mockResolvedValue(HIT_COUNTS);
    renderPage();

    const chip = await screen.findByRole("link", { name: /112 user IDs hit/ });
    expect(chip.closest("button")).toBeNull();
    expect(chip.getAttribute("href")).toBe("/orgs/acme/projects/default/users/issues/01JCASEC118");
    fireEvent.click(screen.getByText("Case C-125"));
    expect(currentLocation()).toBe("/orgs/acme/projects/default/cases/01JCASEC125");
  });
});

// Bug: the row was one button, then the RCA mark and the row's right edge moved outside it, so pressing them opened
// nothing although the whole row still lit up on hover.
describe("the row outside its button", () => {
  it("opens the case from the RCA mark, and the chip still opens the Users view", async () => {
    api.getTriage.mockResolvedValue(triage({ cases: [kase("m", { rca_run_state: "running", rca_run_since: null })] }));
    api.getEndUserHitCounts.mockResolvedValue({
      cases: [{ ...HIT_COUNTS.cases[0], case_id: "m", case_ref: "CASE-m" }],
    });
    renderPage();

    const row = (await screen.findByText("Case m")).closest("button")!.parentElement!;
    const mark = row.lastElementChild!;
    expect(mark.closest("button")).toBeNull();
    fireEvent.click(mark);
    expect(currentLocation()).toBe("/orgs/acme/projects/default/cases/m");

    fireEvent.click(within(row).getByRole("link"));
    expect(currentLocation()).toBe("/orgs/acme/projects/default/users/issues/m");
  });
});

describe("the lenses", () => {
  it("switches to the closed bucket and back, pressed while it shows", async () => {
    renderPage();
    await screen.findByText("Case a");

    fireEvent.click(lens(/Closed 7d · 1/));
    const resolved = screen.getByText("A resolved case").closest("button")!;
    expect(resolved.textContent).toContain("closed 2m ago");
    expect(screen.queryByText("Case a")).toBeNull();
    expect(lens(/Closed 7d · 1/).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(lens(/Closed 7d · 1/));
    expect(screen.getByText("Case a")).toBeTruthy();
    expect(lens(/Closed 7d · 1/).getAttribute("aria-pressed")).toBe("false");
  });

  it("says when a lens has nothing in it", async () => {
    api.getTriage.mockResolvedValue(triage({ recently_resolved: [] }));
    renderPage();
    await screen.findByText("Case a");

    fireEvent.click(lens(/Closed 7d · 0/));
    expect(screen.getByText("No cases closed in the last 7 days.")).toBeTruthy();
  });

  it("dates a resolved case from when it opened if it carries no resolution time", async () => {
    api.getTriage.mockResolvedValue(
      triage({ recently_resolved: [kase("r", { state: "resolved", title: "A resolved case", resolved_at: null })] }),
    );
    renderPage();
    await screen.findByText("Case a");

    fireEvent.click(lens(/Closed 7d · 1/));
    expect(screen.getByText("A resolved case").closest("button")!.textContent).toContain("closed 5m ago");
  });
});

describe("the pulse strip", () => {
  // Bug: the strip asks for another window, measure or comparison than the default Spend and p95 tiles, so
  // Triage and Metrics print different figures for the same week.
  it("prints spend and latency with their deltas, from the same reads as the Metrics tiles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-18T09:58:48Z"));
    renderPage();

    expect(await screen.findByText("$512")).toBeTruthy();
    expect(screen.getByText("Metrics 7d")).toBeTruthy();
    expect(screen.getByText("+28%")).toBeTruthy();
    expect(screen.getByText("4.2s")).toBeTruthy();
    expect(screen.getByText("-7%")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Metrics" }).getAttribute("href")).toBe(
      "/orgs/acme/projects/default/metrics",
    );
    const window = { from: "2026-10-11T10:00:00.000Z", to: "2026-10-18T10:00:00.000Z" };
    const ask = { dimension: null, filters: null, ...window, granularity: null, top_n: null, compare: "previous_window" };
    expect(api.queryMetrics).toHaveBeenCalledTimes(2);
    expect(api.queryMetrics).toHaveBeenCalledWith({ view: "llm_calls", measures: ["cost_usd", "usd_per_trace"], ...ask });
    expect(api.queryMetrics).toHaveBeenCalledWith({ view: "traces", measures: ["latency_p95_ms"], ...ask });
  });

  it("prints a fast p95 in milliseconds and dashes what it has not measured", async () => {
    answerPulse(pulse(3, 850, null, 850));
    renderPage();
    expect(await screen.findByText("850ms")).toBeTruthy();
    expect(screen.getByText("$3.00")).toBeTruthy();
    expect(screen.getByText("—")).toBeTruthy();
    expect(screen.getByText("0%")).toBeTruthy();
    cleanup();

    answerPulse(pulse(3, null, null, null));
    renderPage();
    await screen.findByText("$3.00");
    expect(screen.getAllByText("—")).toHaveLength(3);
  });

  it("draws no strip until the metrics arrive", async () => {
    api.queryMetrics.mockReturnValue(pending());
    renderPage();
    await screen.findByText("Case a");

    expect(screen.queryByText("Metrics 7d")).toBeNull();
  });
});

const finding = (id: string, over: Partial<BehaviorFinding> = {}) =>
  ({
    id,
    title: `Finding ${id}`,
    detector: "cost_drift",
    callSiteId: "support-agent",
    firstSeenAt: new Date(Date.now() - 3 * 60_000).toISOString(),
    triageStatus: "pending", triageAction: null, triageVerdict: null, humanVerdictAt: null, caseId: null, ...over,
  }) as BehaviorFinding;

describe("the findings", () => {
  afterEach(() => vi.useRealTimers());

  // Findings is drawn once the case queue has said something is open, so wait for the cases first.
  const renderLoaded = async () => {
    renderPage();
    await screen.findByText("Case a");
  };

  // Bug: a closed finding, or one that already became a case, listed again under Findings; or a sound finding
  // still waiting for its case dropped from both lists.
  it("lists the open findings that are not yet a case, with their classifier, call site and triage", async () => {
    api.listBehaviorFindings.mockResolvedValue({
      findings: [
        finding("a"),
        finding("b", { triageStatus: "done", triageVerdict: "negative", triageAction: "closed" }),
        finding("c", { detector: "tool_error", callSiteId: "__unattributed__", triageStatus: "failed" }),
        finding("d", { triageStatus: "done", triageVerdict: "positive", triageAction: "opened_case", caseId: "case-d" }),
        finding("e", { triageStatus: "done", triageVerdict: "positive", triageAction: "opened_case", caseId: null }),
        finding("f", { triageStatus: "in_flight", callSiteId: null }),
      ],
    });
    await renderLoaded();

    const findings = section("Findings");
    const a = (await within(findings).findByText("Finding a")).closest("tr")!;
    expect(within(findings).getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
      "Finding",
      "Classifier",
      "Call site",
      "Triage",
      "First seen",
      "",
    ]);
    expect(within(a).getAllByRole("cell").map((c) => c.textContent).slice(0, 5)).toEqual([
      "Finding a",
      "Cost drift",
      "support-agent",
      "Pending",
      "3m ago",
    ]);
    expect(within(findings).getByText("4")).toBeTruthy();
    expect(within(findings).queryByText("Finding b")).toBeNull();
    expect(within(findings).queryByText("Finding d")).toBeNull();
    expect(within(findings).getByText("Finding e").closest("tr")!.textContent).toContain("Positive");
    expect(within(findings).getByText("Finding f").closest("tr")!.textContent).toContain("Triaging");
    const c = within(findings).getByText("Finding c").closest("tr")!;
    expect(within(c).getAllByRole("cell")[2].textContent).toBe("–");
    expect(api.listBehaviorFindings).toHaveBeenCalledWith();
  });

  // Bug: an icon in the triage column, where the design reads the state as text only, red for a run that stopped.
  it("the triage column is text only, red for blocked and failed", async () => {
    api.listBehaviorFindings.mockResolvedValue({
      findings: [
        finding("p"),
        finding("r", { triageStatus: "retrying" }),
        finding("b", { triageStatus: "blocked" }),
        finding("x", { triageStatus: "failed" }),
      ],
    });
    await renderLoaded();

    const findings = section("Findings");
    await within(findings).findByText("Finding x");
    const triageCell = (id: string) => within(within(findings).getByText(`Finding ${id}`).closest("tr")!).getAllByRole("cell")[3];
    expect(triageCell("p").querySelector("svg")).toBeNull();
    expect(within(triageCell("p")).getByText("Pending").className).toContain("text-muted");
    expect(within(triageCell("r")).getByText("Retrying").className).toContain("text-muted");
    for (const [id, words] of [["b", "Triage blocked"], ["x", "Triage failed"]]) {
      expect(triageCell(id).querySelector("svg")).toBeNull();
      expect(within(triageCell(id)).getByText(words).className).toContain("text-error");
    }
  });

  // Bug: a run that ruled, or was held on a rejected key, still read "Triaging" here until the page was reloaded.
  it("keeps reading the findings while a run waits, and shows where it ended", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.listBehaviorFindings
      .mockResolvedValueOnce({ findings: [finding("q", { triageStatus: "queued" })] })
      .mockResolvedValue({ findings: [finding("q", { triageStatus: "blocked" })] });
    await renderLoaded();
    const row = () => within(section("Findings")).getByText("Finding q").closest("tr")!;
    expect((await within(section("Findings")).findByText("Finding q")).closest("tr")!.textContent).toContain("Queued");

    await act(() => vi.advanceTimersByTimeAsync(TRIAGE_POLL_MS));

    expect(await within(row()).findByText("Triage blocked")).toBeTruthy();
  });

  // Bug: a finding row that opens the case list, or a path that breaks on an id with a slash in it.
  it("opens a finding's own page from its row", async () => {
    api.listBehaviorFindings.mockResolvedValue({ findings: [finding("f/1")] });
    renderPage();

    fireEvent.click(await screen.findByText("Finding f/1"));
    expect(currentLocation()).toBe("/orgs/acme/projects/default/classifiers/findings/f%2F1");
  });

  // Bug: the row opens on a mouse click only, so a keyboard or screen reader cannot open any finding from Triage.
  it("links each finding's title to its own page, so a keyboard can open it", async () => {
    api.listBehaviorFindings.mockResolvedValue({ findings: [finding("f/1")] });
    await renderLoaded();

    const link = await within(section("Findings")).findByRole("link", { name: "Finding f/1" });
    expect(link.getAttribute("href")).toBe("/orgs/acme/projects/default/classifiers/findings/f%2F1");
    fireEvent.click(link);
    expect(currentLocation()).toBe("/orgs/acme/projects/default/classifiers/findings/f%2F1");
  });

  it("says when no finding is open", async () => {
    api.listBehaviorFindings.mockResolvedValue({
      findings: [finding("b", { triageStatus: "done", triageVerdict: "negative", triageAction: "closed" })],
    });
    await renderLoaded();

    expect(await within(section("Findings")).findByText("No open findings.")).toBeTruthy();
    expect(screen.queryByText("Finding b")).toBeNull();
  });

  it("says why the findings could not be read", async () => {
    api.listBehaviorFindings.mockRejectedValue(new Error("findings unavailable"));
    await renderLoaded();

    expect(await within(section("Findings")).findByText("findings unavailable")).toBeTruthy();
    expect(screen.queryByText("No open findings.")).toBeNull();
  });
});
