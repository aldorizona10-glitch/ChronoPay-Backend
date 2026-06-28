/**
 * BundleService — slot bundle product service (Stellar Wave issue #399).
 *
 * A slot bundle lets a supplier define M-of-N slots redeemable as a single
 * purchase, with bundle-level inventory and pricing.
 *
 * Atomic inventory decrement uses SELECT ... FOR UPDATE inside a transaction
 * to prevent overselling under concurrent purchase requests.
 */

import { Pool, PoolClient } from "pg";
import { randomUUID } from "crypto";

// ─── Types ───────────────────────────────────────────────────────────────────

export type BundleStatus = "available" | "sold_out" | "discontinued";

export interface SlotBundle {
  id: string;
  supplierId: string;
  name: string;
  description: string | null;
  totalSlots: number;
  pickCount: number;
  priceCents: number;
  discountPercent: number;
  inventory: number;
  status: BundleStatus;
  createdAt: string;
  updatedAt: string;
}

export interface BundleSlot {
  id: string;
  bundleId: string;
  slotId: string;
  position: number;
}

export class BundleNotFoundError extends Error {
  constructor(id: string) {
    super(`Bundle with ID ${id} not found`);
    this.name = "BundleNotFoundError";
  }
}

export class BundleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleValidationError";
  }
}

export class SlotNotAvailableError extends Error {
  constructor(slotId: string) {
    super(`Slot ${slotId} is not available or has been deleted`);
    this.name = "SlotNotAvailableError";
  }
}

export class OutOfStockError extends Error {
  constructor(bundleId: string) {
    super(`Bundle ${bundleId} is out of stock`);
    this.name = "OutOfStockError";
  }
}

interface CreateBundleInput {
  supplierId: string;
  name: string;
  description?: string;
  totalSlots: number;
  pickCount: number;
  priceCents: number;
  discountPercent: number;
  inventory: number;
  slotIds: string[];
}

interface UpdateBundleInput {
  name?: string;
  description?: string;
  priceCents?: number;
  discountPercent?: number;
  inventory?: number;
  status?: BundleStatus;
}

// ─── Service ─────────────────────────────────────────────────────────────────

export class BundleService {
  constructor(private readonly pool: Pool) {}

  /**
   * Create a new slot bundle + its slot mappings in a single transaction.
   * Validates that all referenced slots exist and are available before
   * committing.
   */
  async createBundle(input: CreateBundleInput): Promise<SlotBundle> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      // Validate that all referenced slots exist and are available
      const { rows: slots } = await client.query(
        `SELECT id FROM slots WHERE id = ANY($1) AND status = 'available'`,
        [input.slotIds],
      );
      if (slots.length !== input.slotIds.length) {
        const found = new Set(slots.map((s) => s.id));
        const missing = input.slotIds.filter((id) => !found.has(id));
        throw new SlotNotAvailableError(missing[0]);
      }

      const bundleId = randomUUID();
      const { rows } = await client.query(
        `INSERT INTO slot_bundles
           (id, supplier_id, name, description, total_slots, pick_count,
            price_cents, discount_percent, inventory, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'available')
         RETURNING *`,
        [
          bundleId,
          input.supplierId,
          input.name,
          input.description ?? null,
          input.totalSlots,
          input.pickCount,
          input.priceCents,
          input.discountPercent,
          input.inventory,
        ],
      );

      // Insert bundle_slots mappings
      for (let i = 0; i < input.slotIds.length; i++) {
        await client.query(
          `INSERT INTO bundle_slots (id, bundle_id, slot_id, position)
           VALUES ($1, $2, $3, $4)`,
          [randomUUID(), bundleId, input.slotIds[i], i],
        );
      }

