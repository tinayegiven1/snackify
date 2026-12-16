import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import {
  PamusikaError,
  parsePamusikaOrders,
  type PamusikaBill,
  type PamusikaClient,
  type PamusikaOrder,
} from '../../modules/pamusika/pamusika-client.js';
import { testConfig } from '../test-config.js';
import {
  auditEntries,
  createTestPools,
  createTestProduct,
  createTestUser,
  resetDatabase,
  signIn,
} from './db-test-helpers.js';

// Orders from Pamusika become submitted Snackify orders; approved costs go back as bills.
const pools = createTestPools();
const PASSWORD = '4826';
let app: Express;
const tokens: Record<string, string> = {};
let oil: string;
let rice: string;
const units: Record<string, string> = {};

/** A Pamusika that keeps its orders in memory and records the bills it is sent. */
class FakePamusika implements PamusikaClient {
  orders: PamusikaOrder[] = [];
  bills: PamusikaBill[] = [];
  down = false;
  async listOrders() {
    if (this.down)
      throw new PamusikaError('Pamusika could not be reached. Snackify will try again.');
    return this.orders;
  }
  async fulfilOrder(bill: PamusikaBill) {
    if (this.down)
      throw new PamusikaError('Pamusika could not be reached. Snackify will try again.');
    this.bills.push(bill);
    this.orders = this.orders.filter((order) => order.id !== bill.orderId);
  }
}
let pamusika: FakePamusika;

const config = {
  ...testConfig,
  pamusika: {
    url: 'https://pamusika.test',
    anonKey: 'anon-key-for-tests-0123456789',
    apiKey: 'secret-key-for-tests',
    businessId: 36,
    pollMinutes: 5,
    publicUrl: 'https://snackify.test',
  },
};

const as = (who: string) => {
  const auth = { Authorization: `Bearer ${tokens[who]}` };
  return {
    get: (path: string) => request(app).get(path).set(auth),
    post: (path: string, body: object = {}) => request(app).post(path).set(auth).send(body),
    put: (path: string, body: object) => request(app).put(path).set(auth).send(body),
  };
};

const samahOrder = (overrides: Partial<PamusikaOrder> = {}): PamusikaOrder => ({
  id: '11111111-1111-4111-8111-111111111111',
  businessId: 7,
  businessName: 'Samah Valley',
  items: [
    { productName: 'Cooking Oil 2L', qty: 3, unit: 'each', recommendedPrice: 4.5 },
    { productName: 'Rice 10kg', qty: 2, unit: 'bag', recommendedPrice: null },
  ],
  note: 'Deliver on Friday',
  createdAt: new Date('2026-11-27T08:00:00Z'),
  ...overrides,
});

const rawOrder = {
  id: '11111111-1111-4111-8111-111111111111',
  business_id: 7,
  business_name: 'Samah Valley',
  note: null,
  created_at: '2026-11-27T08:00:00Z',
};

async function sync() {
  const response = await as('finance').post('/api/v1/pamusika/sync');
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body;
}

async function match(productName: string, unit: string, productId: string) {
  const response = await as('finance').put('/api/v1/pamusika/matches', {
    productName,
    unit,
    productId,
    unitId: units.pack,
  });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body;
}

beforeEach(async () => {
  await resetDatabase(pools.owner);
  pamusika = new FakePamusika();
  app = createApp(config, { db: pools.app, checkDatabase: async () => true, pamusika });
  const users: [string, object][] = [
    ['finance', { role: 'accounts' }],
    ['store', { role: 'storekeeper' }],
  ];
  for (const [username, options] of users) {
    await createTestUser(pools.app, { username, password: PASSWORD, ...options });
    tokens[username] = await signIn(app, username, PASSWORD);
  }
  oil = await createTestProduct(pools.owner, {
    sku: 'OIL-2L',
    name: 'Cooking Oil',
    flavour: 'Plain',
    size: '2L',
  });
  rice = await createTestProduct(pools.owner, {
    sku: 'RICE-10',
    name: 'Rice',
    flavour: 'White',
    size: '10kg',
  });
  const { rows } = await pools.owner.query<{ id: string; code: string }>(
    'SELECT id, code FROM units',
  );
  for (const unit of rows) units[unit.code] = unit.id;
});
afterAll(() => pools.close());

