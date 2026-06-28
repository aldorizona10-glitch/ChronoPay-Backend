import { jest, describe, it, expect, beforeEach } from "@jest/globals";

// Mock the pool before importing the service.
const mockClient = {
  query: jest.fn(),
  release: jest.fn(),
};

const mockPool = {
  connect: jest.fn().mockResolvedValue(mockClient),
  query: jest.fn(),
};

jest.mock("../../db/pool.js", () => ({
  pool: mockPool,
  query: jest.fn(),
}));

import {
  BundleService,
  BundleNotFoundError,
  BundleValidationError,
  SlotNotAvailableError,
  OutOfStockError,
} from "../bundleService.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

const BUNDLE_ID = "bundle-uuid-1";
const SLOT_ID_1 = "11111111-1111-1111-1111-111111111111";
const SLOT_ID_2 = "22222222-2222-2222-2222-222222222222";
const SUPPLIER_ID = "00000000-0000-0000-0000-000000000001";

const sampleBundleRow = {
  id: BUNDLE_ID,
  supplier_id: SUPPLIER_ID,
  name: "Lunch Bundle",
  description: "5 slots pick 3",
  total_slots: 5,
  pick_count: 3,
  price_cents: 5000,
  discount_percent: 20,
  inventory: 10,
  status: "available",
  created_at: new Date("2026-06-27T10:00:00Z"),
  updated_at: new Date("2026-06-27T10:00:00Z"),
};

function resetMocks() {
  // Use mockReset (not clearAllMocks) to purge leftover mockResolvedValueOnce
  // values from previous tests, preventing cross-test contamination.
  mockClient.query.mockReset();
  mockClient.release.mockReset();
  mockPool.connect.mockReset();
  mockPool.connect.mockResolvedValue(mockClient);
  mockPool.query.mockReset();
}

