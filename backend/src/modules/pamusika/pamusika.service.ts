import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/env.js';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../utils/app-error.js';
import { businessToday } from '../../utils/dates.js';
import { logger } from '../../utils/logger.js';
import { recordAudit } from '../audit/audit.js';
import type { PublicUser } from '../auth/roles.js';
import { createSubmittedOrderIn, type OrderLineInput } from '../orders/orders.service.js';
import { toBaseQuantity } from '../products/products.service.js';
import { PamusikaError, type PamusikaClient, type PamusikaItem } from './pamusika-client.js';

// Orders from Pamusika's businesses become submitted Snackify orders from a subsidiary that stands
// for each business. Products are matched once by name and unit; a product Snackify does not have
// yet is added as a new product and matched automatically (the Head Office can re-match it later).
// Only an item whose product was switched off waits to be matched by hand. Once the Head Office approves an order at actual prices, the
// cost goes back to Pamusika, which bills the business (retried until it is accepted).

/** Lower case with single spaces: how names are compared. */
export const matchKey = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * The maximum price when Pamusika gives no price: no limit in practice, yet small enough that a
 * line of up to 1,000,000 units still fits its numeric(14, 2) total.
 */
export const NO_LIMIT = '999999.99';
/** Bills are retried automatically this many times; after that only by hand. */
const AUTO_RETRIES = 20;

interface StoredOrder {
  pamusika_order_id: string;
  business_id: number;
  business_name: string;
  items: PamusikaItem[];
  note: string | null;
  ordered_at: Date;
}

export interface WaitingOrder {
  pamusikaOrderId: string;
  businessName: string;
  orderedAt: Date;
  note: string | null;
  items: (PamusikaItem & { matched: boolean })[];
}

export interface PamusikaStatus {
  /** False when Snackify has no Pamusika keys: nothing is fetched or sent. */
  configured: boolean;
  lastSyncAt: Date | null;
  lastSyncError: string | null;
  /** Orders waiting for products to be matched. */
  waiting: WaitingOrder[];
  /** The product names and units still to match, with how many waiting orders use each. */
  unmatched: { productName: string; unit: string; orders: number }[];
  /** Approved orders whose bill Pamusika has not accepted yet. */
  unsentBills: {
    orderId: string;
    orderNumber: string;
    businessName: string;
    billStatus: 'PENDING' | 'FAILED';
    billError: string | null;
  }[];
}

export interface ProductMatch {
  productName: string;
  unit: string;
  product: { id: string; sku: string; description: string };
  unitRef: { id: string; code: string; name: string };
  matchedBy: { id: string; fullName: string };
  matchedAt: Date;
}

export interface SyncResult {
  fetched: number;
  added: number;
  ordersCreated: string[];
  billsSent: number;
}

const forbidden = () =>
  new AppError(403, 'FORBIDDEN', 'Only the Head Office handles orders from Pamusika.');

