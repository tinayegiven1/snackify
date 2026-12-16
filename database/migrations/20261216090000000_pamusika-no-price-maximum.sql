-- Up Migration

-- Pamusika lines without a price had a maximum of 9999999999.99, which overflowed the order totals
-- (and would not fit a line of 100 units or more). Such lines now have 999999.99; this brings the
-- orders already made into line. The lines of submitted orders are otherwise locked, so the guard
-- is lifted for this one change only.
ALTER TABLE order_items DISABLE TRIGGER order_items_protect;

UPDATE order_items i SET maximum_unit_price = 999999.99
FROM pamusika_orders po
WHERE po.order_id = i.order_id AND i.maximum_unit_price = 9999999999.99;

ALTER TABLE order_items ENABLE TRIGGER order_items_protect;

-- Down Migration

-- Nothing to undo: the old maximum only caused errors.
SELECT 1;
