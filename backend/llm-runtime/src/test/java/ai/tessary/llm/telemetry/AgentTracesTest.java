// SPDX-License-Identifier: Apache-2.0
package ai.tessary.llm.telemetry;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.tessary.TessaryContext;
import ai.tessary.llm.telemetry.SelfTelemetryConfig.SelfTelemetryGuard;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanContext;
import io.opentelemetry.api.trace.TraceFlags;
import io.opentelemetry.api.trace.TraceState;
import io.opentelemetry.api.trace.Tracer;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.Scope;
import io.opentelemetry.sdk.common.CompletableResultCode;
import io.opentelemetry.sdk.trace.ReadWriteSpan;
import io.opentelemetry.sdk.trace.ReadableSpan;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.SpanProcessor;
import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;

class AgentTracesTest {

    private static final String SELF = "proj_self";

    @Test
    void anAgentTraceStartsWithoutAParentSpanButKeepsTheCallSite() {
        // Bug: the agent's span nests under the HTTP request or job that happened to be current.
        Span request = Span.wrap(SpanContext.create(
                "0af7651916cd43dd8448eb211c80319c",
                "b7ad6b7169203331",
                TraceFlags.getSampled(),
                TraceState.getDefault()));
        try (Scope ignored = Context.current().with(request).makeCurrent()) {
            Context parent = new AgentTraces(new SelfTelemetryProperties(SELF)).newTrace("proj_customer", "rca");

            assertFalse(Span.fromContext(parent).getSpanContext().isValid());
            assertEquals("rca", TessaryContext.fromContext(parent).callSite());
            assertFalse(TessaryContext.fromContext(parent).isExcluded());
        }
    }

    @Test
    void theLlmCallsInsideAnAgentTraceInheritItsCallSiteAndExclusion() {
        // Bug: span.makeCurrent() made only the root span current, so the chat spans each agent turn starts saw no
        // scope: no call site reached Tessary, and on the self-telemetry project the turns were sent anyway.
        Map<String, TessaryContext> seen = new HashMap<>();
        SdkTracerProvider provider = SdkTracerProvider.builder()
                .addSpanProcessor(new SpanProcessor() {
                    @Override
                    public void onStart(Context parentContext, ReadWriteSpan span) {
                        seen.put(span.getName(), TessaryContext.fromContext(parentContext));
                    }

                    @Override
                    public boolean isStartRequired() {
                        return true;
                    }

                    @Override
                    public void onEnd(ReadableSpan span) {}

                    @Override
                    public boolean isEndRequired() {
                        return false;
                    }

                    @Override
                    public CompletableResultCode shutdown() {
                        return CompletableResultCode.ofSuccess();
                    }
                })
                .build();
        Tracer tracer = provider.get("ai.tessary.test");
        AgentTraces traces = new AgentTraces(new SelfTelemetryProperties(SELF));

        for (String project : new String[] {"proj_customer", SELF}) {
            AgentTraces.Trace trace = traces.start(tracer.spanBuilder("invoke_agent rca"), project, "rca");
            try (Scope ignored = trace.makeCurrent()) {
                tracer.spanBuilder("agent.llm_request " + project).startSpan().end();
            } finally {
                trace.span().end();
            }
        }
        provider.close();

        assertEquals("rca", seen.get("agent.llm_request proj_customer").callSite());
        assertFalse(seen.get("agent.llm_request proj_customer").isExcluded());
        assertEquals("rca", seen.get("agent.llm_request " + SELF).callSite());
        assertTrue(seen.get("agent.llm_request " + SELF).isExcluded());
    }

    @Test
    void aSessionRunIsASessionKeyedByItsTraceIdThatItsLlmCallsShareWithItsCallSiteAndExclusion() {
        // Bug: an agent run's traces carried no session, so a session-level classifier (SOP checks) skipped them.
        Map<String, TessaryContext> seen = new HashMap<>();
        Map<String, String> sessionAttribute = new HashMap<>();
        SdkTracerProvider provider = SdkTracerProvider.builder()
                .addSpanProcessor(new SpanProcessor() {
                    @Override
                    public void onStart(Context parentContext, ReadWriteSpan span) {
                        seen.put(span.getName(), TessaryContext.fromContext(parentContext));
                    }

                    @Override
                    public boolean isStartRequired() {
                        return true;
                    }

                    @Override
                    public void onEnd(ReadableSpan span) {
                        String session =
                                span.getAttribute(io.opentelemetry.api.common.AttributeKey.stringKey("session.id"));
                        if (session != null) sessionAttribute.put(span.getName(), session);
                    }

                    @Override
                    public boolean isEndRequired() {
                        return true;
                    }

                    @Override
                    public CompletableResultCode shutdown() {
                        return CompletableResultCode.ofSuccess();
                    }
                })
                .build();
        Tracer tracer = provider.get("ai.tessary.test");
        AgentTraces traces = new AgentTraces(new SelfTelemetryProperties(SELF));

        AgentTraces.Trace trace = traces.startSession(tracer.spanBuilder("invoke_agent"), SELF, "layer2-triage");
        String traceId = trace.span().getSpanContext().getTraceId();
        try (Scope ignored = trace.makeCurrent()) {
            tracer.spanBuilder("agent.llm_request").startSpan().end();
        } finally {
            trace.span().end();
        }
        provider.close();

        assertEquals(traceId, sessionAttribute.get("invoke_agent"), "the root span names its session");
        TessaryContext turn = seen.get("agent.llm_request");
        assertEquals(traceId, turn.sessionId(), "the SDK puts the session on every span inside the run");
        assertEquals("layer2-triage", turn.callSite());
        assertTrue(turn.isExcluded(), "the session leaves the self-telemetry exclusion as it was");
        assertNull(seen.get("invoke_agent").sessionId(), "the root's own scope is the trace's, as with start");
    }

