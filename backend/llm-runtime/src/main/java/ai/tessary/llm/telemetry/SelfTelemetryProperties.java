// SPDX-License-Identifier: Apache-2.0
package ai.tessary.llm.telemetry;

import org.jspecify.annotations.Nullable;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * Self-telemetry ({@code tessary.self-telemetry.*}): this instance sending its own agents' traces to a Tessary project
 * through the Tessary Java SDK, which turns on when {@code TESSARY_TOKEN} is set.
 */
@ConfigurationProperties(prefix = "tessary.self-telemetry")
public record SelfTelemetryProperties(

        /**
         * The project those traces go to, when it lives on this same instance. Agent work on that project is kept out
         * of Tessary's copy, so analysing the traces never produces more traces for it to analyse. Blank when the
         * traces go to another instance.
         */
        @Nullable String projectId) {}