describe("BundleService", () => {
  let service: BundleService;

  beforeEach(() => {
    resetMocks();
    service = new BundleService(mockPool as any);
  });

  // ── createBundle ─────────────────────────────────────────────────────────────

  describe("createBundle", () => {
    it("creates a bundle with slot mappings in a transaction", async () => {
      // Mock: BEGIN, slot validation, bundle INSERT, slot mapping INSERTs, COMMIT
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({
          rows: [{ id: SLOT_ID_1 }, { id: SLOT_ID_2 }], // slot validation
        })
        .mockResolvedValueOnce({ rows: [sampleBundleRow] }) // bundle INSERT
        .mockResolvedValueOnce({ rows: [] }) // mapping 1
        .mockResolvedValueOnce({ rows: [] }) // mapping 2
        .mockResolvedValueOnce({ rows: [] }); // COMMIT

      const bundle = await service.createBundle({
        supplierId: SUPPLIER_ID,
        name: "Lunch Bundle",
        description: "5 slots pick 3",
        totalSlots: 5,
        pickCount: 3,
        priceCents: 5000,
        discountPercent: 20,
        inventory: 10,
        slotIds: [SLOT_ID_1, SLOT_ID_2],
      });

      expect(bundle.id).toBe(BUNDLE_ID);
      expect(bundle.totalSlots).toBe(5);
      // Verify BEGIN was the first call
      expect(mockClient.query.mock.calls[0][0]).toBe("BEGIN");
      // Verify COMMIT was the last call
      expect(mockClient.query.mock.calls[mockClient.query.mock.calls.length - 1][0]).toBe("COMMIT");
      expect(mockClient.release).toHaveBeenCalled();
    });

    it("rolls back and throws SlotNotAvailableError when a slot is missing", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [{ id: SLOT_ID_1 }] }) // only 1 found
        .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

      await expect(
        service.createBundle({
          supplierId: SUPPLIER_ID,
          name: "Bad Bundle",
          totalSlots: 5,
          pickCount: 3,
          priceCents: 5000,
          discountPercent: 0,
          inventory: 1,
          slotIds: [SLOT_ID_1, SLOT_ID_2],
        }),
      ).rejects.toThrow(SlotNotAvailableError);

      const calls = mockClient.query.mock.calls;
      const lastCall = calls[calls.length - 1];
      expect(lastCall[0]).toBe("ROLLBACK");
    });
  });

  // ── getBundle ───────────────────────────────────────────────────────────────

  describe("getBundle", () => {
    it("returns bundle + slot mappings when found", async () => {
      mockPool.query
        .mockResolvedValueOnce({ rows: [sampleBundleRow] })
        .mockResolvedValueOnce({
          rows: [{ id: "m1", bundle_id: BUNDLE_ID, slot_id: SLOT_ID_1, position: 0 }],
        });

      const result = await service.getBundle(BUNDLE_ID);
      expect(result.bundle.name).toBe("Lunch Bundle");
      expect(result.slots).toHaveLength(1);
    });

    it("throws BundleNotFoundError when not found", async () => {
      mockPool.query.mockResolvedValueOnce({ rows: [] });

      await expect(service.getBundle("nonexistent")).rejects.toThrow(BundleNotFoundError);
    });
  });

  // ── listBundles ─────────────────────────────────────────────────────────────

  describe("listBundles", () => {
    it("returns paginated bundles", async () => {
      mockPool.query
        .mockResolvedValueOnce({ rows: [{ total: 1 }] }) // COUNT
        .mockResolvedValueOnce({ rows: [sampleBundleRow] }); // SELECT

      const result = await service.listBundles({ page: 1, limit: 10 });

      expect(result.data).toHaveLength(1);
      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
    });

    it("filters by supplierId and status", async () => {
      mockPool.query
        .mockResolvedValueOnce({ rows: [{ total: 0 }] })
        .mockResolvedValueOnce({ rows: [] });

      const result = await service.listBundles({
        supplierId: SUPPLIER_ID,
        status: "available",
      });

      expect(result.data).toHaveLength(0);
      // Verify WHERE clause was built
      const countQuery = mockPool.query.mock.calls[0][0] as string;
      expect(countQuery).toContain("supplier_id");
      expect(countQuery).toContain("status");
    });
  });

  // ── updateBundle ────────────────────────────────────────────────────────────

  describe("updateBundle", () => {
    it("updates only provided fields", async () => {
      mockPool.query.mockResolvedValueOnce({ rows: [{ ...sampleBundleRow, name: "Updated" }] });

      const result = await service.updateBundle(BUNDLE_ID, { name: "Updated" });
      expect(result.name).toBe("Updated");
      const sql = mockPool.query.mock.calls[0][0] as string;
      expect(sql).toContain("name = $1");
      expect(sql).toContain("updated_at = NOW()");
    });

    it("throws BundleValidationError when no fields provided", async () => {
      await expect(service.updateBundle(BUNDLE_ID, {})).rejects.toThrow(BundleValidationError);
    });

    it("throws BundleNotFoundError when bundle does not exist", async () => {
      mockPool.query.mockResolvedValueOnce({ rows: [] });

      await expect(service.updateBundle("nonexistent", { name: "X" })).rejects.toThrow(BundleNotFoundError);
    });
  });

  // ── purchaseBundle (atomic inventory decrement) ──────────────────────────────

  describe("purchaseBundle", () => {
    it("atomically decrements inventory and commits", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [{ ...sampleBundleRow, inventory: 5 }] }) // SELECT FOR UPDATE
        .mockResolvedValueOnce({ rows: [{ ...sampleBundleRow, inventory: 4 }] }) // UPDATE
        .mockResolvedValueOnce({ rows: [] }); // COMMIT

      const result = await service.purchaseBundle(BUNDLE_ID);

      expect(result.inventory).toBe(4);
      expect(result.status).toBe("available"); // still available (inventory > 0)
      expect(mockClient.query.mock.calls[0][0]).toBe("BEGIN");
      expect(mockClient.query.mock.calls[mockClient.query.mock.calls.length - 1][0]).toBe("COMMIT");
    });

    it("sets status to sold_out when inventory reaches 0", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [{ ...sampleBundleRow, inventory: 1 }] }) // SELECT FOR UPDATE
        .mockResolvedValueOnce({ rows: [{ ...sampleBundleRow, inventory: 0, status: "sold_out" }] }) // UPDATE
        .mockResolvedValueOnce({ rows: [] }); // COMMIT

      const result = await service.purchaseBundle(BUNDLE_ID);
      expect(result.inventory).toBe(0);
      expect(result.status).toBe("sold_out");
    });

    it("throws OutOfStockError when inventory is 0", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [{ ...sampleBundleRow, inventory: 0 }] }) // SELECT FOR UPDATE
        .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

      await expect(service.purchaseBundle(BUNDLE_ID)).rejects.toThrow(OutOfStockError);

      const calls = mockClient.query.mock.calls;
      expect(calls[calls.length - 1][0]).toBe("ROLLBACK");
    });

    it("throws BundleValidationError when bundle is not available", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({
          rows: [{ ...sampleBundleRow, inventory: 5, status: "discontinued" }],
        })
        .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

      await expect(service.purchaseBundle(BUNDLE_ID)).rejects.toThrow(BundleValidationError);
    });

    it("throws BundleNotFoundError when bundle does not exist", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [] }) // SELECT FOR UPDATE (empty)
        .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

      await expect(service.purchaseBundle("nonexistent")).rejects.toThrow(BundleNotFoundError);
    });

    it("rolls back on error (crash between insert and publish must not lose event)", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [{ ...sampleBundleRow, inventory: 5 }] })
        .mockRejectedValueOnce(new Error("simulated crash during UPDATE"))
        .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

      await expect(service.purchaseBundle(BUNDLE_ID)).rejects.toThrow("simulated crash");
      const calls = mockClient.query.mock.calls;
      expect(calls[calls.length - 1][0]).toBe("ROLLBACK");
      expect(mockClient.release).toHaveBeenCalled();
    });
  });

  // ── redeemSlot (edge case: slot deleted after bundle creation) ──────────────

  describe("redeemSlot", () => {
    it("redeems a slot and removes the mapping", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [{ id: "m1", bundle_id: BUNDLE_ID, slot_id: SLOT_ID_1, position: 0 }] })
        .mockResolvedValueOnce({ rows: [{ id: SLOT_ID_1, status: "available" }] })
        .mockResolvedValueOnce({ rows: [] }) // UPDATE slot status
        .mockResolvedValueOnce({ rows: [] }) // DELETE mapping
        .mockResolvedValueOnce({ rows: [] }); // COMMIT

      await service.redeemSlot(BUNDLE_ID, SLOT_ID_1);

      // Verify BEGIN was first and COMMIT was last
      expect(mockClient.query.mock.calls[0][0]).toBe("BEGIN");
      expect(mockClient.query.mock.calls[mockClient.query.mock.calls.length - 1][0]).toBe("COMMIT");
    });

    it("throws BundleValidationError when slot does not belong to bundle", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [] }) // mapping not found
        .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

      await expect(service.redeemSlot(BUNDLE_ID, SLOT_ID_2)).rejects.toThrow(BundleValidationError);
    });

    it("throws SlotNotAvailableError when underlying slot was deleted", async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [{ id: "m1", bundle_id: BUNDLE_ID, slot_id: SLOT_ID_1, position: 0 }] })
        .mockResolvedValueOnce({ rows: [] }) // slot not found (deleted)
        .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

      await expect(service.redeemSlot(BUNDLE_ID, SLOT_ID_1)).rejects.toThrow(SlotNotAvailableError);
    });
  });

  // ── deleteBundle ─────────────────────────────────────────────────────────────

  describe("deleteBundle", () => {
    it("deletes the bundle (CASCADE removes mappings)", async () => {
      mockPool.query.mockResolvedValueOnce({ rowCount: 1 });

      await service.deleteBundle(BUNDLE_ID);
      expect(mockPool.query).toHaveBeenCalledWith(
        "DELETE FROM slot_bundles WHERE id = $1",
        [BUNDLE_ID],
      );
    });

    it("throws BundleNotFoundError when bundle does not exist", async () => {
      mockPool.query.mockResolvedValueOnce({ rowCount: 0 });

      await expect(service.deleteBundle("nonexistent")).rejects.toThrow(BundleNotFoundError);
    });
  });
});
