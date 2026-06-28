/**
 * OutboxRelay — background relay worker for the transactional outbox
 * (Stellar Wave issue #425).
 *
 * Polls the `event_outbox` table for `pending` rows, publishes each to the
 * configured broker, and marks the row `published` only after the broker acks.
 *
 * Delivery semantics: at-least-once. Duplicates are possible if the process
 * crashes after the broker acks but before the row is marked published.
 * Consumers MUST suppress duplicates via the `dedupe_key` column.
 *
 * Retry: failed publishes increment `attempts` and store `last_error`. After
 * `maxAttempts` the row is marked `failed` for manual intervention (it stops
 * being picked up by the relay).
 */

import { Pool } from "pg";
import { logger } from "../utils/logger.js";

/** Interface a broker must implement so the relay can publish events. */
export interface OutboxBroker {
  publish(eventType: string, payload: Record<string, unknown>, dedupeKey: string): Promise<void>;
}

/** Row shape returned by the pending-event scan query. */
interface PendingEventRow {
  id: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  dedupe_key: string;
  attempts: number;
}

export interface OutboxRelayOptions {
  /** Poll interval in milliseconds (default 5s). */
  pollIntervalMs?: number;
  /** Max publish attempts before a row is marked failed (default 5). */
  maxAttempts?: number;
  /** Max rows fetched per poll cycle (default 100). */
  batchSize?: number;
}

export class OutboxRelay {
  private readonly pool: Pool;
  private readonly broker: OutboxBroker;
  private readonly pollIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly batchSize: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(pool: Pool, broker: OutboxBroker, options: OutboxRelayOptions = {}) {
    this.pool = pool;
    this.broker = broker;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.batchSize = options.batchSize ?? 100;
  }

  /** Start the background polling loop. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    logger.info({ pollIntervalMs: this.pollIntervalMs }, "OutboxRelay started");
  }

  /** Stop the background polling loop. */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    logger.info("OutboxRelay stopped");
  }

  /**
   * Single poll cycle: fetch pending rows, attempt to publish each.
   * Exposed as a public method so it can be invoked directly in tests
   * without waiting for the interval timer.
   */
  async poll(): Promise<{ published: number; failed: number }> {
    const client = await this.pool.connect();
    let published = 0;
    let failed = 0;

    try {
      // Lock a batch of pending rows for processing (FOR UPDATE SKIP LOCKED
      // allows multiple relay instances to process disjoint batches).
      const { rows } = await client.query<PendingEventRow>(
        `SELECT id, aggregate_id, event_type, payload, dedupe_key, attempts
         FROM event_outbox
         WHERE status = 'pending'
         ORDER BY created_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [this.batchSize],
      );

      for (const row of rows) {
        try {
          await this.broker.publish(row.event_type, row.payload, row.dedupe_key);

          // Broker acked — mark the row published.
          await client.query(
            `UPDATE event_outbox
             SET status = 'published', published_at = NOW()
             WHERE id = $1`,
            [row.id],
          );
          published++;
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          const nextAttempts = row.attempts + 1;
          const isTerminal = nextAttempts >= this.maxAttempts;

          await client.query(
            `UPDATE event_outbox
             SET attempts = $1,
                 last_error = $2,
                 status = $3
             WHERE id = $4`,
            [nextAttempts, errorMsg, isTerminal ? "failed" : "pending", row.id],
          );

          if (isTerminal) {
            logger.error(
              { outboxId: row.id, eventType: row.event_type, attempts: nextAttempts, error: errorMsg },
              "OutboxRelay: event permanently failed after max attempts",
            );
            failed++;
          } else {
            logger.warn(
              { outboxId: row.id, eventType: row.event_type, attempts: nextAttempts, error: errorMsg },
              "OutboxRelay: publish failed, will retry",
            );
          }
        }
      }
    } finally {
      client.release();
    }

    return { published, failed };
  }
}
