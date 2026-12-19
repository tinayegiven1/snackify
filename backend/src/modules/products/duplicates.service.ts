import type pg from 'pg';
import { withTransaction } from '../../database/transaction.js';
import { AppError } from '../../utils/app-error.js';
import { recordAudit } from '../audit/audit.js';

// Finds active products that look like the same thing (often one typed in by hand and one added
// from a Pamusika order) and removes the ones the Head Office does not want. Products are never
// deleted, because orders, stock and invoices refer to them: a removed product is switched off,
// and the Pamusika names it stood for move to the product kept in its place.

export interface DuplicateProduct {
  id: string;
  sku: string;
  name: string;
  flavour: string;
  size: string;
  defaultPrice: string;
  baseUnit: { code: string; name: string };
  /** Base units on hand, all owners: a product with stock cannot be removed. */
  stockOnHand: number;
  /** How many order lines use it (history that stays with it). */
  orderLines: number;
  /** Pamusika names ("Cooking Oil 2L (each)") that order this product. */
  pamusikaNames: string[];
  /** Added automatically from a Pamusika order. */
  fromPamusika: boolean;
}

/** Letters and digits only, lower case: "U-Fresh Maheu" and "U Fresh Maheu" are the same. */
export const compactName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Edit distance, stopping early once it is over `limit`. */
function distance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const value = Math.min(
        (previous[j] as number) + 1,
        (current[j - 1] as number) + 1,
        (previous[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      current.push(value);
      best = Math.min(best, value);
    }
    if (best > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length] as number;
}

/**
 * Whether two names look like the same product: the same letters and digits, one starting with
 * the other ("Handy Andy" / "Handy Andy (single)"), or a typo apart ("Groria" / "Gloria").
 */
export function similarNames(a: string, b: string): boolean {
  const x = compactName(a);
  const y = compactName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 4 && long.startsWith(short)) return true;
  return short.length >= 6 && distance(x, y, 2) <= 2;
}

/** Groups of two or more items whose names are similar (directly or through each other). */
export function groupSimilar<T extends { name: string }>(items: T[]): T[][] {
  const parent = items.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i] as number] as number;
      i = parent[i] as number;
    }
    return i;
  };
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      if (similarNames((items[i] as T).name, (items[j] as T).name)) parent[root(i)] = root(j);
    }
  }
  const groups = new Map<number, T[]>();
  items.forEach((item, i) => {
    const key = root(i);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  });
  return [...groups.values()]
    .filter((group) => group.length > 1)
    .sort((a, b) => (a[0] as T).name.localeCompare((b[0] as T).name));
}

export async function listDuplicateProducts(db: pg.Pool): Promise<DuplicateProduct[][]> {
  const { rows } = await db.query<{
    id: string;
    sku: string;
    name: string;
    flavour: string;
    size: string;
    default_price: string;
    base_unit: { code: string; name: string };
    stock_on_hand: number;
    order_lines: number;
    pamusika_names: string[];
  }>(
    `SELECT p.id, p.sku, p.name, p.flavour, p.size, p.default_price::text,
            json_build_object('code', u.code, 'name', u.name) AS base_unit,
            COALESCE((SELECT sum(quantity_on_hand) FROM stock_balances b
                      WHERE b.product_id = p.id), 0)::int AS stock_on_hand,
            (SELECT count(*) FROM order_items i WHERE i.product_id = p.id)::int AS order_lines,
            COALESCE((SELECT array_agg(m.product_name ||
                                       CASE WHEN m.unit_name = '' THEN ''
                                            ELSE ' (' || m.unit_name || ')' END
                                       ORDER BY m.name_key, m.unit_key)
                      FROM pamusika_product_matches m WHERE m.product_id = p.id),
                     '{}') AS pamusika_names
     FROM products p JOIN units u ON u.id = p.base_unit_id
     WHERE p.is_active
     ORDER BY lower(p.name), lower(p.flavour), lower(p.size), p.sku`,
  );
  return groupSimilar(
    rows.map((row) => ({
      id: row.id,
      sku: row.sku,
      name: row.name,
      flavour: row.flavour,
      size: row.size,
      defaultPrice: row.default_price,
      baseUnit: row.base_unit,
      stockOnHand: row.stock_on_hand,
      orderLines: row.order_lines,
      pamusikaNames: row.pamusika_names,
      fromPamusika: row.sku.startsWith('PAM-'),
    })),
  );
}

/**
 * Removes products, each in favour of one that is kept: switches it off and moves the Pamusika
 * names it stood for to the kept product (in that product's base unit). All or nothing.
 */
export async function removeDuplicateProducts(
  pool: pg.Pool,
  removals: { productId: string; replacementId: string }[],
  actorUserId: string,
): Promise<{ removed: number }> {
  const removing = new Set(removals.map((removal) => removal.productId));
  const invalid = (index: number, field: string, message: string) =>
    new AppError(400, 'VALIDATION_ERROR', 'Some fields are missing or invalid.', [
      { field: `remove.${index}.${field}`, message },
    ]);
  return withTransaction(pool, async (db) => {
    for (const [index, removal] of removals.entries()) {
      if (removal.productId === removal.replacementId) {
        throw invalid(index, 'replacementId', 'Choose a different product to keep');
      }
      if (removing.has(removal.replacementId)) {
        throw invalid(index, 'replacementId', 'The product kept in its place is being removed too');
      }
      const { rows } = await db.query<{
        id: string;
        sku: string;
        name: string;
        is_active: boolean;
        base_unit_id: string;
        stock: number;
      }>(
        `SELECT p.id, p.sku, p.name, p.is_active, p.base_unit_id,
                COALESCE((SELECT sum(quantity_on_hand) FROM stock_balances b
                          WHERE b.product_id = p.id), 0)::int AS stock
         FROM products p WHERE p.id = ANY($1::uuid[])
         FOR UPDATE OF p`,
        [[removal.productId, removal.replacementId]],
      );
      const product = rows.find((row) => row.id === removal.productId);
      const replacement = rows.find((row) => row.id === removal.replacementId);
      if (!product) throw invalid(index, 'productId', 'No product has that id');
      if (!replacement) throw invalid(index, 'replacementId', 'No product has that id');
      if (!product.is_active) throw invalid(index, 'productId', 'This product is already removed');
      if (!replacement.is_active) {
        throw invalid(index, 'replacementId', 'The product kept in its place is switched off');
      }
      if (product.stock > 0) {
        throw new AppError(
          409,
          'PRODUCT_HAS_STOCK',
          `${product.name} (${product.sku}) still has ${product.stock} in stock. Move or write ` +
            'off its stock before removing it.',
          [{ field: `remove.${index}.productId`, message: 'Has stock on hand' }],
        );
      }
      await db.query('UPDATE products SET is_active = false WHERE id = $1', [product.id]);
      const moved = await db.query(
        `UPDATE pamusika_product_matches SET product_id = $2, unit_id = $3, matched_by = $4,
                matched_at = now()
         WHERE product_id = $1`,
        [product.id, replacement.id, replacement.base_unit_id, actorUserId],
      );
      await recordAudit(db, {
        actorUserId,
        action: 'product.merged',
        entityType: 'product',
        entityId: product.id,
        details: {
          sku: product.sku,
          name: product.name,
          keptId: replacement.id,
          keptSku: replacement.sku,
          pamusikaNamesMoved: moved.rowCount ?? 0,
        },
      });
    }
    return { removed: removals.length };
  });
}