export function pamusikaService(pool: pg.Pool, config: AppConfig, client: PamusikaClient | null) {
  let lastSyncAt: Date | null = null;
  let lastSyncError: string | null = null;
  let running: Promise<SyncResult> | null = null;

  /** The (inactive, sign-in-less) user that places Pamusika's orders. */
  async function systemUser(db: pg.PoolClient): Promise<PublicUser> {
    const found = await db.query<{ id: string; organisation_id: string }>(
      `SELECT id, organisation_id FROM users WHERE username = 'pamusika'`,
    );
    let row = found.rows[0];
    if (!row) {
      const created = await db.query<{ id: string; organisation_id: string }>(
        `INSERT INTO users (username, full_name, organisation_id, password_hash, is_active,
                            must_change_pin)
         VALUES ('pamusika', 'Pamusika (automatic)', hq_organisation_id(),
                 '$argon2id$v=19$m=65536,t=3,p=4$bm90LWEtcGFzc3dvcmQ$bm90LWEtcGFzc3dvcmQ',
                 false, false)
         ON CONFLICT (username) DO UPDATE SET username = EXCLUDED.username
         RETURNING id, organisation_id`,
      );
      row = created.rows[0] as { id: string; organisation_id: string };
    }
    return {
      id: row.id,
      username: 'pamusika',
      fullName: 'Pamusika (automatic)',
      organisation: { id: row.organisation_id, type: 'HQ' },
      roles: [],
      permissions: [],
      mustChangePin: false,
    } as unknown as PublicUser;
  }

  /** The subsidiary standing for a Pamusika business, made the first time it orders. */
  async function businessOrganisation(
    db: pg.PoolClient,
    order: StoredOrder,
    actor: PublicUser,
  ): Promise<string> {
    const { rows } = await db.query<{ organisation_id: string }>(
      'SELECT organisation_id FROM pamusika_businesses WHERE business_id = $1',
      [order.business_id],
    );
    if (rows[0]) return rows[0].organisation_id;
    const code = `PAMUSIKA-${order.business_id}`.slice(0, 20);
    const name = order.business_name.slice(0, 120);
    const { rows: created } = await db.query<{ id: string }>(
      `INSERT INTO organisations (code, name, organisation_type) VALUES ($1, $2, 'SUBSIDIARY')
       ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code
       RETURNING id`,
      [code, name],
    );
    const organisationId = (created[0] as { id: string }).id;
    await db.query(
      `INSERT INTO pamusika_businesses (business_id, name, organisation_id) VALUES ($1, $2, $3)`,
      [order.business_id, order.business_name, organisationId],
    );
    await recordAudit(db, {
      actorUserId: actor.id,
      action: 'pamusika.business_added',
      entityType: 'organisation',
      entityId: organisationId,
      organisationId,
      details: { businessId: order.business_id, businessName: order.business_name, code },
    });
    return organisationId;
  }

  async function matchesFor(
    db: pg.PoolClient | pg.Pool,
    items: PamusikaItem[],
  ): Promise<({ productId: string; unitId: string } | null)[]> {
    const { rows } = await db.query<{
      name_key: string;
      unit_key: string;
      product_id: string;
      unit_id: string;
    }>(
      `SELECT m.name_key, m.unit_key, m.product_id, m.unit_id
       FROM pamusika_product_matches m JOIN products p ON p.id = m.product_id AND p.is_active
       WHERE (m.name_key, m.unit_key) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
      [items.map((item) => matchKey(item.productName)), items.map((item) => matchKey(item.unit))],
    );
    return items.map((item) => {
      const match = rows.find(
        (row) =>
          row.name_key === matchKey(item.productName) && row.unit_key === matchKey(item.unit),
      );
      return match ? { productId: match.product_id, unitId: match.unit_id } : null;
    });
  }

  /**
   * The Snackify unit for a Pamusika unit ("box of 12" → box_of_12), added the first time it is
   * seen. No unit, or one already switched off, means pack.
   */
  async function unitFor(db: pg.PoolClient, unit: string): Promise<string> {
    const name = unit.trim().replace(/\s+/g, ' ').slice(0, 40).trim();
    const code = matchKey(name)
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 20)
      .replace(/_+$/, '');
    if (/^[a-z][a-z0-9_]*$/.test(code)) {
      await db.query(
        'INSERT INTO units (code, name) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING',
        [code, name],
      );
      const { rows } = await db.query<{ id: string }>(
        'SELECT id FROM units WHERE code = $1 AND is_active',
        [code],
      );
      if (rows[0]) return rows[0].id;
    }
    const { rows } = await db.query<{ id: string }>('SELECT pack_unit_id() AS id');
    return (rows[0] as { id: string }).id;
  }

  /** A SKU like PAM-COOKING-OIL-2L that no product has yet. */
  async function freeSku(db: pg.PoolClient, productName: string): Promise<string> {
    const base = `PAM-${productName.toUpperCase().replace(/[^A-Z0-9]+/g, '-')}`
      .slice(0, 34)
      .replace(/-+$/, '');
    for (let n = 1; n < 100; n += 1) {
      const sku = n === 1 ? base : `${base}-${n}`;
      const { rowCount } = await db.query('SELECT 1 FROM products WHERE sku = $1', [sku]);
      if (!rowCount) return sku;
    }
    return `PAM-${randomBytes(6).toString('hex').toUpperCase()}`;
  }

  /**
   * Adds a Pamusika item as a Snackify product (named as Pamusika names it, sized by its unit)
   * and remembers the match. A product with that name and size already in Snackify is used
   * instead. One switched off stays off: the item then waits to be matched by hand.
   */
  async function addProduct(
    db: pg.PoolClient,
    item: PamusikaItem,
    actor: PublicUser,
  ): Promise<{ productId: string; unitId: string } | null> {
    const name = item.productName.trim().replace(/\s+/g, ' ').slice(0, 100).trim();
    if (!name) return null;
    const size = item.unit.trim().replace(/\s+/g, ' ').slice(0, 40).trim() || 'Pack';
    const flavour = 'Standard';
    const { rows: existing } = await db.query<{
      id: string;
      base_unit_id: string;
      is_active: boolean;
    }>(
      `SELECT id, base_unit_id, is_active FROM products
       WHERE lower(name) = lower($1) AND lower(flavour) = lower($2) AND lower(size) = lower($3)`,
      [name, flavour, size],
    );
    let product = existing[0] ? { id: existing[0].id, unitId: existing[0].base_unit_id } : null;
    if (existing[0] && !existing[0].is_active) return null;
    if (!product) {
      const unitId = await unitFor(db, item.unit);
      const sku = await freeSku(db, name);
      const price = (item.recommendedPrice ?? 0).toFixed(2);
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO products (sku, name, flavour, size, default_price, base_unit_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [sku, name, flavour, size, price, unitId],
      );
      product = { id: (rows[0] as { id: string }).id, unitId };
      await recordAudit(db, {
        actorUserId: actor.id,
        action: 'product.created',
        entityType: 'product',
        entityId: product.id,
        details: { sku, name, flavour, size, defaultPrice: price, source: 'pamusika' },
      });
    }
    await db.query(
      `INSERT INTO pamusika_product_matches (name_key, unit_key, product_name, unit_name,
                                             product_id, unit_id, matched_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (name_key, unit_key) DO UPDATE
         SET product_name = EXCLUDED.product_name, unit_name = EXCLUDED.unit_name,
             product_id = EXCLUDED.product_id, unit_id = EXCLUDED.unit_id,
             matched_by = EXCLUDED.matched_by, matched_at = now()`,
      [
        matchKey(item.productName),
        matchKey(item.unit),
        item.productName.trim(),
        item.unit.trim(),
        product.id,
        product.unitId,
        actor.id,
      ],
    );
    await recordAudit(db, {
      actorUserId: actor.id,
      action: 'pamusika.product_matched',
      entityType: 'product',
      entityId: product.id,
      details: { productName: item.productName, unit: item.unit, automatic: true },
    });
    return { productId: product.id, unitId: product.unitId };
  }

  /** Snackify order lines for a Pamusika order (items for the same product and unit merged). */
  function orderLines(
    items: PamusikaItem[],
    matches: { productId: string; unitId: string }[],
  ): OrderLineInput[] {
    const lines = new Map<string, OrderLineInput & { wording: string[]; quantity: number }>();
    items.forEach((item, index) => {
      const match = matches[index] as { productId: string; unitId: string };
      const key = `${match.productId}/${match.unitId}`;
      const price = item.recommendedPrice === null ? null : item.recommendedPrice.toFixed(2);
      const wording = `${item.qty} ${item.unit} ${item.productName}`.replace(/\s+/g, ' ');
      const line = lines.get(key);
      if (line) {
        line.quantity += item.qty;
        line.wording.push(wording);
        if (price !== null && Number(price) > Number(line.maximumUnitPrice)) {
          line.maximumUnitPrice = price;
        }
      } else {
        lines.set(key, {
          productId: match.productId,
          unitId: match.unitId,
          requestedQuantity: 0,
          quantity: item.qty,
          expectedUnitPrice: price ?? '0.00',
          maximumUnitPrice: price ?? NO_LIMIT,
          notes: null,
          wording: [wording],
        });
      }
    });
    return [...lines.values()].map(({ wording, quantity, ...line }) => ({
      ...line,
      // Snackify counts whole units: part of a unit is ordered as a whole one.
      requestedQuantity: Math.max(1, Math.ceil(quantity - 1e-9)),
      notes: `Pamusika: ${wording.join('; ')}`.slice(0, 500),
    }));
  }

  /** Turns every waiting order whose products are all matched into a Snackify order. */
  async function createWaitingOrders(): Promise<string[]> {
    const { rows: waiting } = await pool.query<{ pamusika_order_id: string }>(
      'SELECT pamusika_order_id FROM pamusika_orders WHERE order_id IS NULL ORDER BY ordered_at',
    );
    const created: string[] = [];
    for (const { pamusika_order_id: id } of waiting) {
      try {
        const orderNumber = await withTransaction(pool, async (db) => {
          const { rows } = await db.query<StoredOrder>(
            `SELECT pamusika_order_id, business_id, business_name, items, note, ordered_at
             FROM pamusika_orders WHERE pamusika_order_id = $1 AND order_id IS NULL
             FOR UPDATE SKIP LOCKED`,
            [id],
          );
          const order = rows[0];
          if (!order) return null;
          const actor = await systemUser(db);
          const matches = await matchesFor(db, order.items);
          // Products Snackify does not know yet are added (once each, even if listed twice).
          for (const [index, item] of order.items.entries()) {
            if (matches[index]) continue;
            const earlier = order.items.findIndex(
              (other, i) =>
                i < index &&
                matches[i] &&
                matchKey(other.productName) === matchKey(item.productName) &&
                matchKey(other.unit) === matchKey(item.unit),
            );
            matches[index] =
              earlier >= 0 ? (matches[earlier] ?? null) : await addProduct(db, item, actor);
          }
          if (matches.some((match) => match === null)) return null;
          const matched = matches as { productId: string; unitId: string }[];
          const organisationId = await businessOrganisation(db, order, actor);
          const notes = [`From Pamusika: ${order.business_name}.`, order.note]
            .filter(Boolean)
            .join(' ')
            .slice(0, 1000);
          const made = await createSubmittedOrderIn(
            db,
            {
              organisationId,
              notes,
              lines: orderLines(order.items, matched),
              idempotencyKey: order.pamusika_order_id,
            },
            actor,
            { currency: config.baseCurrency, today: businessToday(config.businessTimezone) },
          );
          await db.query(
            `UPDATE pamusika_orders SET order_id = $2, matched_items = $3 WHERE pamusika_order_id = $1`,
            [id, made.id, JSON.stringify(matched)],
          );
          return made.orderNumber;
        });
        if (orderNumber) created.push(orderNumber);
      } catch (error) {
        // One bad order (e.g. a product made inactive) must not stop the others.
        logger.warn('Pamusika order not created', {
          pamusikaOrderId: id,
          reason: (error as Error).message,
        });
      }
    }
    return created;
  }

  /**
   * Sends one approved order's bill to Pamusika. Holds the row while sending, so the poller and
   * the approval never send the same bill twice. Returns true when Pamusika accepted it.
   */
  async function sendBill(
    orderId: string,
    { automatic }: { automatic: boolean },
  ): Promise<boolean> {
    if (!client) return false;
    return withTransaction(pool, async (db) => {
      const { rows } = await db.query<{
        pamusika_order_id: string;
        items: PamusikaItem[];
        matched_items: { productId: string; unitId: string }[];
        receipt_token: string;
        bill_attempts: number;
        status: string;
        order_number: string;
      }>(
        `SELECT po.pamusika_order_id, po.items, po.matched_items, po.receipt_token,
                po.bill_attempts, o.status, o.order_number
         FROM pamusika_orders po JOIN orders o ON o.id = po.order_id
         WHERE po.order_id = $1 AND po.bill_status IN ('PENDING', 'FAILED')
         FOR UPDATE OF po SKIP LOCKED`,
        [orderId],
      );
      const row = rows[0];
      if (!row || row.status !== 'APPROVED') return false;
      if (automatic && row.bill_attempts >= AUTO_RETRIES) return false;
      const { rows: prices } = await db.query<{
        product_id: string;
        unit_id: string;
        actual_unit_price: string;
      }>(
        `SELECT product_id, unit_id, actual_unit_price::text FROM order_items WHERE order_id = $1`,
        [orderId],
      );
      const items = row.items.map((item, index) => {
        const match = row.matched_items[index] as { productId: string; unitId: string };
        const price = prices.find(
          (line) => line.product_id === match.productId && line.unit_id === match.unitId,
        );
        return {
          productName: item.productName,
          qty: item.qty,
          unit: item.unit,
          actualPrice: Number(price?.actual_unit_price ?? 0),
        };
      });
      const cents = items.reduce(
        // The price in whole cents first, so 2.5 x 19.99 is exactly 4997.5 cents (rounds to 49.98).
        (sum, item) => sum + Math.round(item.qty * Math.round(item.actualPrice * 100)),
        0,
      );
      const total = cents / 100;
      const receiptUrl = config.pamusika?.publicUrl
        ? `${config.pamusika.publicUrl}/api/v1/pamusika/receipts/${row.receipt_token}`
        : null;
      try {
        await client.fulfilOrder({
          orderId: row.pamusika_order_id,
          items,
          totalAmount: total,
          receiptUrl,
        });
      } catch (error) {
        const message =
          error instanceof PamusikaError ? error.message : 'Sending to Pamusika failed.';
        await db.query(
          `UPDATE pamusika_orders SET bill_status = 'FAILED', bill_error = $2,
                  bill_attempts = bill_attempts + 1, bill_total = $3
           WHERE pamusika_order_id = $1`,
          [row.pamusika_order_id, message.slice(0, 500), total.toFixed(2)],
        );
        logger.warn('Pamusika bill not sent', { orderNumber: row.order_number, reason: message });
        return false;
      }
      await db.query(
        `UPDATE pamusika_orders SET bill_status = 'SENT', bill_error = NULL, bill_sent_at = now(),
                bill_attempts = bill_attempts + 1, bill_total = $2
         WHERE pamusika_order_id = $1`,
        [row.pamusika_order_id, total.toFixed(2)],
      );
      const actor = await systemUser(db);
      await recordAudit(db, {
        actorUserId: actor.id,
        action: 'pamusika.bill_sent',
        entityType: 'order',
        entityId: orderId,
        details: { orderNumber: row.order_number, total: total.toFixed(2) },
      });
      return true;
    });
  }

  async function sendDueBills(): Promise<number> {
    const { rows } = await pool.query<{ order_id: string }>(
      `SELECT order_id FROM pamusika_orders
       WHERE bill_status IN ('PENDING', 'FAILED') AND bill_attempts < $1
       ORDER BY order_id`,
      [AUTO_RETRIES],
    );
    let sent = 0;
    for (const { order_id: orderId } of rows) {
      try {
        if (await sendBill(orderId, { automatic: true })) sent += 1;
      } catch (error) {
        logger.warn('Pamusika bill not sent', { orderId, reason: (error as Error).message });
      }
    }
    return sent;
  }

  /** Fetches new orders, makes Snackify orders where it can, and sends bills that are due. */
  async function syncOnce(): Promise<SyncResult> {
    if (!client)
      throw new AppError(409, 'PAMUSIKA_NOT_SET_UP', 'Pamusika is not set up on this server.');
    try {
      const orders = await client.listOrders();
      let added = 0;
      for (const order of orders) {
        const { rowCount } = await pool.query(
          `INSERT INTO pamusika_orders (pamusika_order_id, business_id, business_name, items, note,
                                        ordered_at, receipt_token)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (pamusika_order_id) DO NOTHING`,
          [
            order.id,
            order.businessId,
            order.businessName,
            JSON.stringify(order.items),
            order.note,
            order.createdAt,
            randomBytes(24).toString('hex'),
          ],
        );
        added += rowCount ?? 0;
      }
      const ordersCreated = await createWaitingOrders();
      const billsSent = await sendDueBills();
      lastSyncAt = new Date();
      lastSyncError = null;
      if (added > 0 || ordersCreated.length > 0 || billsSent > 0) {
        logger.info('Pamusika synced', { added, ordersCreated, billsSent });
      }
      return { fetched: orders.length, added, ordersCreated, billsSent };
    } catch (error) {
      lastSyncAt = new Date();
      lastSyncError =
        error instanceof PamusikaError ? error.message : 'Fetching orders from Pamusika failed.';
      if (!(error instanceof PamusikaError)) {
        logger.error('Pamusika sync failed', { reason: (error as Error).message });
      }
      throw error instanceof PamusikaError
        ? new AppError(502, 'PAMUSIKA_UNAVAILABLE', error.message)
        : error;
    }
  }

  return {
    configured: client !== null,

    /** One sync at a time: a second caller waits for the one already running. */
    sync(): Promise<SyncResult> {
      running ??= syncOnce().finally(() => {
        running = null;
      });
      return running;
    },

    /** Fetches every few minutes; returns a function that stops it. */
    startPolling(minutes: number): () => void {
      const tick = () => {
        this.sync().catch(() => undefined);
      };
      const first = setTimeout(tick, 10_000);
      const timer = setInterval(tick, minutes * 60_000);
      first.unref();
      timer.unref();
      return () => {
        clearTimeout(first);
        clearInterval(timer);
      };
    },

    async status(user: PublicUser): Promise<PamusikaStatus> {
      if (user.organisation.type !== 'HQ') throw forbidden();
      const { rows } = await pool.query<StoredOrder>(
        `SELECT pamusika_order_id, business_id, business_name, items, note, ordered_at
         FROM pamusika_orders WHERE order_id IS NULL ORDER BY ordered_at`,
      );
      const waiting: WaitingOrder[] = [];
      const unmatched = new Map<string, { productName: string; unit: string; orders: number }>();
      for (const order of rows) {
        const matches = await matchesFor(pool, order.items);
        const seen = new Set<string>();
        order.items.forEach((item, index) => {
          if (matches[index]) return;
          const key = `${matchKey(item.productName)}|${matchKey(item.unit)}`;
          const entry = unmatched.get(key) ?? {
            productName: item.productName,
            unit: item.unit,
            orders: 0,
          };
          if (!seen.has(key)) entry.orders += 1;
          seen.add(key);
          unmatched.set(key, entry);
        });
        waiting.push({
          pamusikaOrderId: order.pamusika_order_id,
          businessName: order.business_name,
          orderedAt: order.ordered_at,
          note: order.note,
          items: order.items.map((item, index) => ({ ...item, matched: matches[index] !== null })),
        });
      }
      const { rows: bills } = await pool.query<{
        order_id: string;
        order_number: string;
        business_name: string;
        bill_status: 'PENDING' | 'FAILED';
        bill_error: string | null;
      }>(
        `SELECT po.order_id, o.order_number, po.business_name, po.bill_status, po.bill_error
         FROM pamusika_orders po JOIN orders o ON o.id = po.order_id
         WHERE po.bill_status IN ('PENDING', 'FAILED')
         ORDER BY o.order_number`,
      );
      return {
        configured: client !== null,
        lastSyncAt,
        lastSyncError,
        waiting,
        unmatched: [...unmatched.values()].sort((a, b) =>
          a.productName.localeCompare(b.productName),
        ),
        unsentBills: bills.map((bill) => ({
          orderId: bill.order_id,
          orderNumber: bill.order_number,
          businessName: bill.business_name,
          billStatus: bill.bill_status,
          billError: bill.bill_error,
        })),
      };
    },

    async listMatches(user: PublicUser): Promise<ProductMatch[]> {
      if (user.organisation.type !== 'HQ') throw forbidden();
      const { rows } = await pool.query<{
        product_name: string;
        unit_name: string;
        product: ProductMatch['product'];
        unit: ProductMatch['unitRef'];
        matched_by: ProductMatch['matchedBy'];
        matched_at: Date;
      }>(
        `SELECT m.product_name, m.unit_name, m.matched_at,
                json_build_object('id', p.id, 'sku', p.sku,
                                  'description', p.name || ' — ' || p.flavour || ' — ' || p.size)
                  AS product,
                json_build_object('id', u.id, 'code', u.code, 'name', u.name) AS unit,
                json_build_object('id', b.id, 'fullName', b.full_name) AS matched_by
         FROM pamusika_product_matches m
         JOIN products p ON p.id = m.product_id
         JOIN units u ON u.id = m.unit_id
         JOIN users b ON b.id = m.matched_by
         ORDER BY m.name_key, m.unit_key`,
      );
      return rows.map((row) => ({
        productName: row.product_name,
        unit: row.unit_name,
        product: row.product,
        unitRef: row.unit,
        matchedBy: row.matched_by,
        matchedAt: row.matched_at,
      }));
    },

    /**
     * Remembers which Snackify product and unit a Pamusika name and unit mean, then makes the
     * orders that were waiting only for it.
     */
    async saveMatch(
      user: PublicUser,
      input: { productName: string; unit: string; productId: string; unitId: string },
    ): Promise<{ ordersCreated: string[] }> {
      if (user.organisation.type !== 'HQ') throw forbidden();
      await withTransaction(pool, async (db) => {
        const { rows } = await db.query<{ is_active: boolean }>(
          'SELECT is_active FROM products WHERE id = $1',
          [input.productId],
        );
        const field = (name: string, message: string) =>
          new AppError(400, 'VALIDATION_ERROR', 'Some fields are missing or invalid.', [
            { field: name, message },
          ]);
        if (!rows[0]) throw field('productId', 'No product has that id');
        if (!rows[0].is_active) throw field('productId', 'This product is inactive');
        await toBaseQuantity(db, input.productId, input.unitId, 1, 'unitId');
        await db.query(
          `INSERT INTO pamusika_product_matches (name_key, unit_key, product_name, unit_name,
                                                 product_id, unit_id, matched_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (name_key, unit_key) DO UPDATE
             SET product_name = EXCLUDED.product_name, unit_name = EXCLUDED.unit_name,
                 product_id = EXCLUDED.product_id, unit_id = EXCLUDED.unit_id,
                 matched_by = EXCLUDED.matched_by, matched_at = now()`,
          [
            matchKey(input.productName),
            matchKey(input.unit),
            input.productName.trim(),
            input.unit.trim(),
            input.productId,
            input.unitId,
            user.id,
          ],
        );
        await recordAudit(db, {
          actorUserId: user.id,
          action: 'pamusika.product_matched',
          entityType: 'product',
          entityId: input.productId,
          details: { productName: input.productName, unit: input.unit, unitId: input.unitId },
        });
      });
      return { ordersCreated: await createWaitingOrders() };
    },

    /** Sends an approved order's bill now (after the approval, or again by hand). */
    async sendBillNow(orderId: string): Promise<boolean> {
      return sendBill(orderId, { automatic: false });
    },

    /** The order a receipt link stands for, or null. */
    async orderForReceipt(token: string): Promise<string | null> {
      if (!/^[0-9a-f]{48}$/.test(token)) return null;
      const { rows } = await pool.query<{ order_id: string | null }>(
        'SELECT order_id FROM pamusika_orders WHERE receipt_token = $1',
        [token],
      );
      return rows[0]?.order_id ?? null;
    },
  };
}

export type PamusikaService = ReturnType<typeof pamusikaService>;
