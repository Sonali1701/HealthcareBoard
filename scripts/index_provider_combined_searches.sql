-- Run on the Provider database outside a transaction. These partial indexes
-- cover only active records in the high-volume radius and specialty searches.
CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_active_rn_location
    ON public.provider_directory (lat, lng)
    WHERE status = 'ACTIVE' AND left(taxonomy_code, 4) = '163W';

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_active_np_location
    ON public.provider_directory (lat, lng)
    WHERE status = 'ACTIVE' AND left(taxonomy_code, 4) = '363L';

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_active_cardiology_state_name
    ON public.provider_directory (state_code, lower(last_name), lower(first_name), npi)
    WHERE status = 'ACTIVE' AND (lower(specialty) LIKE '%cardiology%'
        OR lower(specialty) LIKE '%cardiovascular disease%');
