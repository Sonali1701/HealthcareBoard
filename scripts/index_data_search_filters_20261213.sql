-- Run on the Data directory database with autocommit enabled, outside a transaction.
-- Requires the existing pg_trgm extension.
CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_search_screen_blocked
    ON public."New_provider_resume_screen" (provider_id)
    WHERE flags ?| ARRAY['missing_name','malformed_name','credential_as_surname','nonclinical_technical_header','header_category_conflict']::text[];

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_search_credential_state
    ON public."New_provider" (upper(credential),state_code,provider_id)
    WHERE review_status <> 'rejected';

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_search_state_category
    ON public."New_provider" (state_code,job_category,provider_id)
    WHERE review_status <> 'rejected';

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_search_license_state_category
    ON public."New_provider_license" (btrim(state_code::text),job_category,license_record_id)
    WHERE review_status <> 'rejected';

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_search_specialty_state
    ON public."New_provider" (specialty,state_code,job_category,provider_id)
    WHERE review_status <> 'rejected' AND specialty IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_search_license_specialty_state
    ON public."New_provider_license" (specialty,btrim(state_code::text),job_category,license_record_id)
    WHERE review_status <> 'rejected' AND specialty IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_search_headline_state
    ON public."New_provider" (upper(headline),state_code,provider_id)
    WHERE review_status<>'rejected' AND credential IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_search_profile_specialty_text
    ON public."New_provider" USING gin (specialty gin_trgm_ops)
    WHERE review_status<>'rejected';

CREATE INDEX CONCURRENTLY IF NOT EXISTS halo_search_license_role
    ON public."New_provider_license" USING gin ((coalesce(license_type,'') || ' ' || coalesce(profession,'')) gin_trgm_ops)
    WHERE review_status<>'rejected';