      await client.query("COMMIT");
      return this.mapBundleRow(rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /** Get a bundle by ID, including its slot mappings. */
  async getBundle(id: string): Promise<{ bundle: SlotBundle; slots: BundleSlot[] }> {
    const { rows: bundleRows } = await this.pool.query(
      `SELECT * FROM slot_bundles WHERE id = $1`,
      [id],
    );
    if (bundleRows.length === 0) throw new BundleNotFoundError(id);

    const { rows: slotRows } = await this.pool.query(
      `SELECT * FROM bundle_slots WHERE bundle_id = $1 ORDER BY position`,
      [id],
    );

    return {
      bundle: this.mapBundleRow(bundleRows[0]),
      slots: slotRows.map(this.mapBundleSlotRow),
    };
  }

  /** List bundles with pagination. Optional filter by supplier or status. */
  async listBundles(options: {
    page?: number;
    limit?: number;
    supplierId?: string;
    status?: BundleStatus;
  } = {}): Promise<{ data: SlotBundle[]; total: number; page: number; limit: number }> {
    const page = options.page ?? 1;
    const limit = Math.min(options.limit ?? 10, 100);
    const offset = (page - 1) * limit;

    const where: string[] = [];
    const params: unknown[] = [];
    let paramIdx = 1;

    if (options.supplierId) {
      where.push(`supplier_id = $${paramIdx++}`);
      params.push(options.supplierId);
    }
    if (options.status) {
      where.push(`status = $${paramIdx++}`);
      params.push(options.status);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM slot_bundles ${whereClause}`,
      params,
    );
    const total = countRes.rows[0].total;

    const dataRes = await this.pool.query(
      `SELECT * FROM slot_bundles ${whereClause} ORDER BY created_at DESC LIMIT $${paramIdx++} OFFSET $${paramIdx++}`,
      [...params, limit, offset],
    );

    return {
      data: dataRes.rows.map(this.mapBundleRow),
      total,
      page,
      limit,
    };
  }

  /** Update bundle fields. Does NOT allow changing totalSlots/pickCount. */
  async updateBundle(id: string, input: UpdateBundleInput): Promise<SlotBundle> {
    const setClauses: string[] = [];
    const params: unknown[] = [];
    let paramIdx = 1;

    if (input.name !== undefined) {
      setClauses.push(`name = $${paramIdx++}`);
      params.push(input.name);
    }
    if (input.description !== undefined) {
      setClauses.push(`description = $${paramIdx++}`);
      params.push(input.description);
    }
    if (input.priceCents !== undefined) {
      setClauses.push(`price_cents = $${paramIdx++}`);
      params.push(input.priceCents);
    }
    if (input.discountPercent !== undefined) {
      setClauses.push(`discount_percent = $${paramIdx++}`);
      params.push(input.discountPercent);
    }
    if (input.inventory !== undefined) {
      setClauses.push(`inventory = $${paramIdx++}`);
      params.push(input.inventory);
    }
    if (input.status !== undefined) {
      setClauses.push(`status = $${paramIdx++}`);
      params.push(input.status);
    }

    if (setClauses.length === 0) {
      throw new BundleValidationError("No fields to update");
    }

    setClauses.push(`updated_at = NOW()`);
    params.push(id);

    const { rows } = await this.pool.query(
      `UPDATE slot_bundles SET ${setClauses.join(", ")} WHERE id = $${paramIdx++} RETURNING *`,
      params,
    );

    if (rows.length === 0) throw new BundleNotFoundError(id);
    return this.mapBundleRow(rows[0]);
  }

  /**
   * Atomically decrement bundle inventory on purchase.
   * Uses SELECT ... FOR UPDATE to prevent overselling under concurrency.
   * If inventory reaches 0, status is automatically set to 'sold_out'.
   *
   * Returns the updated bundle.
   */
  async purchaseBundle(id: string): Promise<SlotBundle> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      // Lock the row for the duration of this transaction
      const { rows } = await client.query(
        `SELECT * FROM slot_bundles WHERE id = $1 FOR UPDATE`,
        [id],
      );

      if (rows.length === 0) {
        throw new BundleNotFoundError(id);
      }

      const bundle = rows[0];
      if (bundle.status !== "available") {
        throw new BundleValidationError(`Bundle is ${bundle.status}, cannot purchase`);
      }
      if (bundle.inventory <= 0) {
        throw new OutOfStockError(id);
      }

      const newInventory = bundle.inventory - 1;
      const newStatus = newInventory === 0 ? "sold_out" : "available";

      const { rows: updated } = await client.query(
        `UPDATE slot_bundles
         SET inventory = $1, status = $2, updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [newInventory, newStatus, id],
      );

      await client.query("COMMIT");
      return this.mapBundleRow(updated[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /** Delete a bundle and its slot mappings (CASCADE). */
  async deleteBundle(id: string): Promise<void> {
    const { rowCount } = await this.pool.query(
      `DELETE FROM slot_bundles WHERE id = $1`,
      [id],
    );
    if (rowCount === 0) throw new BundleNotFoundError(id);
  }

  /**
   * Redeem a specific slot from a bundle. Validates that the slot still
   * exists and is available at redemption time.
   */
  async redeemSlot(bundleId: string, slotId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      // Verify the slot belongs to this bundle
      const { rows: mapping } = await client.query(
        `SELECT * FROM bundle_slots WHERE bundle_id = $1 AND slot_id = $2 FOR UPDATE`,
        [bundleId, slotId],
      );
      if (mapping.length === 0) {
        throw new BundleValidationError(`Slot ${slotId} does not belong to bundle ${bundleId}`);
      }

      // Verify the underlying slot still exists and is available
      const { rows: slot } = await client.query(
        `SELECT * FROM slots WHERE id = $1 AND status = 'available'`,
        [slotId],
      );
      if (slot.length === 0) {
        throw new SlotNotAvailableError(slotId);
      }

      // Mark the slot as booked (consumed by the bundle redemption)
      await client.query(
        `UPDATE slots SET status = 'booked', updated_at = NOW() WHERE id = $1`,
        [slotId],
      );

      // Remove the mapping so the slot can't be redeemed twice
      await client.query(
        `DELETE FROM bundle_slots WHERE bundle_id = $1 AND slot_id = $2`,
        [bundleId, slotId],
      );

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ─── Row mappers ────────────────────────────────────────────────────────────

  private mapBundleRow(row: Record<string, unknown>): SlotBundle {
    return {
      id: row.id as string,
      supplierId: row.supplier_id as string,
      name: row.name as string,
      description: (row.description as string) ?? null,
      totalSlots: row.total_slots as number,
      pickCount: row.pick_count as number,
      priceCents: row.price_cents as number,
      discountPercent: row.discount_percent as number,
      inventory: row.inventory as number,
      status: row.status as BundleStatus,
      createdAt: new Date(row.created_at as string).toISOString(),
      updatedAt: new Date(row.updated_at as string).toISOString(),
    };
  }

  private mapBundleSlotRow(row: Record<string, unknown>): BundleSlot {
    return {
      id: row.id as string,
      bundleId: row.bundle_id as string,
      slotId: row.slot_id as string,
      position: row.position as number,
    };
  }
}
