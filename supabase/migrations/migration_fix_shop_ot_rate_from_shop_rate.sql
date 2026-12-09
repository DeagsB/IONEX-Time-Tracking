-- Fix: employees.shop_ot_rate was saved as ft_rate * 1.5 (Field OT) by the Employees page,
-- so Shop OT hours billed at the field overtime rate (e.g. $210 instead of $195 for a $130 shop rate).
-- Shop OT must be 1.5x the shop (RT) rate.
--
-- Policy for existing tickets:
--   * Invoiced tickets (in invoiced_batch_marks) keep the Shop OT rate they were billed at:
--     the current live rate is frozen into header_overrides.rate_shop_ot before employees change.
--   * Non-invoiced tickets that already froze the buggy rate get the corrected rate.
--   * Non-invoiced tickets without frozen rates pick up the corrected employee rate automatically.
--
-- The two ticket-protection triggers are disabled for this transaction only: one silently keeps the
-- old header_overrides on approved tickets, the other rejects any update to invoiced tickets.

BEGIN;

ALTER TABLE public.service_tickets DISABLE TRIGGER protect_approved_ticket_header_overrides;
ALTER TABLE public.service_tickets DISABLE TRIGGER a_enforce_invoiced_batch_lock_service_tickets;

-- Employees still holding the buggy derived value.
CREATE TEMP TABLE _bad_shop_ot_employees ON COMMIT DROP AS
SELECT user_id, shop_ot_rate AS old_shop_ot_rate, rt_rate * 1.5 AS new_shop_ot_rate
FROM public.employees
WHERE rt_rate IS NOT NULL
  AND ft_rate IS NOT NULL
  AND shop_ot_rate = ft_rate * 1.5
  AND shop_ot_rate IS DISTINCT FROM rt_rate * 1.5;

-- 1) Invoiced tickets: freeze the Shop OT rate they were billed at.
--    Only tickets whose live Shop OT rate comes from the employee row (no project/customer shop
--    override, which already uses shop rate x 1.5) would change, so only those are frozen.
UPDATE public.service_tickets st
SET header_overrides = COALESCE(st.header_overrides, '{}'::jsonb)
  || jsonb_build_object('rate_shop_ot', b.old_shop_ot_rate)
FROM _bad_shop_ot_employees b
WHERE b.user_id = st.user_id
  AND jsonb_typeof(st.header_overrides -> 'rate_shop_ot') IS DISTINCT FROM 'number'
  AND NOT EXISTS (
    SELECT 1
    FROM public.employees e
    JOIN public.projects p ON p.id = st.project_id
    LEFT JOIN public.customers c ON c.id = p.customer_id
    WHERE e.user_id = st.user_id
      AND (CASE WHEN lower(COALESCE(e.position, 'junior')) = 'senior'
                THEN COALESCE(p.shop_senior_rate, c.rate_shop_senior)
                ELSE COALESCE(p.shop_junior_rate, c.rate_shop_junior) END) IS NOT NULL
  )
  AND EXISTS (
    SELECT 1 FROM public.invoiced_batch_marks m
    CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(m.key_snapshot -> 'ticketIds', '[]'::jsonb)) AS k(tid)
    WHERE k.tid = st.id::text
  );

-- 2) Non-invoiced tickets that froze the buggy Shop OT rate: correct it from their frozen shop rate.
UPDATE public.service_tickets st
SET header_overrides = st.header_overrides
  || jsonb_build_object('rate_shop_ot', (st.header_overrides ->> 'rate_rt')::numeric * 1.5)
WHERE jsonb_typeof(st.header_overrides -> 'rate_shop_ot') = 'number'
  AND jsonb_typeof(st.header_overrides -> 'rate_rt') = 'number'
  AND jsonb_typeof(st.header_overrides -> 'rate_ft') = 'number'
  AND (st.header_overrides ->> 'rate_shop_ot')::numeric = (st.header_overrides ->> 'rate_ft')::numeric * 1.5
  AND (st.header_overrides ->> 'rate_shop_ot')::numeric <> (st.header_overrides ->> 'rate_rt')::numeric * 1.5
  AND NOT EXISTS (
    SELECT 1 FROM public.invoiced_batch_marks m
    CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(m.key_snapshot -> 'ticketIds', '[]'::jsonb)) AS k(tid)
    WHERE k.tid = st.id::text
  );

-- 3) Employees: Shop OT = shop rate x 1.5 going forward.
UPDATE public.employees e
SET shop_ot_rate = b.new_shop_ot_rate
FROM _bad_shop_ot_employees b
WHERE e.user_id = b.user_id;

ALTER TABLE public.service_tickets ENABLE TRIGGER protect_approved_ticket_header_overrides;
ALTER TABLE public.service_tickets ENABLE TRIGGER a_enforce_invoiced_batch_lock_service_tickets;

COMMIT;
