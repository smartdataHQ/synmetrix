-- Busy installations can build these indexes concurrently before applying
-- this transactional migration. See services/hasura/README.md.
-- A single datasource can use the leading equality key for both pages and counts.
CREATE INDEX IF NOT EXISTS idx_request_logs_datasource_created
    ON public.request_logs (datasource_id, created_at DESC, id DESC);

-- A page spanning multiple datasources needs a single chronological ordering.
-- The id breaks ties between requests written with the same timestamp.
CREATE INDEX IF NOT EXISTS idx_request_logs_created
    ON public.request_logs (created_at DESC, id DESC);