describe('reading Pamusika orders', () => {
  it('accepts numbers sent as text and refuses an order it cannot read', () => {
    const [order] = parsePamusikaOrders([
      {
        id: '11111111-1111-4111-8111-111111111111',
        business_id: '7',
        business_name: 'Samah Valley',
        items: [{ product_name: ' Rice ', qty: '2', unit: null }],
        note: '',
        created_at: '2026-11-27T08:00:00Z',
      },
    ]);
    expect(order?.items).toEqual([
      { productName: 'Rice', qty: 2, unit: '', recommendedPrice: null },
    ]);
    expect(order?.note).toBeNull();
    expect(() => parsePamusikaOrders([{ id: 'x' }])).toThrow(/cannot read/);
    expect(() =>
      parsePamusikaOrders([{ ...rawOrder, items: [{ product_name: 'Rice', qty: 'lots' }] }]),
    ).toThrow(/cannot read/);
    expect(() => parsePamusikaOrders({})).toThrow(/list of orders/);
  });

  it('leaves out items with a quantity of zero or less, and orders with nothing left', () => {
    const orders = parsePamusikaOrders([
      {
        ...rawOrder,
        items: [
          { product_name: 'Rice', qty: 0, unit: 'bag' },
          { product_name: 'Salt', qty: '2', unit: 'each' },
          { product_name: 'Sugar', qty: -1, unit: 'each' },
          { product_name: 'Oil', qty: '0.00', unit: 'each' },
        ],
      },
      {
        ...rawOrder,
        id: '22222222-2222-4222-8222-222222222222',
        items: [{ product_name: 'Rice', qty: '0', unit: 'bag' }],
      },
    ]);
    expect(orders).toHaveLength(1);
    expect(orders[0]?.items).toEqual([
      { productName: 'Salt', qty: 2, unit: 'each', recommendedPrice: null },
    ]);
  });
});

