// SPDX-License-Identifier: Apache-2.0
package ai.tessary.llm.telemetry;

import ai.tessary.Redactor;
import ai.tessary.SpanFilter;
import java.net.URI;
import java.util.Locale;
import java.util.Set;
import org.jspecify.annotations.Nullable;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;

@Configuration(proxyBeanMethods = false)
public class SelfTelemetryConfig {

    /** The tracers this app's agents write to, all under {@code ai.tessary}. */
    static final String AGENT_TRACERS = "ai.tessary";

    /**
     * Only the agents' own spans go to Tessary: not the HTTP, database and Kafka spans Spring Boot traces, which include
     * the OTLP requests Tessary's export makes, so on the same instance every export would produce a span to export.
     */
    @Bean
    SpanFilter onlyAgentSpansReachTessary() {
        return SpanFilter.instrumentationScopes(AGENT_TRACERS);
    }

    /**
     * Langfuse's own attributes stay out of Tessary's copy of each span: Tessary reads only the GenAI conventions and
     * {@code tessary.*}, and {@code langfuse.observation.input}, {@code output} and {@code status_message} carry the
     * prompt and the answer, which {@code tessary.capture-content=false} would otherwise let through. Langfuse, behind
     * the Alloy exporter, still receives them.
     */
    @Bean
    Redactor langfuseAttributesStayOutOfTessary() {
        return (key, value) -> key.startsWith("langfuse.") ? null : value;
    }

    /**
     * Refuses to start when this instance would send its agents' traces to itself without knowing which project they
     * land in: then nothing is excluded, and analysing that project's traces would produce more traces for it without
     * end. "Itself" is a loopback endpoint or this instance's own site domain.
     */
    @Bean
    SelfTelemetryGuard selfTelemetryGuard(Environment env, SelfTelemetryProperties properties) {
        return SelfTelemetryGuard.check(
                env.getProperty("tessary.token"),
                env.getProperty("tessary.endpoint"),
                env.getProperty("tessary.site-domain"),
                properties.projectId());
    }

    /** {@code sendsToSelf}: the traces go to this instance, into the named self-telemetry project. */
    record SelfTelemetryGuard(boolean sendsToSelf) {

        private static final Set<String> LOOPBACK = Set.of("localhost", "127.0.0.1", "[::1]", "::1");

        static SelfTelemetryGuard check(
                @Nullable String token,
                @Nullable String endpoint,
                @Nullable String siteDomain,
                @Nullable String projectId) {
            if (blank(token) || blank(endpoint)) {
                return new SelfTelemetryGuard(false);
            }
            String host;
            try {
                host = URI.create(endpoint.strip()).getHost();
            } catch (IllegalArgumentException e) {
                return new SelfTelemetryGuard(false); // the SDK refuses a malformed endpoint with its own message
            }
            if (host == null) {
                return new SelfTelemetryGuard(false);
            }
            host = host.toLowerCase(Locale.ROOT);
            boolean self = LOOPBACK.contains(host) || (!blank(siteDomain) && host.equalsIgnoreCase(siteDomain.strip()));
            if (self && blank(projectId)) {
                throw new IllegalStateException(
                        "TESSARY_TOKEN sends this instance's agent traces to itself (" + endpoint
                                + "), but TESSARY_SELF_TELEMETRY_PROJECT_ID is not set: set it to the id of the project that"
                                + " token belongs to, or analysing that project would send its own traces back to it without"
                                + " end");
            }
            return new SelfTelemetryGuard(self);
        }

        private static boolean blank(@Nullable String value) {
            return value == null || value.isBlank();
        }
    }
}
