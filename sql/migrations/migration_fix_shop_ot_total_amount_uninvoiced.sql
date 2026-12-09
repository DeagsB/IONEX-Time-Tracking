-- Follow-up to migration_fix_shop_ot_rate_from_shop_rate.sql.
-- service_tickets.total_amount is persisted at approval/save time, so the 10 non-invoiced tickets
-- that billed Shop OT at the field OT rate still stored the inflated labour total (used by
-- Profitability and Employee Reports). Reduce each by Shop OT hours x the rate difference.
-- Each row is guarded on its old total so re-running is a no-op. Invoiced tickets are left as billed.
-- protect_approved_ticket_edited_data reverts total_amount for non-admin sessions, so it is
-- disabled for this transaction only.

BEGIN;

ALTER TABLE public.service_tickets DISABLE TRIGGER protect_approved_ticket_edited_data;

UPDATE public.service_tickets st
SET total_amount = v.new_total
FROM (VALUES
  ('CG_26236', 1880.00, 1820.00),
  ('CG_26254', 630.00, 585.00),
  ('CG_26237', 1775.00, 1722.50),
  ('CG_26238', 1355.00, 1332.50),
  ('CG_26240', 1680.00, 1560.00),
  ('CG_26243', 420.00, 390.00),
  ('CG_26250', 840.00, 780.00),
  ('CG_26244', 1250.00, 1235.00),
  ('CG_26245', 1145.00, 1137.50),
  ('CG_26247', 2100.00, 1950.00)
) AS v(ticket_number, old_total, new_total)
WHERE st.ticket_number = v.ticket_number
  AND st.total_amount = v.old_total;

ALTER TABLE public.service_tickets ENABLE TRIGGER protect_approved_ticket_edited_data;

COMMIT;
