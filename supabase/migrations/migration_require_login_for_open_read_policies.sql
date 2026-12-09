-- Security: these policies applied to the "public" role, so the anon key shipped in the browser bundle
-- could read every service ticket (and, through them, their expenses), customer and project without
-- logging in, and read/write demo tickets. Scope them to logged-in users only.
-- What a logged-in user can see is unchanged.

ALTER POLICY "Users can read service tickets" ON public.service_tickets TO authenticated;
ALTER POLICY "Allow all operations on demo tickets" ON public.service_tickets_demo TO authenticated;
ALTER POLICY "Users can read accessible customers" ON public.customers TO authenticated;
ALTER POLICY "Users can read accessible projects" ON public.projects TO authenticated;
