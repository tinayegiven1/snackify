import { z } from 'zod';
import type { PamusikaConfig } from '../../config/env.js';

// Pamusika's procurement API for Snackify: two Supabase functions (RPCs). The secret key goes in
// each call's body; the public (anon) key goes in the headers, as Supabase requires.

/** One product line of a Pamusika order, as Pamusika words it. */
export interface PamusikaItem {
  productName: string;
  qty: number;
  unit: string;
  /** What the business wants to pay per unit, when it said. */
  recommendedPrice: number | null;
}

/** An order a Pamusika business placed with Snackify, not yet fulfilled. */
export interface PamusikaOrder {
  id: string;
  businessId: number;
  businessName: string;
  items: PamusikaItem[];
  note: string | null;
  createdAt: Date;
}

/** The cost Snackify reports back; Pamusika bills the business that amount. */
export interface PamusikaBill {
  orderId: string;
  items: { productName: string; qty: number; unit: string; actualPrice: number }[];
  totalAmount: number;
  receiptUrl: string | null;
}

/** Talks to Pamusika; tests pass a fake. */
export interface PamusikaClient {
  listOrders(): Promise<PamusikaOrder[]>;
  fulfilOrder(bill: PamusikaBill): Promise<void>;
}

/** A problem worth showing to staff as it is (never contains a key). */
export class PamusikaError extends Error {}

const TIMEOUT_MS = 20_000;

const numberLike = z
  .union([z.number(), z.string().trim().min(1)])
  .transform(Number)
  .pipe(z.number());

const itemSchema = z.object({
  product_name: z.string().trim().min(1),
  // Zero or less is read, then left out: only items with something to order are received.
  qty: numberLike,
  unit: z
    .string()
    .nullish()
    .transform((unit) => unit?.trim() ?? ''),
  recommended_price: numberLike.pipe(z.number().min(0)).nullish(),
});

const orderSchema = z.object({
  id: z.uuid(),
  business_id: z.coerce.number().int(),
  business_name: z.string().trim().min(1),
  items: z.array(itemSchema).min(1),
  note: z.string().nullish(),
  created_at: z.coerce.date(),
});

/**
 * Turns Pamusika's answer into orders; an order it cannot read is reported, not skipped. Items
 * with a quantity of zero or less are left out, and an order with nothing left is not received.
 */
export function parsePamusikaOrders(body: unknown): PamusikaOrder[] {
  if (!Array.isArray(body)) throw new PamusikaError('Pamusika did not send a list of orders.');
  const orders = body.map((raw, index) => {
    const parsed = orderSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new PamusikaError(
        `Pamusika sent an order Snackify cannot read (order ${index + 1}, ` +
          `${issue?.path.join('.') || 'order'}: ${issue?.message ?? 'invalid'}).`,
      );
    }
    const order = parsed.data;
    return {
      id: order.id,
      businessId: order.business_id,
      businessName: order.business_name,
      items: order.items
        .filter((item) => item.qty > 0)
        .map((item) => ({
          productName: item.product_name,
          qty: item.qty,
          unit: item.unit,
          recommendedPrice: item.recommended_price ?? null,
        })),
      note: order.note?.trim() || null,
      createdAt: order.created_at,
    };
  });
  return orders.filter((order) => order.items.length > 0);
}

export function supabasePamusikaClient(
  config: PamusikaConfig,
  fetchImpl: typeof fetch = fetch,
): PamusikaClient {
  async function rpc(name: string, body: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(`${config.url}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          apikey: config.anonKey,
          Authorization: `Bearer ${config.anonKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ p_api_key: config.apiKey, ...body }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new PamusikaError('Pamusika could not be reached. Snackify will try again.');
    }
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const message =
        parsed && typeof parsed === 'object' && 'message' in parsed
          ? String((parsed as { message: unknown }).message)
          : `HTTP ${response.status}`;
      // Never echo anything that could hold the key back: only Pamusika's message.
      throw new PamusikaError(`Pamusika refused: ${message.replaceAll(config.apiKey, '…')}`);
    }
    return parsed;
  }

  return {
    async listOrders() {
      return parsePamusikaOrders(
        await rpc('snackify_list_orders', { p_snackify_business_id: config.businessId }),
      );
    },
    async fulfilOrder(bill) {
      await rpc('snackify_fulfill_order', {
        p_order_id: bill.orderId,
        p_items: bill.items.map((item) => ({
          product_name: item.productName,
          qty: item.qty,
          unit: item.unit,
          actual_price: item.actualPrice,
        })),
        p_total_amount: bill.totalAmount,
        p_receipt_url: bill.receiptUrl,
      });
    },
  };
}
