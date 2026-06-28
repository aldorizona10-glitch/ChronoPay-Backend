/**
 * OutboxPublisher — transactional outbox pattern (Stellar Wave issue #425).
 *
 * Domain events are persisted into the `event_outbox` table *inside the same
 * DB transaction* as the state change that produced them. A separate relay
 * worker (OutboxRelay) then publishes the rows to the broker and marks them
 * published only after the broker acks.
 *
 * This guarantees that an event can never be lost if the process crashes
 * between commit and publish — the un-published row is simply picked up by
 * the relay on the next poll.
 *
 * Usage:
 *   const tx = await pool.connect();
 *   try {
 *     await tx.query('BEGIN');
 *     // ... your state-change INSERT/UPDATE ...
 *     await OutboxPublisher.publish(tx, {
 *       aggregateId: booking.id,
 *       eventType: 'booking.confirmed',
 *       payload: { bookingId: booking.id, amount: booking.amount },
 *       dedupeKey: `booking:${booking.id}:confirmed`,
 *     });
 *     await tx.query('COMMIT');
 *   } catch (err) {
 *     await tx.query('ROLLBACK');
 *     throw err;
 *   } finally {
 *     tx.release();
 *   }
 */

import { PoolClient } from "pg";
import { randomUUID } from "crypto";

export interface OutboxEvent {
  /** ID of the aggregate (entity) this event relates to. */
  aggregateId: string;
  /** Logical event type, e.g. "booking.confirmed", "payout.failed". */
  eventType: string;
  /** JSON-serialisable event payload. */
  payload: Record<string, unknown>;
  /**
   * Stable dedupe key. Must be unique per logical event occurrence so the
   * consumer can suppress duplicates delivered by the at-least-once relay.
   * e.g. `booking:${bookingId}:confirmed`
   */
  dedupeKey: string;
}

export class OutboxPublisher {
  /**
   * Persist an event into the `event_outbox` table.
   *
   * IMPORTANT: this must be called *inside* the caller's DB transaction,
   * passing the transaction's `PoolClient`. The INSERT is then atomic with
   * the caller's state change — if the transaction rolls back, the outbox
   * row is rolled back too, so no orphan event is ever published.
   */
  static async publish(client: PoolClient, event: OutboxEvent): Promise<void> {
    await client.query(
      `INSERT INTO event_outbox (id, aggregate_id, event_type, payload, dedupe_key, status)
       VALUES ($1, $2, $3, $4, $5, 'pending')`,
      [
        randomUUID(),
        event.aggregateId,
        event.eventType,
        JSON.stringify(event.payload),
        event.dedupeKey,
      ],
    );
  }
}
