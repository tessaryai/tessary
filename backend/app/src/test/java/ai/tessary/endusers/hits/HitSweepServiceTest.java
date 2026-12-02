// SPDX-License-Identifier: Apache-2.0
package ai.tessary.endusers.hits;

import static org.junit.jupiter.api.Assertions.assertAll;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;

import ai.tessary.endusers.facts.EndUserKeys;
import ai.tessary.endusers.facts.EndUserProjectRepository;
import ai.tessary.endusers.facts.RouteRegistryRepository;
import ai.tessary.open.errors.CommonError;
import ai.tessary.open.errors.TessaryException;
import ai.tessary.retention.RetentionResolver;
import ai.tessary.tenant.TenantService;
import ai.tessary.testsupport.TenantFixture;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.HexFormat;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;

/**
 * The hit sweep and the daily reconcile against real Postgres. A hit lost, counted twice or kept after its evidence is
 * gone moves a user ID between the hit arm and the control arm of every issue estimate.
 */
@SpringBootTest
record HitSweepServiceTest(
        TenantService tenants,
        JdbcClient jdbc,
        EndUserHitRepository hits,
        FindingHitRebuilder rebuilder,
        EndUserProjectRepository projects,
        RetentionResolver retention,
        HitReads reads,
        IssueLineages lineages,
        RouteRegistryRepository registry) {

    private static final Instant NOW = Instant.parse("2026-06-15T03:30:00Z");
    private static final int TODAY = 20619;
    private static final String CREATED = "2026-06-15T03:00:00Z";

    @Test
    void groundedness_countsAnAnswerOnce() {
        String pid = project("hits-groundedness");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        seed.tracedSpan("t1", "s1", "user-1", "cs-a", at(TODAY - 1, 10), at(TODAY - 1, 10), "answer");
        seed.finding("f-g", "groundedness", "{\"cause_kind\":\"groundedness_rate\"}");
        seed.evidence("f-g", "witness", "t1", null, CREATED);
        seed.evidence("f-g", "witness", "t1", "s1", CREATED);

        sweep(pid, NOW);

        assertAll(
                () -> assertEquals(1, reads.findingHits(pid, "f-g").hitRefs()),
                () -> assertEquals(List.of("1|0|0|true|groundedness"), summary(pid, "f-g")));
    }

    @Test
    void frustration_hitIsWitness_notMember() {
        String pid = project("hits-frustration");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        seed.finding("f-fr", "frustration", "{\"cause_kind\":\"frustration_rate\"}");
        for (int i = 0; i < 10; i++) {
            seed.trace("t" + i, null, "user-" + i, at(TODAY - 2, i));
            seed.evidence("f-fr", "member", "t" + i, null, CREATED);
        }
        for (int i = 0; i < 3; i++) seed.evidence("f-fr", "witness", "t" + i, null, CREATED);

        sweep(pid, NOW);
        HitReads.FindingHits read = reads.findingHits(pid, "f-fr");

        assertAll(
                () -> assertEquals(3, read.hitRefs()),
                () -> assertEquals(10, read.memberRefs(), "the reach is every scored turn"),
                () -> assertEquals(HitRule.Reach.MEMBER, read.rule().reach()),
                () -> assertEquals(List.of("3|0|0|true|frustration"), summary(pid, "f-fr")));
    }

    /** The bug: a metric shift keeps no hit row, so it can never be counted and judged like every other issue. */
    @Test
    void metricDrift_storesItsRowsLikeEveryIssue() {
        String pid = project("hits-metric-drift");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        seed.finding("f-d", "duration_drift", "{\"cause_kind\":\"distribution_shift\"}");
        for (int i = 0; i < 4; i++) {
            seed.trace("t" + i, null, "user-" + i, at(TODAY - 1, i));
            seed.evidence("f-d", i == 0 ? "changepoint" : "member", "t" + i, null, CREATED);
        }
        seed.caseRow("c-d", 1, "metric_drift", "metric_baseline", "base-1", "duration", false, null);
        seed.attach("f-d", "c-d", "positive");

        sweep(pid, NOW);
        IssueLineages.IssueLineage lineage = lineages.lineages(pid).get(0);

        assertAll(
                () -> assertEquals(4, count(pid, "end_user_hit"), "every evidence role is stored"),
                () -> assertEquals(
                        List.of("3|0|0|true|metric_drift"), summary(pid, "f-d"), "the 3 member refs are the hits"),
                () -> assertEquals(true, lineage.metricShift()),
                () -> assertEquals(true, lineage.complete(), "never read as hits not complete"));
    }

    @Test
    void sessionOnlyRef_resolvesToSessionUserAndLastTraceDay() {
        String pid = project("hits-session-only");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        seed.session("sess-1", at(TODAY - 5, 9));
        seed.session("sess-gone", at(TODAY - 5, 9));
        seed.trace("t1", "sess-1", null, at(TODAY - 5, 9));
        seed.trace("t2", "sess-1", "session-user", at(TODAY - 5, 11));
        seed.trace("t3", "sess-1", "session-user", at(TODAY - 2, 8));
        seed.finding("f-s", "frustration", "{\"cause_kind\":\"frustration_rate\"}");
        seed.sessionEvidence("f-s", "witness", "sess-1", CREATED);
        seed.sessionEvidence("f-s", "witness", "sess-gone", CREATED);

        sweep(pid, NOW);

        assertAll(
                () -> assertEquals(
                        List.of("witness|" + key(pid, "session-user") + "|" + (TODAY - 2) + "|0|1"), rows(pid)),
                () -> assertEquals(
                        List.of("1|0|1|true|frustration"),
                        summary(pid, "f-s"),
                        "counted as a session-only ref, never as a ref with no user ID"));
    }

    /**
     * Reference {@code sess_routes}: a session-only ref spreads over the routes of every trace of its session, with or
     * without a user ID, each session on its own, so two sessions merged into one row keep their own mix.
     */
    @Test
    void sessionOnlyRef_storesTheRoutesOfEachSession() {
        String pid = project("hits-session-routes");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        seed.session("sess-1", at(TODAY - 5, 9));
        seed.session("sess-2", at(TODAY - 2, 10));
        seed.trace("t1", "sess-1", null, at(TODAY - 5, 9));
        seed.trace("t2", "sess-1", "session-user", at(TODAY - 5, 11));
        seed.trace("t3", "sess-1", "session-user", "agent.run", "cs-b", at(TODAY - 2, 8));
        seed.trace("t4", "sess-2", "session-user", "agent.run", "cs-b", at(TODAY - 2, 10));
        seed.finding("f-routes", "frustration", "{\"cause_kind\":\"frustration_rate\"}");
        seed.sessionEvidence("f-routes", "witness", "sess-1", CREATED);
        seed.sessionEvidence("f-routes", "witness", "sess-2", CREATED);
        seed.evidence("f-routes", "witness", "t3", null, CREATED);

        sweep(pid, NOW);
        int turn = registry.routeNo(pid, "chat.turn", null);
        int agent = registry.routeNo(pid, "agent.run", "cs-b");
        String sessionOne = turn < agent
                ? "{\"" + turn + "\": 2, \"" + agent + "\": 1}"
                : "{\"" + agent + "\": 1, \"" + turn + "\": 2}";

        assertEquals(
                List.of(
                        "0|2|[{\"refs\": 1, \"routes\": " + sessionOne + "}, {\"refs\": 1, \"routes\": {\"" + agent
                                + "\": 1}}]",
                        agent + "|1|null"),
                jdbc.sql("""
                        SELECT route_no || '|' || refs || '|' || coalesce(session_routes::text, 'null')
                          FROM end_user_hit WHERE project_id = :pid ORDER BY route_no
                        """).param("pid", pid).query(String.class).list(),
                "a ref to a trace keeps its own route and no session mix");
    }

    /**
     * The bug: a session row whose stored mix is not the shape the sweep writes reads as a session with no routes, so the
     * judge spreads its refs over nothing instead of failing the run.
     */
    @Test
    void stored_aDamagedSessionMix_failsTheRead() {
        String pid = project("hits-damaged-mix");
        jdbc.sql("""
                INSERT INTO end_user_hit (project_id, finding_id, role, user_key, day, route_no, refs, source,
                                          session_routes)
                VALUES (:pid, 'f-d', 'witness', decode('00', 'hex'), :day, 0, 1, 'evidence', '[{"refs": "one"}]')
                """).param("pid", pid).param("day", TODAY - 1).update();

        TessaryException ex = assertThrows(TessaryException.class, () -> hits.stored(pid, "f-d"));

        assertSame(CommonError.INTERNAL, ex.error());
    }

    @Test
    void evidenceCreatedAtWithoutFraction_isNotSkipped() {
        String pid = project("hits-created-at-text");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        seed.trace("t1", null, "user-1", at(TODAY - 1, 10));
        for (String f : List.of("f-whole", "f-fraction", "f-before")) {
            seed.finding(f, "tool_error", "{\"cause_kind\":\"rate_shift\"}");
        }
        seed.evidence("f-whole", "witness", "t1", null, "2026-06-15T01:00:00Z");
        seed.evidence("f-fraction", "witness", "t1", null, "2026-06-15T01:00:00.123Z");
        seed.evidence("f-before", "witness", "t1", null, "2026-06-15T00:59:59.999Z");
        projects.setHitsWatermark(pid, Instant.parse("2026-06-15T03:00:00Z"));

        sweep(pid, NOW);

        assertEquals(
                List.of("f-fraction", "f-whole"),
                jdbc.sql("SELECT DISTINCT finding_id FROM end_user_hit WHERE project_id = :pid ORDER BY 1")
                        .param("pid", pid)
                        .query(String.class)
                        .list(),
                "both rows of the watermark's second are read; the row before it is not");
    }

    @Test
    void reconcile_removesHitWhenEvidenceRemoved_onLiveDaysOnly() {
        String pid = project("hits-reconcile");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        jdbc.sql("""
                INSERT INTO retention_policy (id, project_id, data_class, ttl_days, created_at)
                VALUES (:id, :pid, 'traces', 30, '2026-01-01T00:00:00Z')
                """).param("id", "rp-" + pid).param("pid", pid).update();
        seed.trace("t-live", null, "live-user", at(TODAY - 5, 10));
        seed.trace("t-old", null, "old-user", at(TODAY - 40, 10));
        seed.finding("f-reconcile", "tool_error", "{\"cause_kind\":\"rate_shift\"}");
        seed.evidence("f-reconcile", "witness", "t-live", null, CREATED);
        seed.evidence("f-reconcile", "witness", "t-old", null, CREATED);
        sweep(pid, NOW);
        List<String> before = rows(pid);
        jdbc.sql("DELETE FROM finding_evidence WHERE project_id = :pid")
                .param("pid", pid)
                .update();

        service(NOW.plus(Duration.ofDays(1))).reconcile(pid);

        String old = "witness|" + key(pid, "old-user") + "|" + (TODAY - 40) + "|1|1";
        String live = "witness|" + key(pid, "live-user") + "|" + (TODAY - 5) + "|1|1";
        assertAll(
                () -> assertEquals(List.of(live, old).stream().sorted().toList(), before),
                () -> assertEquals(List.of(old), rows(pid), "a day past the trace TTL keeps its rows"),
                () -> assertEquals(List.of("1|0|0|true|tool_error"), summary(pid, "f-reconcile")));
    }

    /** The bug: a span with a blank user ID hides its trace's, so the hit counts as one with no user ID. */
    @Test
    void spanRef_withABlankUserId_resolvesToTheTraceUserId() {
        String pid = project("hits-blank-span-user");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        seed.tracedSpan("t1", "s1", "user-1", "cs-a", at(TODAY - 1, 10), at(TODAY - 1, 10), "answer");
        seed.spanUser("t1", "s1", "  ");
        seed.finding("f-blank", "tool_error", "{\"cause_kind\":\"rate_shift\"}");
        seed.evidence("f-blank", "witness", "t1", "s1", CREATED);

        sweep(pid, NOW);

        assertEquals(List.of("1|0|0|true|tool_error"), summary(pid, "f-blank"), "one ref, none without a user ID");
    }

    /**
     * The bug: a rebuild after retention deleted part of an edge day's traces overwrites that day's stored count with
     * the partial one it can still read.
     */
    @Test
    void rebuild_keepsTheStoredRowsOfADayPastTheLiveDays() {
        String pid = project("hits-edge-day");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        jdbc.sql("""
                INSERT INTO retention_policy (id, project_id, data_class, ttl_days, created_at)
                VALUES (:id, :pid, 'traces', 30, '2026-01-01T00:00:00Z')
                """).param("id", "rp-" + pid).param("pid", pid).update();
        seed.trace("t1", null, "edge-user", at(TODAY - 29, 10));
        seed.trace("t2", null, "edge-user", at(TODAY - 29, 20));
        seed.finding("f-edge", "tool_error", "{\"cause_kind\":\"rate_shift\"}");
        seed.evidence("f-edge", "witness", "t1", null, CREATED);
        seed.evidence("f-edge", "witness", "t2", null, CREATED);
        sweep(pid, NOW);
        jdbc.sql("DELETE FROM trace WHERE project_id = :pid AND id = 't1'")
                .param("pid", pid)
                .update();

        service(NOW.plus(Duration.ofHours(1))).reconcile(pid);

        assertEquals(
                List.of("witness|" + key(pid, "edge-user") + "|" + (TODAY - 29) + "|1|2"),
                rows(pid),
                "the live days start at TODAY - 28, so the two refs read while both traces lived stay");
    }

    /**
     * The bug: the judge reads a finding's rows over the whole horizon and drops the old ones in memory; the windowed
     * read must return the rows of the window only, and the roles must still come from every day.
     */
    @Test
    void storedInAWindow_readsItsDaysOnly_andRolesFromEveryDay() {
        String pid = project("hits-window");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        seed.trace("t-old", null, "user-1", at(TODAY - 5, 10));
        seed.trace("t-new", null, "user-2", at(TODAY - 2, 10));
        seed.finding("f-window", "tool_error", "{\"cause_kind\":\"rate_shift\"}");
        seed.evidence("f-window", "member", "t-old", null, CREATED);
        seed.evidence("f-window", "witness", "t-new", null, CREATED);
        sweep(pid, NOW);

        assertAll(
                () -> assertEquals(
                        List.of("witness|" + key(pid, "user-2") + "|" + (TODAY - 2) + "|1|1"),
                        hits.stored(pid, "f-window", TODAY - 3, TODAY).stream()
                                .map(r -> r.role() + "|" + r.userKey() + "|" + r.day() + "|" + r.routeNo() + "|"
                                        + r.refs())
                                .toList()),
                () -> assertEquals(Set.of("member", "witness"), hits.storedRoles(pid, "f-window")),
                () -> assertEquals(Set.of(), hits.storedRoles(pid, "f-none")));
    }

    @Test
    void unknownDetectorKind_usesDefaultRule_andIsNotComplete() {
        String pid = project("hits-unknown-kind");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        for (int i = 0; i < 7; i++) seed.trace("t" + i, null, "user-" + i, at(TODAY - 1, i));
        seed.finding("f-witness", "other_build_rate", "{\"cause_kind\":\"other_build_rate\"}");
        seed.finding("f-member", "other_build_rate", "{\"cause_kind\":\"other_build_rate\"}");
        for (int i = 0; i < 5; i++) seed.evidence("f-witness", "member", "t" + i, null, CREATED);
        for (int i = 0; i < 2; i++) seed.evidence("f-witness", "witness", "t" + i, null, CREATED);
        for (int i = 0; i < 4; i++) seed.evidence("f-member", "member", "t" + i, null, CREATED);
        for (int i = 4; i < 7; i++) seed.evidence("f-member", "baseline", "t" + i, null, CREATED);

        sweep(pid, NOW);

        assertAll(
                () -> assertEquals(2, reads.findingHits(pid, "f-witness").hitRefs(), "witnesses when any exist"),
                () -> assertEquals(4, reads.findingHits(pid, "f-member").hitRefs(), "else the flagged roles"),
                () -> assertEquals(List.of("2|0|0|false|default"), summary(pid, "f-witness")),
                () -> assertEquals(List.of("4|0|0|false|default"), summary(pid, "f-member")));
    }

    @Test
    void sweep_twice_sameRows() {
        String pid = project("hits-twice");
        HitSeeds seed = new HitSeeds(jdbc, pid);
        seed.trace("t1", null, "user-1", at(TODAY - 2, 9));
        seed.trace("t2", null, " user-1 ", at(TODAY - 2, 10));
        seed.trace("t3", null, "user-2", at(TODAY - 2, 11));
        seed.trace("t4", null, null, at(TODAY - 1, 12));
        seed.trace("t5", null, "user-2", "agent.run", "cs-b", at(TODAY - 1, 13));
        seed.finding("f-twice", "tool_error", "{\"cause_kind\":\"rate_shift\"}");
        for (String t : List.of("t1", "t2", "t3", "t4", "t5")) seed.evidence("f-twice", "member", t, null, CREATED);
        for (String t : List.of("t1", "t2", "t4")) seed.evidence("f-twice", "witness", t, null, CREATED);

        sweep(pid, NOW);
        List<String> first = rows(pid);
        List<String> firstSummary = summary(pid, "f-twice");
        sweep(pid, NOW.plus(Duration.ofHours(1)));

        String user1 = key(pid, "user-1");
        assertAll(
                () -> assertEquals(first, rows(pid)),
                () -> assertEquals(firstSummary, summary(pid, "f-twice")),
                () -> assertEquals(
                        List.of("3|1|0|true|tool_error"), firstSummary, "the trace with no user ID is one ref"),
                () -> assertEquals(
                        "witness|" + user1 + "|" + (TODAY - 2) + "|1|2",
                        first.stream()
                                .filter(r -> r.startsWith("witness|" + user1))
                                .findFirst()
                                .orElseThrow(),
                        "two spellings of one ID are one user key"));
    }

    @Test
    void sweepAndReconcile_onProjectWithNoFindings_writeNothing() {
        String pid = project("hits-empty");

        assertAll(
                () -> assertEquals(
                        new HitSweepService.Result(0, 0), service(NOW).sweep(pid)),
                () -> assertEquals(
                        new HitSweepService.Result(0, 0), service(NOW).reconcile(pid)),
                () -> assertEquals(0, count(pid, "end_user_hit_summary")));
    }

    private String project(String slug) {
        return TenantFixture.bootstrap(tenants, slug).project().id();
    }

    private HitSweepService service(Instant now) {
        return new HitSweepService(hits, rebuilder, projects, retention, Clock.fixed(now, ZoneOffset.UTC));
    }

    private void sweep(String pid, Instant now) {
        service(now).sweep(pid);
    }

    private static Instant at(int day, int hour) {
        return Instant.ofEpochSecond(day * 86_400L + hour * 3_600L);
    }

    private String key(String pid, String userId) {
        return HexFormat.of().formatHex(EndUserKeys.userKey(projects.salt(pid), userId));
    }

    private List<String> rows(String pid) {
        return jdbc.sql("""
                SELECT role || '|' || encode(user_key, 'hex') || '|' || day || '|' || route_no || '|' || refs
                  FROM end_user_hit WHERE project_id = :pid ORDER BY 1
                """).param("pid", pid).query(String.class).list();
    }

    private List<String> summary(String pid, String findingId) {
        return jdbc.sql("""
                SELECT refs_total || '|' || refs_no_user_id || '|' || session_only_refs || '|' || complete || '|'
                       || hit_rule
                  FROM end_user_hit_summary WHERE project_id = :pid AND finding_id = :fid
                """)
                .param("pid", pid)
                .param("fid", findingId)
                .query(String.class)
                .list();
    }

    private int count(String pid, String table) {
        return jdbc.sql("SELECT COUNT(*) FROM " + table + " WHERE project_id = :pid")
                .param("pid", pid)
                .query(Integer.class)
                .single();
    }
}
