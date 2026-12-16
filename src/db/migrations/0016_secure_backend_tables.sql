-- Apply directly like 0015. These tables are used through the backend only.
-- In particular, the website gets its picks from GET /api/sleepers.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE public.daily_picks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enrichment_corrections ENABLE ROW LEVEL SECURITY;

-- No client policies. The backend and Supabase service role bypass RLS.
REVOKE ALL PRIVILEGES ON TABLE
  public.daily_picks,
  public.data_issues,
  public.enrichment_corrections
FROM PUBLIC, anon, authenticated;

COMMIT;