describe('orders from Pamusika', () => {
  it('become a submitted order from the business, using the products matched by hand', async () => {
    // Matching is by name and unit, ignoring case and spacing.
    await match('cooking  oil 2l', 'EACH', oil);
    await match('Rice 10kg', 'bag', rice);
    pamusika.orders = [samahOrder()];
    const first = await sync();
    expect(first.result).toMatchObject({ fetched: 1, added: 1 });
    expect(first.result.ordersCreated).toHaveLength(1);
    expect(first.status.waiting).toEqual([]);

    // Fetching again adds nothing twice.
    expect((await sync()).result).toMatchObject({ fetched: 1, added: 0, ordersCreated: [] });

    const { body } = await as('finance').get('/api/v1/orders?status=SUBMITTED');
    expect(body.orders).toHaveLength(1);
    const order = (await as('finance').get(`/api/v1/orders/${body.orders[0].id}`)).body.order;
    expect(order.organisation.name).toBe('Samah Valley');
    expect(order.organisation.code).toBe('PAMUSIKA-7');
    expect(order.requestedBy.fullName).toBe('Pamusika (automatic)');
    expect(order.notes).toBe('From Pamusika: Samah Valley. Deliver on Friday');
    expect(order.pamusika).toMatchObject({ businessName: 'Samah Valley', billStatus: 'NOT_DUE' });
    expect(
      order.lines.map((l: Record<string, unknown>) => [
        (l.product as { id: string }).id,
        l.requestedQuantity,
        l.expectedUnitPrice,
        l.maximumUnitPrice,
        l.notes,
      ]),
    ).toEqual([
      [oil, 3, '4.50', '4.50', 'Pamusika: 3 each Cooking Oil 2L'],
      [rice, 2, '0.00', '999999.99', 'Pamusika: 2 bag Rice 10kg'],
    ]);

    // A second order from the same business uses the remembered matches and the same subsidiary.
    pamusika.orders.push(samahOrder({ id: '22222222-2222-4222-8222-222222222222', note: null }));
    expect((await sync()).result.ordersCreated).toHaveLength(1);
    const { rows } = await pools.owner.query('SELECT count(*)::int AS n FROM pamusika_businesses');
    expect(rows[0].n).toBe(1);
  });

  it('add the products Snackify does not have yet and order them straight away', async () => {
    pamusika.orders = [
      samahOrder({
        items: [
          { productName: 'Cooking Oil 2L', qty: 3, unit: 'each', recommendedPrice: 4.5 },
          { productName: 'Sugar 2kg', qty: 1, unit: 'box of 12', recommendedPrice: null },
          { productName: 'sugar  2KG', qty: 2, unit: 'Box of 12', recommendedPrice: 30 },
        ],
      }),
    ];
    await match('Cooking Oil 2L', 'each', oil);
    const first = await sync();
    expect(first.result.ordersCreated).toHaveLength(1);
    expect(first.status.unmatched).toEqual([]);

    const { rows: added } = await pools.owner.query(
      `SELECT p.sku, p.name, p.flavour, p.size, p.default_price::text AS price, u.code AS unit
       FROM products p JOIN units u ON u.id = p.base_unit_id
       WHERE p.sku LIKE 'PAM-%'`,
    );
    // Sugar is added once, although Pamusika listed it twice; the oil was already matched.
    expect(added).toEqual([
      {
        sku: 'PAM-SUGAR-2KG',
        name: 'Sugar 2kg',
        flavour: 'Standard',
        size: 'box of 12',
        price: '0.00',
        unit: 'box_of_12',
      },
    ]);
    const { body } = await as('finance').get('/api/v1/orders');
    const order = (await as('finance').get(`/api/v1/orders/${body.orders[0].id}`)).body.order;
    expect(order.lines.map((l: Record<string, unknown>) => l.requestedQuantity)).toEqual([3, 3]);
    const matches = (await as('finance').get('/api/v1/pamusika/matches')).body.matches;
    expect(matches).toContainEqual(
      expect.objectContaining({
        productName: 'Sugar 2kg',
        unit: 'box of 12',
        product: expect.objectContaining({ sku: 'PAM-SUGAR-2KG' }),
        matchedBy: expect.objectContaining({ fullName: 'Pamusika (automatic)' }),
      }),
    );
    expect(
      (await auditEntries(pools.owner, 'product.created')).map(
        (entry) => (entry.details as { source?: string }).source,
      ),
    ).toEqual(['pamusika']);

    // A product the Head Office switches off is not added again: its items wait for a match.
    await pools.owner.query(`UPDATE products SET is_active = false WHERE sku = 'PAM-SUGAR-2KG'`);
    pamusika.orders = [
      samahOrder({
        id: '33333333-3333-4333-8333-333333333333',
        items: [{ productName: 'Sugar 2kg', qty: 1, unit: 'box of 12', recommendedPrice: null }],
      }),
    ];
    const waiting = await sync();
    expect(waiting.result.ordersCreated).toEqual([]);
    expect(waiting.status.unmatched).toEqual([
      { productName: 'Sugar 2kg', unit: 'box of 12', orders: 1 },
    ]);
    const done = await match('Sugar 2kg', 'box of 12', rice);
    expect(done.ordersCreated).toHaveLength(1);
  });

  it('send the cost back once approved, with a receipt link that opens without signing in', async () => {
    pamusika.orders = [
      samahOrder({
        items: [
          { productName: 'Cooking Oil 2L', qty: 3, unit: 'each', recommendedPrice: 4.5 },
          { productName: 'Rice 10kg', qty: 2.5, unit: 'bag', recommendedPrice: 20 },
        ],
      }),
    ];
    await match('Cooking Oil 2L', 'each', oil);
    await match('Rice 10kg', 'bag', rice);
    await sync();
    const { body } = await as('finance').get('/api/v1/orders');
    const order = (await as('finance').get(`/api/v1/orders/${body.orders[0].id}`)).body.order;
    // Part of a unit is ordered as a whole one; the bill uses Pamusika's quantity.
    expect(order.lines[1].requestedQuantity).toBe(3);

    await as('finance').put(`/api/v1/orders/${order.id}/prices`, {
      prices: [
        { itemId: order.lines[0].id, actualUnitPrice: '4.40' },
        { itemId: order.lines[1].id, actualUnitPrice: '19.99' },
      ],
    });
    pamusika.down = true;
    const approved = await as('finance').post(`/api/v1/orders/${order.id}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.order.pamusika).toMatchObject({
      billStatus: 'FAILED',
      billError: 'Pamusika could not be reached. Snackify will try again.',
    });
    const status = (await as('finance').get('/api/v1/pamusika')).body;
    expect(status.unsentBills).toEqual([
      expect.objectContaining({ orderNumber: order.orderNumber, billStatus: 'FAILED' }),
    ]);

    // The next fetch retries it.
    pamusika.down = false;
    expect((await sync()).result.billsSent).toBe(1);
    expect(pamusika.bills).toHaveLength(1);
    const bill = pamusika.bills[0] as PamusikaBill;
    expect(bill).toMatchObject({
      orderId: '11111111-1111-4111-8111-111111111111',
      items: [
        { productName: 'Cooking Oil 2L', qty: 3, unit: 'each', actualPrice: 4.4 },
        { productName: 'Rice 10kg', qty: 2.5, unit: 'bag', actualPrice: 19.99 },
      ],
      totalAmount: 63.18, // 3 x 4.40 + 2.5 x 19.99 = 13.20 + 49.98 (49.975 rounded)
    });
    expect(bill.receiptUrl).toMatch(
      /^https:\/\/snackify\.test\/api\/v1\/pamusika\/receipts\/[0-9a-f]{48}$/,
    );
    const after = (await as('finance').get(`/api/v1/orders/${order.id}`)).body.order;
    expect(after.pamusika).toMatchObject({
      billStatus: 'SENT',
      billTotal: '63.18',
      billError: null,
    });

    // Sending again does nothing: the bill went once.
    const again = await as('finance').post(`/api/v1/pamusika/orders/${order.id}/send-bill`);
    expect(again.body.sent).toBe(false);
    expect(pamusika.bills).toHaveLength(1);

    const receipt = await request(app).get(new URL(bill.receiptUrl as string).pathname);
    expect(receipt.status).toBe(200);
    expect(receipt.type).toBe('application/pdf');
    expect((await request(app).get('/api/v1/pamusika/receipts/' + '0'.repeat(48))).status).toBe(
      404,
    );

    for (const action of [
      'pamusika.business_added',
      'pamusika.product_matched',
      'pamusika.bill_sent',
    ]) {
      expect(await auditEntries(pools.owner, action), action).not.toHaveLength(0);
    }
  });

  it('list orders with large unpriced lines without overflowing their totals', async () => {
    await match('Rice 10kg', 'bag', rice);
    pamusika.orders = [
      samahOrder({
        items: [
          { productName: 'Rice 10kg', qty: 5000, unit: 'bag', recommendedPrice: null },
          { productName: 'Salt 1kg', qty: 900, unit: 'each', recommendedPrice: null },
        ],
      }),
    ];
    expect((await sync()).result.ordersCreated).toHaveLength(1);
    const list = await as('finance').get('/api/v1/orders');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.orders[0].maximumTotal).toBe('5899999941.00'); // 5900 x 999999.99
  });

  it('are only for the Head Office staff who price orders; unreachable Pamusika is a 502', async () => {
    expect((await as('store').get('/api/v1/pamusika')).status).toBe(403);
    pamusika.down = true;
    const response = await as('finance').post('/api/v1/pamusika/sync');
    expect(response.status).toBe(502);
    expect(response.body.error.code).toBe('PAMUSIKA_UNAVAILABLE');
    expect((await as('finance').get('/api/v1/pamusika')).body.lastSyncError).toMatch(
      /could not be reached/,
    );
  });

  it('refuse a match to a unit the product does not have', async () => {
    const response = await as('finance').put('/api/v1/pamusika/matches', {
      productName: 'Rice',
      unit: 'bag',
      productId: rice,
      unitId: units.case,
    });
    expect(response.status).toBe(400);
  });
});
