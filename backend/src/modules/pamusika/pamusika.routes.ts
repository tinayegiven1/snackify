import { Router } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import type { AppConfig } from '../../config/env.js';
import { getAuth, requireAuth, requirePermission } from '../../middleware/authenticate.js';
import { AppError } from '../../utils/app-error.js';
import { parseIdParam } from '../../utils/schemas.js';
import { parseBody } from '../../utils/validation.js';
import { orderSheetPdf, sendOrderSheet } from '../orders/orders.routes.js';
import { getOrder, orderNotFound } from '../orders/orders.service.js';
import type { PamusikaService } from './pamusika.service.js';

const matchSchema = z.object({
  productName: z.string({ error: 'Required' }).trim().min(1, 'Required').max(200),
  unit: z.string({ error: 'Required' }).trim().max(60),
  productId: z.uuid({ error: 'Must be a product id' }),
  unitId: z.uuid({ error: 'Must be a unit id' }),
});

const HQ_SCOPE = { allOrganisations: true, organisationId: '' };

/**
 * Orders from Pamusika (Head Office only): what is waiting, matching Pamusika's product names to
 * Snackify products, fetching now, and sending a bill again. The receipt link Pamusika's users
 * open needs no sign-in; its long random token is the permission.
 */
export function pamusikaRouter(db: pg.Pool, config: AppConfig, service: PamusikaService): Router {
  const router = Router();

  router.get('/receipts/:token', async (req, res) => {
    const orderId = await service.orderForReceipt(String(req.params.token));
    if (!orderId) throw new AppError(404, 'RECEIPT_NOT_FOUND', 'No receipt has that link.');
    const order = await getOrder(db, HQ_SCOPE, orderId);
    sendOrderSheet(res, order.orderNumber, await orderSheetPdf(db, config, order));
  });

  router.use(requireAuth(db), requirePermission('order.price'));

  router.get('/', async (_req, res) => {
    res.json(await service.status(getAuth(res).user));
  });

  router.post('/sync', async (_req, res) => {
    const user = getAuth(res).user;
    await service.status(user); // Head Office only
    const result = await service.sync();
    res.json({ result, status: await service.status(user) });
  });

  router.get('/matches', async (_req, res) => {
    res.json({ matches: await service.listMatches(getAuth(res).user) });
  });

  router.put('/matches', async (req, res) => {
    const user = getAuth(res).user;
    const result = await service.saveMatch(user, parseBody(matchSchema, req.body));
    res.json({ ...result, status: await service.status(user) });
  });

  router.post('/orders/:id/send-bill', requirePermission('order.approve'), async (req, res) => {
    const user = getAuth(res).user;
    await service.status(user); // Head Office only
    if (!service.configured) {
      throw new AppError(409, 'PAMUSIKA_NOT_SET_UP', 'Pamusika is not set up on this server.');
    }
    const id = parseIdParam(req.params.id, orderNotFound);
    const sent = await service.sendBillNow(id);
    const order = await getOrder(db, HQ_SCOPE, id);
    if (!order.pamusika) throw orderNotFound();
    res.json({ sent, order });
  });

  return router;
}
