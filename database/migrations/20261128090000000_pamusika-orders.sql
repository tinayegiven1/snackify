-- Up Migration

-- Orders from Pamusika (the groceries app). Snackify fetches the orders Pamusika's businesses
-- (Samah Valley, Chiwitsi, ...) place with it, turns each into a submitted Snackify order from
-- a subsidiary that stands for that business, and once the Head Office approves the order at
-- actual prices, sends the cost back to Pamusika, which bills the business.

-- The Snackify subsidiary that stands for each Pamusika business.
CREATE TABLE pamusika_businesses (
  business_id     integer PRIMARY KEY,
  name            text NOT NULL,
  organisation_id uuid NOT NULL REFERENCES organisations (id),
  created_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT pamusika_businesses_organisation_key UNIQUE (organisation_id)
);

REVOKE DELETE ON pamusika_businesses FROM snackify_app;

-- Pamusika names products in words ("Cooking oil 2L", unit "each"). The Head Office matches each
-- name and unit once to a Snackify product and unit; later orders use the match.
CREATE TABLE pamusika_product_matches (
  -- Lower case with single spaces, so "Cooking  Oil" and "cooking oil" are the same.
  name_key     text NOT NULL,
  unit_key     text NOT NULL,
  product_name text NOT NULL,
  unit_name    text NOT NULL,
  product_id   uuid NOT NULL REFERENCES products (id),
  unit_id      uuid NOT NULL REFERENCES units (id),
  matched_by   uuid NOT NULL REFERENCES users (id),
  matched_at   timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (name_key, unit_key)
);

-- Every Pamusika order Snackify has fetched, as Pamusika sent it.
CREATE TABLE pamusika_orders (
  pamusika_order_id uuid PRIMARY KEY,
  business_id       integer NOT NULL,
  business_name     text NOT NULL,
  -- [{ product_name, qty, unit, recommended_price? }]
  items             jsonb NOT NULL,
  note              text,
  ordered_at        timestamptz NOT NULL,
  fetched_at        timestamptz NOT NULL DEFAULT now(),
  -- The Snackify order, once every product is matched.
  order_id          uuid REFERENCES orders (id),
  -- The Snackify product and unit each item became (same order as items), kept from the
  -- moment the order was made, so a later change of a match never changes this bill.
  matched_items     jsonb,
  -- Lets Pamusika's users open the order sheet from their bill without signing in to Snackify.
  receipt_token     text NOT NULL,
  -- NOT_DUE until approved; then PENDING, SENT, or FAILED (retried automatically).
  bill_status       text NOT NULL DEFAULT 'NOT_DUE',
  bill_total        numeric(14, 2),
  bill_attempts     integer NOT NULL DEFAULT 0,
  bill_error        text,
  bill_sent_at      timestamptz,

  CONSTRAINT pamusika_orders_order_key UNIQUE (order_id),
  CONSTRAINT pamusika_orders_receipt_token_key UNIQUE (receipt_token),
  CONSTRAINT pamusika_orders_bill_status_valid
    CHECK (bill_status IN ('NOT_DUE', 'PENDING', 'SENT', 'FAILED')),
  CONSTRAINT pamusika_orders_bill_sent CHECK ((bill_status = 'SENT') = (bill_sent_at IS NOT NULL)),
  CONSTRAINT pamusika_orders_bill_due CHECK (bill_status = 'NOT_DUE' OR order_id IS NOT NULL),
  CONSTRAINT pamusika_orders_matched CHECK ((order_id IS NULL) = (matched_items IS NULL))
);

CREATE INDEX pamusika_orders_waiting_idx ON pamusika_orders (fetched_at) WHERE order_id IS NULL;
CREATE INDEX pamusika_orders_bill_idx ON pamusika_orders (bill_status)
  WHERE bill_status IN ('PENDING', 'FAILED');

REVOKE DELETE ON pamusika_orders FROM snackify_app;

-- Down Migration

DROP TABLE pamusika_orders;
DROP TABLE pamusika_product_matches;
DROP TABLE pamusika_businesses;
