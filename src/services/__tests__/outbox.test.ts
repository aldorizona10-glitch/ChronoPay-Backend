import { jest, describe, it, expect, beforeEach } from "@jest/globals";

// Mock the logger before importing the relay.
jest.mock("../../utils/logger.js", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { OutboxPublisher } from "../outboxPublisher.js";
import { OutboxRelay, OutboxBroker } from "../outboxRelay.js";

// ── Mock PoolClient / Pool ────────────────────────────────────────────────────
// The relay uses pool.connect() to get a client, then runs SELECT ... FOR UPDATE
// and UPDATE on it. We mock the client's query method to simulate rows.

function makeMockClient(rows: any[]) {
  let callIdx = 0;
  const queryResults: any[] = [
    { rows }, // SELECT pending
    ...rows.map(() => ({ rows: [] })), // one UPDATE published per row
  ];
  const client = {
    query: jest.fn().mockImplementation(() => {
      const res = queryResults[callIdx++] ?? { rows: [] };
      return Promise.resolve(res);
    }),
    release: jest.fn(),
  };
  return client;
}

function makeMockPool(client: any) {
  return { connect: jest.fn().mockResolvedValue(client) } as any;
}

const mockBroker: OutboxBroker = {
  publish: jest.fn(),
};

describe("OutboxPublisher", () => {
  it("inserts a pending event row into event_outbox via the transaction client", async () => {
    const client: any = { query: jest.fn().mockResolvedValue({ rows: [] }) };

    await OutboxPublisher.publish(client, {
      aggregateId: "booking-1",
      eventType: "booking.confirmed",
      payload: { bookingId: "booking-1", amount: 100 },
      dedupeKey: "booking:booking-1:confirmed",
    });

    expect(client.query).toHaveBeenCalledTimes(1);
    const [sql, params] = client.query.mock.calls[0];
    expect(sql).toContain("INSERT INTO event_outbox");
    expect(sql).toContain("'pending'");
    expect(params[1]).toBe("booking-1");
    expect(params[2]).toBe("booking.confirmed");
    expect(JSON.parse(params[3] as string)).toEqual({ bookingId: "booking-1", amount: 100 });
    expect(params[4]).toBe("booking:booking-1:confirmed");
  });
});

describe("OutboxRelay", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("publishes pending rows and marks them published after broker ack", async () => {
    const pendingRows = [
      {
        id: "evt-1",
        aggregate_id: "booking-1",
        event_type: "booking.confirmed",
        payload: { bookingId: "booking-1" },
        dedupe_key: "booking:booking-1:confirmed",
        attempts: 0,
      },
    ];
    const client = makeMockClient(pendingRows);
    const pool = makeMockPool(client);
    const relay = new OutboxRelay(pool, mockBroker, { pollIntervalMs: 60_000 });

    const result = await relay.poll();

    expect(result.published).toBe(1);
    expect(result.failed).toBe(0);
    expect(mockBroker.publish).toHaveBeenCalledTimes(1);
    expect(mockBroker.publish).toHaveBeenCalledWith(
      "booking.confirmed",
      { bookingId: "booking-1" },
      "booking:booking-1:confirmed",
    );
    // Second query on the client should be the UPDATE ... published
    expect(client.query).toHaveBeenCalledTimes(2);
    const updateSql = client.query.mock.calls[1][0] as string;
    expect(updateSql).toContain("status = 'published'");
    expect(updateSql).toContain("published_at = NOW()");
  });

  it("increments attempts and keeps status pending when broker throws (retryable)", async () => {
    const pendingRows = [
      {
        id: "evt-2",
        aggregate_id: "payout-1",
        event_type: "payout.failed",
        payload: { payoutId: "payout-1" },
        dedupe_key: "payout:payout-1:failed",
        attempts: 0,
      },
    ];
    const client = makeMockClient(pendingRows);
    const pool = makeMockPool(client);
    const failingBroker: OutboxBroker = {
      publish: jest.fn().mockRejectedValue(new Error("broker offline")),
    };
    const relay = new OutboxRelay(pool, failingBroker, {
      pollIntervalMs: 60_000,
      maxAttempts: 5,
    });

    const result = await relay.poll();

    expect(result.published).toBe(0);
    expect(result.failed).toBe(0); // not terminal yet
    expect(failingBroker.publish).toHaveBeenCalledTimes(1);
    const updateSql = client.query.mock.calls[1][0] as string;
    const updateParams = client.query.mock.calls[1][1] as unknown[];
    expect(updateSql).toContain("attempts = $1");
    // status is passed as $3 — 'pending' means retryable (not terminal)
    expect(updateParams[0]).toBe(1); // attempts incremented to 1
    expect(updateParams[1]).toBe("broker offline");
    expect(updateParams[2]).toBe("pending"); // still pending (retryable)
  });

  it("marks status failed after maxAttempts is reached (terminal)", async () => {
    const pendingRows = [
      {
        id: "evt-3",
        aggregate_id: "dispute-1",
        event_type: "dispute.opened",
        payload: { disputeId: "dispute-1" },
        dedupe_key: "dispute:dispute-1:opened",
        attempts: 4, // one away from max
      },
    ];
    const client = makeMockClient(pendingRows);
    const pool = makeMockPool(client);
    const failingBroker: OutboxBroker = {
      publish: jest.fn().mockRejectedValue(new Error("broker offline")),
    };
    const relay = new OutboxRelay(pool, failingBroker, {
      pollIntervalMs: 60_000,
      maxAttempts: 5,
    });

    const result = await relay.poll();

    expect(result.failed).toBe(1); // terminal
    const updateParams = client.query.mock.calls[1][1] as unknown[];
    // status is passed as $3 — 'failed' means terminal
    expect(updateParams[2]).toBe("failed");
  });

  it("handles zero pending rows gracefully (no broker calls)", async () => {
    const client = makeMockClient([]);
    const pool = makeMockPool(client);
    const relay = new OutboxRelay(pool, mockBroker, { pollIntervalMs: 60_000 });

    const result = await relay.poll();

    expect(result.published).toBe(0);
    expect(result.failed).toBe(0);
    expect(mockBroker.publish).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalled();
  });

  it("starts and stops the interval timer", () => {
    const client = makeMockClient([]);
    const pool = makeMockPool(client);
    const relay = new OutboxRelay(pool, mockBroker, { pollIntervalMs: 60_000 });

    relay.start();
    // @ts-expect-error - inspect private timer
    expect(relay.timer).not.toBeNull();

    relay.stop();
    // @ts-expect-error - inspect private timer
    expect(relay.timer).toBeNull();
  });
});
