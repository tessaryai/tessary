// SPDX-License-Identifier: Apache-2.0
package ai.tessary.endusers.facts;

import java.util.HashSet;
import java.util.Set;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/**
 * The erased user keys of a project ({@code end_user_erased}). The traces an erased ID's rows came from stay until they
 * age out, so every writer of a keyed row drops the erased keys: the fold, the hit rebuild and the judge's issue hits.
 * The tombstone holds the salted key only, never the ID text.
 *
 * <p>A writer takes {@link #holdForWrite} in its transaction before it reads {@link #keys}, and an erasure takes
 * {@link #holdForErase} before it writes the tombstone and deletes. So a write that began before the erasure commits
 * first and its rows are deleted, and one that begins after it reads the tombstone.
 */
@Repository
public class EndUserErasedRepository {

    private static final String LOCK = "end_user_erase:";

    private final JdbcClient jdbc;

    public EndUserErasedRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public void holdForWrite(String projectId) {
        jdbc.sql("SELECT pg_advisory_xact_lock_shared(hashtext(:key))")
                .param("key", LOCK + projectId)
                .query()
                .singleValue();
    }

    public void holdForErase(String projectId) {
        jdbc.sql("SELECT pg_advisory_xact_lock(hashtext(:key))")
                .param("key", LOCK + projectId)
                .query()
                .singleValue();
    }

    public void add(String projectId, byte[] userKey) {
        jdbc.sql("""
                INSERT INTO end_user_erased (project_id, user_key) VALUES (:pid, :key)
                ON CONFLICT (project_id, user_key) DO NOTHING
                """).param("pid", projectId).param("key", userKey).update();
    }

    /** The erased keys as lower-case hex, the form the fact and hit rows carry. */
    public Set<String> keys(String projectId) {
        return new HashSet<>(jdbc.sql("SELECT encode(user_key, 'hex') FROM end_user_erased WHERE project_id = :pid")
                .param("pid", projectId)
                .query(String.class)
                .list());
    }
}
