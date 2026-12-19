import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  auditEntries,
  createDbTestApp,
  createTestPools,
  createTestProduct,
  createTestUser,
  receiveTestStock,
  resetDatabase,
  signIn,
} from './db-test-helpers.js';

// Finding products that look alike and removing the unwanted ones in favour of kept ones.
const pools = createTestPools();
const PASSWORD = '4826';
let app: Express;
let adminToken: string;
let storeToken: string;
let handy: string;
let handyPam: string;
let handySingle: string;
let cascade: string;

const as = (token: string) => ({
  get: (path: string) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path: string, body: object) =>
    request(app).post(path).set('Authorization', `Bearer ${token}`).send(body),
});

beforeEach(async () => {
  await resetDatabase(pools.owner);
  app = createDbTestApp(pools.app);
  await createTestUser(pools.app, { username: 'admin', role: 'admin', password: PASSWORD });
  await createTestUser(pools.app, { username: 'store', role: 'storekeeper', password: PASSWORD });
  adminToken = await signIn(app, 'admin', PASSWORD);
  storeToken = await signIn(app, 'store', PASSWORD);
  handy = await createTestProduct(pools.owner, {
    sku: 'HANDY_THICK',
    name: 'Handy Andy',
    flavour: 'Lavender',
    size: '750',
  });
  handyPam = await createTestProduct(pools.owner, {
    sku: 'PAM-HANDY-ANDY',
    name: 'Handy Andy',
    flavour: 'Standard',
    size: 'unit',
  });
  handySingle = await createTestProduct(pools.owner, {
    sku: 'PAM-HANDY-ANDY-SINGLE',
    name: 'Handy Andy (single)',
    flavour: 'Standard',
    size: 'unit',
  });
  cascade = await createTestProduct(pools.owner, {
    sku: 'CAS_ORANGE',
    name: 'Cascade',
    flavour: 'Orange',
    size: '400ml',
  });
  await createTestProduct(pools.owner, { sku: 'ZIMNAX', name: 'Zimnax', size: 'unit' });
  await createTestProduct(pools.owner, {
    sku: 'PAM-CASCADE',
    name: 'Cascade',
    flavour: 'Standard',
    size: 'unit',
    isActive: false,
  });
  const { rows } = await pools.owner.query<{ id: string }>(
    `SELECT id FROM users WHERE username = 'admin'`,
  );
  await pools.owner.query(
    `INSERT INTO pamusika_product_matches (name_key, unit_key, product_name, unit_name,
                                           product_id, unit_id, matched_by)
     VALUES ('handy andy', 'unit', 'Handy Andy', 'unit', $1, pack_unit_id(), $2)`,
    [handyPam, (rows[0] as { id: string }).id],
  );
});
afterAll(() => pools.close());

describe('duplicate products', () => {
  it('are listed in groups of active products with names alike', async () => {
    const response = await as(adminToken).get('/api/v1/products/duplicates');
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    // Zimnax has no look-alike; the switched-off Pamusika Cascade is not offered.
    expect(response.body.groups.map((group: { sku: string }[]) => group.map((p) => p.sku))).toEqual(
      [['HANDY_THICK', 'PAM-HANDY-ANDY', 'PAM-HANDY-ANDY-SINGLE']],
    );
    expect(response.body.groups[0][1]).toMatchObject({
      name: 'Handy Andy',
      fromPamusika: true,
      stockOnHand: 0,
      orderLines: 0,
      pamusikaNames: ['Handy Andy (unit)'],
    });
    expect(cascade).toBeDefined();
  });

  it('are removed in favour of a kept product, which takes over their Pamusika names', async () => {
    const response = await as(adminToken).post('/api/v1/products/duplicates/remove', {
      remove: [
        { productId: handyPam, replacementId: handy },
        { productId: handySingle, replacementId: handy },
      ],
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.removed).toBe(2);

    const { rows } = await pools.owner.query(
      'SELECT sku, is_active FROM products WHERE id = ANY($1) ORDER BY sku',
      [[handy, handyPam, handySingle]],
    );
    expect(rows).toEqual([
      { sku: 'HANDY_THICK', is_active: true },
      { sku: 'PAM-HANDY-ANDY', is_active: false },
      { sku: 'PAM-HANDY-ANDY-SINGLE', is_active: false },
    ]);
    const { rows: matches } = await pools.owner.query(
      'SELECT product_id FROM pamusika_product_matches',
    );
    expect(matches).toEqual([{ product_id: handy }]);
    expect(await auditEntries(pools.owner, 'product.merged')).toHaveLength(2);
    expect((await as(adminToken).get('/api/v1/products/duplicates')).body.groups).toEqual([]);
  });

  it('refuse a product with stock, a kept product being removed, and staff without the right', async () => {
    await receiveTestStock(pools.app, { productId: handyPam, quantity: 4 });
    const stocked = await as(adminToken).post('/api/v1/products/duplicates/remove', {
      remove: [{ productId: handyPam, replacementId: handy }],
    });
    expect(stocked.status).toBe(409);
    expect(stocked.body.error.code).toBe('PRODUCT_HAS_STOCK');

    const circular = await as(adminToken).post('/api/v1/products/duplicates/remove', {
      remove: [
        { productId: handySingle, replacementId: handy },
        { productId: handy, replacementId: handySingle },
      ],
    });
    expect(circular.status).toBe(400);
    // All or nothing: nothing was switched off.
    const { rows } = await pools.owner.query(
      'SELECT count(*)::int AS n FROM products WHERE NOT is_active',
    );
    expect(rows[0].n).toBe(1);

    expect((await as(storeToken).get('/api/v1/products/duplicates')).status).toBe(403);
  });
});