    @Test
    void withNoTracingASessionRunIsNoSession() {
        AgentTraces traces = AgentTraces.none();
        Tracer noop = io.opentelemetry.api.OpenTelemetry.noop().getTracer("ai.tessary.test");

        AgentTraces.Trace trace = traces.startSession(noop.spanBuilder("invoke_agent"), "proj", "rca");

        assertNull(TessaryContext.fromContext(trace.context()).sessionId());
        assertEquals("rca", TessaryContext.fromContext(trace.context()).callSite());
    }

    @Test
    void workOnTheSelfTelemetryProjectIsExcluded() {
        // Bug: the instance analyses the traces of its own analysis, which produces more traces, without end.
        AgentTraces traces = new AgentTraces(new SelfTelemetryProperties(" " + SELF + " "));

        assertTrue(TessaryContext.fromContext(traces.newTrace(SELF, "decision/frustration"))
                .isExcluded());
        assertFalse(TessaryContext.fromContext(traces.newTrace("proj_other", "decision/frustration"))
                .isExcluded());
    }

    @Test
    void withNoSelfTelemetryProjectNothingIsExcluded() {
        for (String unset : new String[] {null, "", "  "}) {
            Context parent = new AgentTraces(new SelfTelemetryProperties(unset)).newTrace("", "playground");
            assertFalse(TessaryContext.fromContext(parent).isExcluded());
        }
        assertFalse(TessaryContext.fromContext(AgentTraces.none().newTrace(SELF, "rca"))
                .isExcluded());
    }

    @Test
    void onlyAgentSpansAndNoLangfuseAttributesReachTessary() {
        SelfTelemetryConfig config = new SelfTelemetryConfig();

        assertNull(config.langfuseAttributesStayOutOfTessary().redact("langfuse.observation.input", "the prompt"));
        assertEquals("rca", config.langfuseAttributesStayOutOfTessary().redact("gen_ai.agent.name", "rca"));
        assertEquals("ai.tessary", SelfTelemetryConfig.AGENT_TRACERS);
    }

    @Test
    void aNullProjectIsNeverTheSelfTelemetryProject() {
        assertFalse(TessaryContext.fromContext(new AgentTraces(new SelfTelemetryProperties(SELF)).newTrace(null, "rca"))
                .isExcluded());
    }

    @Test
    void sendingToThisInstanceWithoutNamingTheProjectRefusesToStart() {
        // Bug: with the project id unset nothing is excluded, so the instance analyses its own analysis without end.
        for (String endpoint : new String[] {
            "http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080", "https://app.tessary.ai"
        }) {
            assertThrows(
                    IllegalStateException.class,
                    () -> SelfTelemetryGuard.check("tsy_w_key", endpoint, "app.tessary.ai", "  "),
                    endpoint);
        }
        assertDoesNotThrow(
                () -> SelfTelemetryGuard.check("tsy_w_key", "http://localhost:8080", "app.tessary.ai", SELF));
        assertDoesNotThrow(
                () -> SelfTelemetryGuard.check("tsy_w_key", "https://other.example", "app.tessary.ai", null));
        assertDoesNotThrow(() -> SelfTelemetryGuard.check(null, "http://localhost:8080", "app.tessary.ai", null));
        assertDoesNotThrow(() -> SelfTelemetryGuard.check("", null, null, null));
    }

    @Test
    void anEndpointTheGuardCannotReadIsLeftToTheSdk() {
        assertFalse(SelfTelemetryGuard.check("tsy_w_key", "http://bad host", "app.tessary.ai", null)
                .sendsToSelf());
        assertFalse(SelfTelemetryGuard.check("tsy_w_key", "mailto:ops", "app.tessary.ai", null)
                .sendsToSelf());
    }

    @Test
    void theGuardBeanReadsTheDeploymentsSettings() {
        org.springframework.mock.env.MockEnvironment env = new org.springframework.mock.env.MockEnvironment()
                .withProperty("tessary.token", "tsy_w_key")
                .withProperty("tessary.endpoint", "http://localhost:8080")
                .withProperty("tessary.site-domain", "app.tessary.ai");

        assertTrue(new SelfTelemetryConfig()
                .selfTelemetryGuard(env, new SelfTelemetryProperties(SELF))
                .sendsToSelf());
        assertThrows(
                IllegalStateException.class,
                () -> new SelfTelemetryConfig().selfTelemetryGuard(env, new SelfTelemetryProperties(null)));
    }
}
