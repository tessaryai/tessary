// SPDX-License-Identifier: Apache-2.0
package ai.tessary.endusers.read;

import ai.tessary.endusers.facts.EndUserErasedRepository;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/**
 * Erases one user key: writes its tombstone, so no later fold, hit rebuild or judge run writes a row of it again from the
 * traces that are still kept, and deletes every row of it. The caller holds the transaction, so an erasure is whole or
 * not at all. The snapshot and issue rows carry counts only, so they hold nothing of the key.
 */
@Repository
public class EndUserEraseRepository {

    private final JdbcClient jdbc;
    private final EndUserErasedRepository erased;

    public EndUserEraseRepository(JdbcClient jdbc, EndUserErasedRepository erased) {
        this.jdbc = jdbc;
        this.erased = erased;
    }

    /** Rows deleted per table. */
    public record Erased(int endUser, int days, int hits, int issueHits, int aliasEdges) {

        public int total() {
            return endUser + days + hits + issueHits + aliasEdges;
        }
    }

    public Erased erase(String projectId, byte[] userKey) {
        erased.holdForErase(projectId);
        erased.add(projectId, userKey);
        return new Erased(
                delete("DELETE FROM end_user WHERE project_id = :pid AND user_key = :key", projectId, userKey),
                delete("DELETE FROM end_user_day WHERE project_id = :pid AND user_key = :key", projectId, userKey),
                delete("DELETE FROM end_user_hit WHERE project_id = :pid AND user_key = :key", projectId, userKey),
                delete(
                        "DELETE FROM end_user_issue_hit WHERE project_id = :pid AND user_key = :key",
                        projectId,
                        userKey),
                delete(
                        "DELETE FROM end_user_alias_edge WHERE project_id = :pid AND (from_key = :key OR to_key = :key)",
                        projectId,
                        userKey));
    }

    private int delete(String sql, String projectId, byte[] userKey) {
        return jdbc.sql(sql).param("pid", projectId).param("key", userKey).update();
    }
}
