// SPDX-License-Identifier: Apache-2.0
package ai.tessary.llm.telemetry;

import static org.junit.jupiter.api.Assertions.assertEquals;

import ai.tessary.FlushResult;
import ai.tessary.Tessary;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.Tracer;
import io.opentelemetry.context.Scope;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import java.time.Duration;
import org.junit.jupiter.api.Test;

/**
 * The real Tessary SDK with this app's self-telemetry beans. Nothing listens on the endpoint, so every span the SDK
 * tries to send counts as failed: the failed count is exactly what would have reached Tessary.
 */
class SelfTelemetryEndToEndTest {

    private static final String SELF = "proj_self";

    @Test
    void onlyAgentWorkOnOtherProjectsIsSentToTessary() {
        SelfTelemetryConfig config = new SelfTelemetryConfig();
        AgentTraces traces = new AgentTraces(new SelfTelemetryProperties(SELF));
        FlushResult result;
        try (Tessary tessary = Tessary.builder()
                .endpoint("http://127.0.0.1:1")
                .token("tsy_w_test")
                .captureContent(false)
                .redactor(config.langfuseAttributesStayOutOfTessary())
                .spanFilter(config.onlyAgentSpansReachTessary())
                .exportTimeout(Duration.ofSeconds(2))
                .build()) {
            SdkTracerProvider provider = SdkTracerProvider.builder()
                    .addSpanProcessor(tessary.spanProcessor())
                    .build();
            Tracer agents = provider.get("ai.tessary.llm");

            decision(agents, traces, "proj_customer");
            // Bug: analysing the self-telemetry project's traces sends more traces to it, without end.
            decision(agents, traces, SELF);
            // Bug: every OTLP request the export makes is itself a span to export.
            provider.get("org.springframework.boot")
                    .spanBuilder("http post /v1/traces")
                    .startSpan()
                    .end();

            result = tessary.flush(Duration.ofSeconds(20));
        }
        assertEquals(1, result.exported() + result.failed() + result.dropped() + result.pending(), result.toString());
    }

    private static void decision(Tracer tracer, AgentTraces traces, String projectId) {
        Span span = tracer.spanBuilder("decision-call")
                .setParent(traces.newTrace(projectId, "decision/frustration"))
                .setAttribute("gen_ai.operation.name", "chat")
                .setAttribute("gen_ai.request.model", "claude-sonnet-5-5")
                .startSpan();
        try (Scope ignored = span.makeCurrent()) {
            // the call itself
        } finally {
            span.end();
        }
    }
}
