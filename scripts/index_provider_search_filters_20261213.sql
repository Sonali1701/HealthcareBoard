-- Run on the Provider directory database with autocommit enabled, outside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_active_facets
    ON public.provider_directory (specialty,state_code)
    WHERE status='ACTIVE';
