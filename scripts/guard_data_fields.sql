-- Apply to the Data database. Resolve only explicit roles or issuer-specific codes.
-- Colorado DORA https://data.colorado.gov/d/349y-twqi
-- Alabama BME https://www.albme.gov/consumers/licensee-search
CREATE OR REPLACE FUNCTION public.halo_role_category_v2(
    issuer text, number_text text, license_kind text, profession text, specialty text,
    credential text, is_license boolean
) RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog AS $fn$
DECLARE
    t text := lower(btrim(coalesce(license_kind,'')));
    p text := lower(btrim(coalesce(profession,'')));
    code text := upper(btrim(number_text));
    role_text text := lower(concat_ws(' ',credential,profession,specialty));
    allied constant text := 'Allied Health & Technicians';
    admin_role constant text := 'Healthcare Administration & Support';
    mental constant text := 'Mental & Behavioral Health';
    community constant text := 'Social Work & Community Services';
BEGIN
    IF is_license THEN
        IF issuer='CO' AND p='medical' AND t='' THEN
            IF code ~ '^(DR|DRP|CDR|CDRH|TL|MSDR|MSTL|T-DR)\.[0-9]+$' THEN RETURN 'Physician';
            ELSIF code ~ '^(PA|MSPA|T-PA)\.[0-9]+$' THEN RETURN 'APP';
            ELSIF code ~ '^(ANT|MSANT|T-ANT)\.[0-9]+$' THEN RETURN allied;
            END IF;
        ELSIF issuer='MT' AND t='licensed clinical professional license'
              AND code ~ '^BBH-LCPC-LIC-[0-9]+$' THEN RETURN mental;
        ELSIF issuer='AL' AND p='' THEN
            IF t IN ('qacsc','qacscnp') THEN RETURN 'APP';
            ELSIF t='aa' THEN RETURN allied;
            ELSIF t='acsc' OR (t='l' AND code ~ '^[0-9]+(R|F|SP|DP|VP|SI)$') THEN RETURN 'Physician';
            END IF;
        END IF;
        IF p ~ '^nursing home administrators?\M' OR t ~ '^nursing home administrator\M' THEN RETURN admin_role;
        ELSIF p='psychology' AND t='three-year permit' THEN RETURN mental;
        ELSIF p='speech' AND t='assistants' THEN RETURN 'Therapy';
        ELSIF p IN ('medicine and surgery - md','medicine and surgery - do') THEN RETURN 'Physician';
        ELSIF p='direct care worker' OR t='certified family peer support specialist certification' THEN RETURN community;
        ELSIF t IN ('graduate orthotist','graduate prosthetist','acupuncture practitioner','acupuncture detoxification specialist')
            OR p IN ('certified residential medication aide','hearing care providers','registered sanitarian department of public health') THEN RETURN allied;
        ELSIF t IN ('naturopathic doctor','eastern medicine practitioner','practitioner of oriental medicine')
            OR (p='natural medicine' AND issuer='CO' AND code ~ '^(NMIT|NMCF|NMF)\.[0-9]+$') THEN RETURN 'Integrative Health';
        END IF;
        RETURN NULL;
    END IF;
    -- A care setting (ICU, ER, etc.) by itself does not identify a job.
    IF role_text ~ '\mhealthcare - physician( [iv]+)?\M' AND role_text !~ '\m(assistant|associate|liaison|recruiter|practice|office|relations)\M' THEN RETURN 'Physician';
    ELSIF role_text ~ '\m(nurse practitioner|crna|aprn|physician assistant|nurse anesthetist|pa-c|fnp)\M' THEN RETURN 'APP';
    ELSIF role_text ~ '\m(rn|rnfa|director of nursing|nurse case manager|lpn|lvn|cna|registered nurse|licensed practical nurse|nursing assistant|nurse aide)\M'
        AND role_text !~ '\m(manager of|recruiter|assistant to|liaison|physician|therapist|pharmacist)\M' THEN RETURN 'Nursing';
    ELSIF role_text ~ '\m(school psychologist|bcba|board certified behavior(al)? analyst|clinical psychologist|mental health counselor|behavioral health technician|psychotherapist)\M' THEN RETURN mental;
    ELSIF role_text ~ '\m(pharmacy tech(nician)?|pharmacist|pharmd)\M' THEN RETURN 'Pharmacy';
    ELSIF role_text ~ '\m(speech language pathologist|speech therapist|school slp|occupational therapist|physical therapist|physical therapy assistant)\M' THEN RETURN 'Therapy';
    ELSIF role_text ~ '\m(personal care aide|aide - personal care|direct care worker|direct support professional|social worker|community health worker|peer support specialist)\M' THEN RETURN community;
    ELSIF role_text ~ '\m(health (and )?information management|medical (biller|billing|coder|coding|records|office assistant|receptionist|secretary|scheduler|scribe)|patient (registrar|access|services representative|registration|coordinator|service representative|scheduler)|health unit coordinator|clinical research coordinator|provider enrollment|care coordinator|prior auth(orization)?|healthcare consultant|healthcare - care review processor|hedis (reviewer|coordinator)|clinical documentation specialist|healthcare - (appeals specialist|case manager|care review clinician)|credentialing specialist|patient service rep|medical receptionist|nursing home administrator|healthcare administration|hospital registrar|patient account representative|unit secretary|patient financial|medical claims|health information technician)\M' THEN RETURN admin_role;
    ELSIF role_text ~ '\m(cma|cst|certified surgical technologist|certified medical assistant|cytotechnologist|cytologist|dosimetrist|medical assistant|sterile processing technician|surgical technologist|surgical tech|respiratory therapist|patient care technician|cardiovascular technologist|echocardiographer|sonographer|ekg technician|radiologic technologist|phlebotomist|medical technologist|radiology technician|dialysis technician|orthotist|prosthetist|surgical first assistant)\M' THEN RETURN allied;
    END IF;
    RETURN NULL;
