// SPDX-License-Identifier: Apache-2.0
package ai.tessary.llm.telemetry;

import ai.tessary.TessaryContext;
import com.google.errorprone.annotations.MustBeClosed;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanBuilder;
import io.opentelemetry.api.trace.SpanContext;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.Scope;
import java.util.Objects;
import org.jspecify.annotations.Nullable;
import org.springframework.stereotype.Component;

/**
 * Where each of this instance's agent traces starts. Each agent call is its own trace, as {@code setNoParent()} made
 * it, but the trace starts from the current context instead of an empty one, so the Tessary SDK sees two things:
 *
 * <ul>
 *   <li>the call site, {@code tessary.call_site.id}, which the SDK puts on the trace's LLM-call spans;
 *   <li>for work on the self-telemetry project, the exclusion: those spans stay out of Tessary's copy, or the
 *       instance would analyse the traces of its own analysis without end.
 * </ul>
 *
 * Without {@code TESSARY_TOKEN} the SDK is off and both are ignored. The application's other exporters get every span
 * either way.
 */
@Component
public class AgentTraces {

    private final @Nullable String selfProjectId;

    public AgentTraces(SelfTelemetryProperties properties) {
        String id = properties.projectId();
        this.selfProjectId = id == null || id.isBlank() ? null : id.strip();
    }

    /** No self-telemetry project: nothing is excluded. */
    public static AgentTraces none() {
        return new AgentTraces(new SelfTelemetryProperties(null));
    }

    /**
     * Starts the root span of a new agent trace on {@code projectId}. Run the work inside {@link Trace#makeCurrent()},
     * never {@code span.makeCurrent()}: the span alone drops the scope, so the LLM-call spans started inside lose the
     * call site and, on the self-telemetry project, the exclusion.
     */
    public Trace start(SpanBuilder root, @Nullable String projectId, String callSite) {
        Context parent = newTrace(projectId, callSite);
        Span span = root.setParent(parent).startSpan();
        return new Trace(span, parent.with(span));
    }

    /**
     * {@link #start}, for a multi-turn agent whose run is a session of its own, keyed by its trace id: the root span
     * carries {@code session.id}, and the SDK puts it on every span started inside {@link Trace#makeCurrent()}. A
     * session-level classifier (SOP checks) then reads the run's turns as one conversation.
     */
    public Trace startSession(SpanBuilder root, @Nullable String projectId, String callSite) {
        Context parent = newTrace(projectId, callSite);
        Span span = root.setParent(parent).startSpan();
        SpanContext started = span.getSpanContext();
        // No tracing (a no-op or test tracer): the run is no session, as with start.
        if (started == null || !started.isValid()) return new Trace(span, parent.with(span));
        String session = started.getTraceId();
        span.setAttribute(SESSION_ID, session);
        TessaryContext scope = TessaryContext.fromContext(parent).toBuilder()
                .sessionId(session)
                .build();
        return new Trace(span, scope.storeInContext(parent).with(span));
    }

    private static final AttributeKey<String> SESSION_ID = AttributeKey.stringKey("session.id");

    /** A started agent trace: its root span, and the context (scope and span) to make current around the work. */
    public record Trace(Span span, Context context) {
        @MustBeClosed
        public Scope makeCurrent() {
            return context.makeCurrent();
        }
    }

    /** The parent for a new agent trace on {@code projectId}: no parent span, the current context, and the scope. */
    public Context newTrace(@Nullable String projectId, String callSite) {
        TessaryContext.Builder scope = TessaryContext.builder().callSite(callSite);
        if (selfProjectId != null && Objects.equals(projectId, selfProjectId)) {
            scope.excluded(true);
        }
        return scope.build().storeInContext(Context.current()).with(Span.getInvalid());
    }
}
