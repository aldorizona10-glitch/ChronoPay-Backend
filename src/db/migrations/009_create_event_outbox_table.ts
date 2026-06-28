import { PoolClient } from "pg";
import { Migration } from "../migrationRunner.js";

/**
 * Migration 009 — create_event_outbox_table
 *
 * Implements the transactional outbox pattern for reliable domain event
 * publication (Stellar Wave issue #425).
 *
 * Design decisions:
 *  - `event_outbox` is written inside the same DB transaction as the state
 *    change that produced the event, so an event can never be lost if the
 *    process crashes between commit and publish.
 *  - `status` enum controls the relay lifecycle: pending → published → failed.
 *  - `dedupe_key` (unique) enables at-least-once delivery: the relay worker
 *    marks a row published only after the broker acks; duplicates are
 *    suppressed by the consumer via dedupe_key.
 *  - `attempts` + `last_error` support retry/backoff without losing history.
 *  - `created_at` enables retention/compaction of old published rows.
 */
export const migration: Migration = {
  id: "009",
  name: "create_event_outbox_table",

  async up(client: PoolClient): Promise<void> {
    await client.query(`
      CREATE TYPE outbox_event_status AS ENUM ('pending', 'published', 'failed')
    `);

    await client.query(`
      CREATE TABLE event_outbox (
        id            UUID                  PRIMARY KEY DEFAULT gen_random_uuid(),
        aggregate_id  UUID                  NOT NULL,
        event_type    TEXT                  NOT NULL,
        payload       JSONB                 NOT NULL,
        dedupe_key    TEXT                  NOT NULL UNIQUE,
        status        outbox_event_status   NOT NULL DEFAULT 'pending',
        attempts      INTEGER               NOT NULL DEFAULT 0,
        last_error     TEXT,
        created_at    TIMESTAMPTZ           NOT NULL DEFAULT NOW(),
        published_at  TIMESTAMPTZ
      )
    `);

    // Relay worker scans pending rows ordered by creation time.
    await client.query(`
      CREATE INDEX idx_event_outbox_status_created
        ON event_outbox (status, created_at)
        WHERE status = 'pending'
    `);
  },

  async down(client: PoolClient): Promise<void> {
    await client.query(`DROP TABLE IF EXISTS event_outbox`);
    await client.query(`DROP TYPE IF EXISTS outbox_event_status`);
  },
};