END $fn$;

-- Alphabetically precedes identity checks so normalized names and categories
-- participate in the existing duplicate and quality rules, including during COPY.
CREATE OR REPLACE FUNCTION public.halo_data_fields_v2()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
DECLARE
    person text;
    proposed text;
    malformed boolean := false;
BEGIN
    IF NEW.review_status='rejected' THEN RETURN NEW; END IF;
    IF TG_TABLE_NAME='New_provider_license' THEN
        -- Older CSV loaders interpreted "Given Family, Ph.D." as "Ph.D. Given Family".
        IF lower(btrim(NEW.first_name,' .')) IN ('ph.d','phd','lpcc','acnp-bc')
           AND NEW.full_name = NEW.first_name || ' ' || NEW.last_name
           AND NEW.last_name ~ '^[[:alpha:]][[:alpha:]''’-]*([. ]+)[[:alpha:]''’. -]*[[:alpha:]]$' THEN
            person := btrim(NEW.last_name);
            IF strpos(person,' ') > 0 THEN
                NEW.first_name := split_part(person,' ',1);
                NEW.last_name := ltrim(substr(person,length(NEW.first_name)+1));
                NEW.full_name := person;
            END IF;
        END IF;
        malformed := coalesce(NEW.full_name ~ '[0-9@<>|_=]',false)
            OR lower(btrim(NEW.full_name)) ~ '^(ph\.?d\.?|lpcc|acnp-bc)[ ,]';
        IF nullif(btrim(NEW.job_category),'') IS NULL THEN
            proposed := public.halo_role_category_v2(NEW.license_state_code::text, NEW.license_number,
                NEW.license_type, NEW.profession, NEW.specialty, NULL, true);
        END IF;
    ELSE
        IF (TG_OP='INSERT' OR NEW.last_name IS DISTINCT FROM OLD.last_name)
           AND NEW.last_name ~* '^[[:alpha:]][[:alpha:]''’ .-]+[, ]+rn\.? *$' THEN
            NEW.last_name := regexp_replace(NEW.last_name, '[, ]+rn\.? *$', '', 'i');
        END IF;
        IF nullif(btrim(NEW.job_category),'') IS NULL THEN
            proposed := public.halo_role_category_v2(NULL,NULL,NULL,NEW.headline,NEW.specialty,NEW.credential,false);
        END IF;
    END IF;
    IF malformed OR concat_ws(' ',NEW.first_name,NEW.last_name) ~ '[0-9@<>|_=]' THEN
        NEW.review_status := 'rejected';
        NEW.is_listable := false;
        IF NOT ('quality hold: malformed name'=ANY(coalesce(NEW.quality_flags,ARRAY[]::text[]))) THEN
            NEW.quality_flags := array_append(NEW.quality_flags,'quality hold: malformed name');
        END IF;
        RETURN NEW;
    END IF;
    IF btrim(regexp_replace(lower(NEW.city),'[^a-z]+',' ','g')) = ANY(ARRAY[
        'cardiac cath', 'cardiac cath lab', 'cath lab', 'intensive care', 'emergency department',
        'emergency room', 'medical surgical', 'operating room', 'internal medicine',
        'family medicine', 'registered nurse', 'travel nurse', 'medical assistant',
        'licensed practical nurse', 'nurse practitioner', 'critical care',
        'labor and delivery', 'med surg', 'icu', 'nicu', 'picu', 'telemetry', 'dialysis',
        'radiology', 'oncology', 'nursing', 'rn', 'lpn', 'physical therapy',
        'pharmacy technician', 'work experience', 'professional summary', 'curriculum vitae',
        'bachelor of science', 'long term care', 'nursing assistant', 'patient care',
        'medical center', 'certifications', 'resume', 'nursing home', 'contact information',
        'surgery', 'emergency medicine', 'emergency services', 'pediatrics', 'hospital',
        'cardiology', 'patient care technician', 'registered nurse rn', 'education',
        'professional experience', 'employment history', 'clinical experience', 'employment',
        'certification', 'objective', 'licensed vocational nurse', 'psychiatry', 'obstetrics',
        'respiratory therapy', 'rehabilitation', 'healthcare', 'neurology',
        'operating theatre', 'cardiac intensive care', 'medical surgical unit', 'home health',
        'surgical services', 'cardiac catheterization', 'critical care unit',
        'critical care nurse', 'intensive care unit'
    ]) THEN
        NEW.city := NULL;
    END IF;
    IF proposed IS NOT NULL THEN NEW.job_category := proposed; END IF;
    RETURN NEW;
