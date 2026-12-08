// SPDX-License-Identifier: Apache-2.0
package ai.tessary.agentrun;

import static ai.tessary.agentrun.FakeAgentSessionClient.text;
import static ai.tessary.agentrun.FakeAgentSessionClient.toolEnd;
import static ai.tessary.agentrun.FakeAgentSessionClient.toolStart;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.tessary.llmspi.ModelLane;
import ai.tessary.sandbox.AgentSpanTelemetry;
import ai.tessary.usage.LlmUsageAccountant;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.context.Scope;
import io.opentelemetry.context.propagation.ContextPropagators;
import io.opentelemetry.sdk.common.CompletableResultCode;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SimpleSpanProcessor;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import java.math.BigDecimal;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/**
 * The RCA and triage traces held only their agent span, so the Tessary SDK, which puts the call site on LLM-call spans,
 * had nowhere to put it. Each reply's turns now become LLM-call spans under the caller's agent span.
 */
class AgentSessionRunnerTurnSpansTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SCHEMA = "{\"type\":\"object\",\"required\":[\"verdict\"]}";
    private static final String RULING = "{\"verdict\":\"real\"}";
    private static final AgentSpanTelemetry.AgentUsage USAGE =
            new AgentSpanTelemetry.AgentUsage(10, 5, 0, 0, BigDecimal.ONE);
    private static final AttributeKey<String> OPERATION = AttributeKey.stringKey("gen_ai.operation.name");
    private static final AttributeKey<String> MODEL = AttributeKey.stringKey("gen_ai.request.model");

    private final List<SpanData> exported = Collections.synchronizedList(new ArrayList<>());
    private final SdkTracerProvider tracing = SdkTracerProvider.builder()
            .addSpanProcessor(SimpleSpanProcessor.create(new SpanExporter() {
                @Override
                public CompletableResultCode export(Collection<SpanData> spans) {
                    exported.addAll(spans);
                    return CompletableResultCode.ofSuccess();
                }

                @Override
                public CompletableResultCode flush() {
                    return CompletableResultCode.ofSuccess();
                }

                @Override
                public CompletableResultCode shutdown() {
                    return CompletableResultCode.ofSuccess();
                }
            }))
            .build();
    private final OpenTelemetry otel = new OpenTelemetry() {
        @Override
        public io.opentelemetry.api.trace.TracerProvider getTracerProvider() {
            return tracing;
        }

        @Override
        public ContextPropagators getPropagators() {
            return ContextPropagators.noop();
        }
    };

    private final FakeAgentSessionClient client = new FakeAgentSessionClient();

    @AfterEach
    void close() {
        tracing.close();
    }

    private AgentSessionRunner.Answer run() {
        AgentSessionRunner runner = new AgentSessionRunner(
                client, MAPPER, Clock.systemUTC(), new FakeAgentSessionClient.FakeDeadlines(), otel);
        return runner.run(
                new AgentSessionRunner.Task(
                        "proj",
                        ModelLane.RCA,
                        new LlmUsageAccountant.Subject("rca_report", "r-1"),
                        "You find root causes.",
                        Map.of(),
                        List.of(),
                        null,
                        "Find the cause.",
                        SCHEMA,
                        Duration.ofMinutes(5),
                        50,
                        StepWords.Context.NONE),
                new AgentSessionRunner.StepSink() {
                    @Override
                    public void session(String sessionId) {}

                    @Override
                    public void started(String callId, StepWords.Words w, long atMs) {}

                    @Override
                    public void ended(String callId, long atMs, boolean ok, StepWords.Words w) {}

                    @Override
                    public void note(String words, long atMs) {}
                });
    }

    private static JsonNode turns(String json) {
        try {
            return MAPPER.readTree(json);
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
            throw new IllegalStateException(e);
        }
    }

    private static FakeAgentSessionClient.At endWith(@Nullable JsonNode turns) {
        return seq -> new SessionEvent.MessageEnd(seq, USAGE, SessionEvent.EndReason.DONE, turns, 1_000L);
    }

    private static final JsonNode TWO_TURNS = turns("""
            [{"model":"claude-sonnet-5-5","usage":{"input_tokens":7,"output_tokens":2},"tools":["read"],
              "tool_calls":[{"id":"c-1","name":"read","input":"{}"}],"text":"Looking.","input":"Find the cause.",
              "tool_results":[{"id":"c-1","content":"3 traces"}],"ts":1200},
             {"model":"claude-sonnet-5-5","usage":{"input_tokens":9,"output_tokens":3},"tools":[],
              "tool_calls":[],"text":"{\\"verdict\\":\\"real\\"}","input":"3 traces","tool_results":[],"ts":1500}]
            """);

    private List<SpanData> turnSpans() {
        return exported.stream()
                .filter(s -> s.getName().equals("agent.llm_request"))
                .toList();
    }

    @Test
    void eachTurnOfAReplyIsAnLlmCallSpanUnderTheAgentSpan() {
        client.reply(
                text("Looking."),
                toolStart("c-1", null, "read", "{}"),
                toolEnd("c-1", true),
                text(RULING),
                endWith(TWO_TURNS));

        Span agent = tracing.get("ai.tessary.rca").spanBuilder("agentic-rca").startSpan();
        try (Scope _ = agent.makeCurrent()) {
            assertEquals(RULING, run().json());
        } finally {
            agent.end();
        }

        List<SpanData> turns = turnSpans();
        assertEquals(2, turns.size());
        for (SpanData turn : turns) {
            assertEquals(agent.getSpanContext().getTraceId(), turn.getTraceId());
            assertEquals(agent.getSpanContext().getSpanId(), turn.getParentSpanId());
            assertEquals("chat", turn.getAttributes().get(OPERATION));
            assertEquals("claude-sonnet-5-5", turn.getAttributes().get(MODEL));
            // Under ai.tessary, so the self-telemetry span filter lets it through to Tessary.
            assertTrue(turn.getInstrumentationScopeInfo().getName().startsWith("ai.tessary"));
        }
    }

    /** The fix lane starts no agent span: its turns would each be a trace of their own, with no call site. */
    @Test
    void withoutAnAgentSpanNoTurnIsRecorded() {
        client.reply(text(RULING), endWith(TWO_TURNS));

        assertEquals(RULING, run().json());

        assertEquals(List.of(), exported);
    }

    /** A sandbox from before turns were sent still answers; its trace keeps only the agent span. */
    @Test
    void aReplyWithoutTurnsRecordsNoneAndStillAnswers() {
        client.reply(text(RULING), endWith(null));

        Span agent = tracing.get("ai.tessary.rca").spanBuilder("agentic-rca").startSpan();
        try (Scope _ = agent.makeCurrent()) {
            assertEquals(RULING, run().json());
        } finally {
            agent.end();
        }

        assertEquals(List.of(), turnSpans());
    }

    @Test
    void aMessageEndReadsItsTurnsAndStartFromTheWireAndToleratesTheirAbsence() {
        SessionEvent.MessageEnd with = (SessionEvent.MessageEnd) SessionEvent.parse(
                        MAPPER,
                        4,
                        "message_end",
                        turns("{\"usage\":{\"input_tokens\":1},\"reason\":\"done\",\"turns\":[{\"ts\":5}],"
                                + "\"start_ms\":3}"))
                .orElseThrow();
        assertEquals(turns("[{\"ts\":5}]"), with.turns());
        assertEquals(3L, with.startMs());

        SessionEvent.MessageEnd without = (SessionEvent.MessageEnd) SessionEvent.parse(
                        MAPPER, 4, "message_end", turns("{\"usage\":{\"input_tokens\":1},\"reason\":\"done\"}"))
                .orElseThrow();
        assertNull(without.turns());
        assertEquals(0L, without.startMs());
    }
}
