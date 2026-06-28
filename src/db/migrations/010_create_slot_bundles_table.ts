import { PoolClient } from "pg";
import { Migration } from "../migrationRunner.js";

/**
 * Migration 010 — create_slot_bundles_table
 *
 * Implements slot bundle products (Stellar Wave issue #399).
 *
 * A `slot_bundles` resource lets a supplier define a bundle of M-of-N slots
 * redeemable as a single purchase, with bundle-level inventory and pricing.
 * The `bundle_slots` mapping table tracks which slots belong to which bundle.
 *
 * Design decisions:
 *  - `slot_bundles.status` as ENUM (available/sold_out/discontinued) so the
 *    DB enforces valid lifecycle transitions.
 *  - `total_slots` = N (total slots in the bundle).
 *  - `pick_count` = M (how many slots the buyer can redeem).
 *  - `inventory` = remaining purchasable bundles (decremented atomically).
 *  - `discount_percent` = 0-100, applied to the sum of slot prices.
 *  - `bundle_slots` has a UNIQUE constraint on (bundle_id, slot_id) to
 *    prevent duplicate slot assignments within a bundle.
 *  - `bundle_slots.position` preserves the supplier's intended ordering.
 */
export const migration: Migration = {
  id: "010",
  name: "create_slot_bundles_table",

  async up(client: PoolClient): Promise<void> {
    await client.query(`
      CREATE TYPE slot_bundle_status AS ENUM ('available', 'sold_out', 'discontinued')
    `);

    await client.query(`
      CREATE TABLE slot_bundles (
        id                UUID                 PRIMARY KEY DEFAULT gen_random_uuid(),
        supplier_id       UUID                 NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name              TEXT                 NOT NULL,
        description       TEXT,
        total_slots       INTEGER              NOT NULL CHECK (total_slots > 0),
        pick_count        INTEGER              NOT NULL CHECK (pick_count > 0 AND pick_count <= total_slots),
        price_cents       INTEGER              NOT NULL CHECK (price_cents >= 0),
        discount_percent  INTEGER              NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent <= 100),
        inventory         INTEGER              NOT NULL DEFAULT 0 CHECK (inventory >= 0),
        status            slot_bundle_status   NOT NULL DEFAULT 'available',
        created_at        TIMESTAMPTZ          NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ          NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX idx_slot_bundles_supplier_id ON slot_bundles (supplier_id)
    `);

    await client.query(`
      CREATE INDEX idx_slot_bundles_status ON slot_bundles (status)
    `);

    await client.query(`
      CREATE TABLE bundle_slots (
        id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        bundle_id   UUID        NOT NULL REFERENCES slot_bundles(id) ON DELETE CASCADE,
        slot_id     UUID        NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
        position    INTEGER     NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (bundle_id, slot_id)
      )
    `);

    await client.query(`
      CREATE INDEX idx_bundle_slots_bundle_id ON bundle_slots (bundle_id)
    `);

    await client.query(`
      CREATE INDEX idx_bundle_slots_slot_id ON bundle_slots (slot_id)
    `);
  },

  async down(client: PoolClient): Promise<void> {
    await client.query(`DROP TABLE IF EXISTS bundle_slots`);
    await client.query(`DROP TABLE IF EXISTS slot_bundles`);
    await client.query(`DROP TYPE IF EXISTS slot_bundle_status`);
  },
};