END $guard$;

-- Run after the other classifiers. Keep uncertain roles out of named categories.
CREATE OR REPLACE FUNCTION public.halo_category_review_v2()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $review$
BEGIN
    IF NEW.review_status <> 'rejected' THEN
        IF nullif(btrim(NEW.job_category),'') IS NULL THEN
            IF NOT ('taxonomy_needs_review'=ANY(coalesce(NEW.quality_flags,ARRAY[]::text[]))) THEN
                NEW.quality_flags := array_append(NEW.quality_flags,'taxonomy_needs_review');
            END IF;
        ELSIF 'taxonomy_needs_review'=ANY(NEW.quality_flags) THEN
            NEW.quality_flags := array_remove(NEW.quality_flags,'taxonomy_needs_review');
        END IF;
    END IF;
    RETURN NEW;
END $review$;

CREATE OR REPLACE TRIGGER halo_data_fields_v2 BEFORE INSERT OR UPDATE OF
    first_name,last_name,city,job_category,review_status,credential,headline,specialty,source_kind
    ON public."New_provider" FOR EACH ROW EXECUTE FUNCTION public.halo_data_fields_v2();
CREATE OR REPLACE TRIGGER halo_data_fields_v2 BEFORE INSERT OR UPDATE OF
    first_name,last_name,full_name,city,job_category,review_status,license_number,
    license_type,license_state_code,profession,specialty
    ON public."New_provider_license" FOR EACH ROW EXECUTE FUNCTION public.halo_data_fields_v2();
CREATE OR REPLACE TRIGGER halo_review_role_v2 BEFORE INSERT OR UPDATE OF
    job_category,review_status,credential,headline,specialty,source_kind
    ON public."New_provider" FOR EACH ROW EXECUTE FUNCTION public.halo_category_review_v2();
CREATE OR REPLACE TRIGGER halo_review_role_v2 BEFORE INSERT OR UPDATE OF
    job_category,review_status,license_type,license_state_code,license_number,profession,specialty
    ON public."New_provider_license" FOR EACH ROW EXECUTE FUNCTION public.halo_category_review_v2();
