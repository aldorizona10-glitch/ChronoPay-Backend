/**
 * Routes for /api/v1/bundles — slot bundle product CRUD (Stellar Wave #399).
 *
 * Endpoints:
 *   GET    /api/v1/bundles          List bundles (paginated)
 *   GET    /api/v1/bundles/:id      Get a single bundle + its slot mappings
 *   POST   /api/v1/bundles          Create a new bundle
 *   PATCH  /api/v1/bundles/:id      Update bundle fields
 *   POST   /api/v1/bundles/:id/purchase   Atomically decrement inventory
 *   POST   /api/v1/bundles/:id/redeem/:slotId  Redeem a specific slot
 *   DELETE /api/v1/bundles/:id      Delete a bundle (cascades to mappings)
 */

import { Router, Request, Response } from "express";
import { pool } from "../db/pool.js";
import {
  BundleService,
  BundleNotFoundError,
  BundleValidationError,
  SlotNotAvailableError,
  OutOfStockError,
} from "../services/bundleService.js";
import { validateBody } from "../middleware/validation.js";
import {
  CreateBundleBodySchema,
  UpdateBundleBodySchema,
} from "../middleware/schemas.js";

const router = Router();
const bundleService = new BundleService(pool);

// ─── GET /api/v1/bundles ─────────────────────────────────────────────────────

router.get("/", async (req: Request, res: Response) => {
  try {
    const page = req.query.page ? parseInt(req.query.page as string) : 1;
    const limit = req.query.limit ? parseInt(req.query.limit as string) : 10;
    const supplierId = (req.query.supplierId as string) || undefined;
    const status = (req.query.status as string) || undefined;

    const result = await bundleService.listBundles({ page, limit, supplierId, status: status as any });

    res.json({
      success: true,
      data: result.data,
      page: result.page,
      limit: result.limit,
      total: result.total,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ─── GET /api/v1/bundles/:id ─────────────────────────────────────────────────

router.get("/:id", async (req: Request, res: Response) => {
  try {
    const result = await bundleService.getBundle(req.params.id);
    res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof BundleNotFoundError) {
      res.status(404).json({ success: false, error: error.message });
    } else {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  }
});

// ─── POST /api/v1/bundles ───────────────────────────────────────────────────

router.post("/", validateBody(CreateBundleBodySchema), async (req: Request, res: Response) => {
  try {
    // supplierId comes from auth context (hardcoded for now, replace with real auth)
    const supplierId = (req as any).user?.id ?? "00000000-0000-0000-0000-000000000001";

    const bundle = await bundleService.createBundle({
      supplierId,
      name: req.body.name,
      description: req.body.description,
      totalSlots: req.body.totalSlots,
      pickCount: req.body.pickCount,
      priceCents: req.body.priceCents,
      discountPercent: req.body.discountPercent,
      inventory: req.body.inventory,
      slotIds: req.body.slotIds,
    });

    res.status(201).json({ success: true, bundle });
  } catch (error) {
    if (error instanceof SlotNotAvailableError) {
      res.status(400).json({ success: false, error: error.message });
    } else if (error instanceof BundleValidationError) {
      res.status(422).json({ success: false, error: error.message });
    } else {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  }
});

// ─── PATCH /api/v1/bundles/:id ───────────────────────────────────────────────

router.patch("/:id", validateBody(UpdateBundleBodySchema), async (req: Request, res: Response) => {
  try {
    const bundle = await bundleService.updateBundle(req.params.id, req.body);
    res.json({ success: true, bundle });
  } catch (error) {
    if (error instanceof BundleNotFoundError) {
      res.status(404).json({ success: false, error: error.message });
    } else if (error instanceof BundleValidationError) {
      res.status(422).json({ success: false, error: error.message });
    } else {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  }
});

// ─── POST /api/v1/bundles/:id/purchase ───────────────────────────────────────

router.post("/:id/purchase", async (req: Request, res: Response) => {
  try {
    const bundle = await bundleService.purchaseBundle(req.params.id);
    res.json({ success: true, bundle });
  } catch (error) {
    if (error instanceof BundleNotFoundError) {
      res.status(404).json({ success: false, error: error.message });
    } else if (error instanceof OutOfStockError) {
      res.status(409).json({ success: false, error: error.message });
    } else if (error instanceof BundleValidationError) {
      res.status(422).json({ success: false, error: error.message });
    } else {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  }
});

// ─── POST /api/v1/bundles/:id/redeem/:slotId ─────────────────────────────────

router.post("/:id/redeem/:slotId", async (req: Request, res: Response) => {
  try {
    await bundleService.redeemSlot(req.params.id, req.params.slotId);
    res.json({ success: true, message: "Slot redeemed successfully" });
  } catch (error) {
    if (error instanceof BundleNotFoundError) {
      res.status(404).json({ success: false, error: error.message });
    } else if (error instanceof SlotNotAvailableError) {
      // Edge case: slot was deleted after bundle creation
      res.status(400).json({ success: false, error: error.message });
    } else if (error instanceof BundleValidationError) {
      res.status(422).json({ success: false, error: error.message });
    } else {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  }
});

// ─── DELETE /api/v1/bundles/:id ──────────────────────────────────────────────

router.delete("/:id", async (req: Request, res: Response) => {
  try {
    await bundleService.deleteBundle(req.params.id);
    res.json({ success: true, message: "Bundle deleted" });
  } catch (error) {
    if (error instanceof BundleNotFoundError) {
      res.status(404).json({ success: false, error: error.message });
    } else {
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  }
});

export { router };
export default router;
