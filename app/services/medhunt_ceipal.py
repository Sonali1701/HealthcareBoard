"""Ceipal applicant duplicate checks and creation for Medhunt enrichment."""
from __future__ import annotations

import json
from contextlib import closing
from http.client import HTTPException, HTTPSConnection
import hashlib
import base64
import binascii
import re
import threading
import time
from datetime import timezone
from email.utils import parsedate_to_datetime
from itertools import zip_longest
from pathlib import Path
from xml.etree import ElementTree
from urllib.parse import urljoin, urlparse

import httpx
from sqlalchemy import text

from ..config import settings

_LOCK = threading.RLock()
_COUNTRY_CACHE: tuple[float, list[dict]] | None = None
_STATE_CACHE: tuple[float, list[dict]] | None = None
_TOKEN_CACHE: dict[str, tuple[float, str]] = {}
_PASS_LISTS: dict[tuple[str, str], tuple[float, dict[str, int]]] = {}
_OWNER_IDS: dict[str, tuple[float, dict[str, str]]] = {}
# This tenant honors exact primary-email and mobileNumber filters. Mobile
# numbers are format-sensitive, so query common representations before create.
# An incomplete or ignored filter must never authorize a new applicant.
_CACHE_SECONDS = 30
_MAX_PAGES = 200


class MedhuntCeipalError(RuntimeError):
    pass


class RetrySearch(MedhuntCeipalError):
    """The queue can resume reads. Never use this to repeat a write."""

    def __init__(self, message: str, delay: float = 0):
        super().__init__(message)
        self.delay = delay


class AwaitingReadback(RetrySearch):
    """No result yet for a submitted applicant. Other contacts may proceed."""


def _check_limit(response: httpx.Response) -> None:
    if response.status_code == 429:
        _rate_limited(response.headers.get("Retry-After", ""))


def _rate_limited(retry_after: str) -> None:
    value = retry_after.strip()
    try:
        delay = int(value)
    except ValueError:
        try:
            until = parsedate_to_datetime(value)
            if until.tzinfo is None:
                until = until.replace(tzinfo=timezone.utc)
            delay = until.timestamp() - time.time()
        except (TypeError, ValueError, OverflowError, OSError):
            delay = 0
    # A malformed far-future date must not overflow the queue timestamp.
    if delay > 86400:
        raise MedhuntCeipalError("CEIPAL requested a cooldown longer than one day. Check the account.")
    raise RetrySearch("Ceipal rate limit (HTTP 429).", max(0, delay))


def account_key(configuration: dict | None) -> str:
    values = _configuration(configuration)
    account = [values["base_url"].rstrip("/").lower(), values["email"].strip().lower()]
    return hashlib.sha256(json.dumps(account).encode()).hexdigest()


def _creation_failure(response: httpx.Response) -> MedhuntCeipalError:
    """Keep Ceipal's useful validation reason without exposing contact data."""
    reason = ""
    try:
        body = response.json()
    except ValueError:
        body = None
    if isinstance(body, dict):
        for key in ("message", "detail", "error"):
            value = body.get(key)
            if isinstance(value, str) and value.strip():
                reason = value.strip()
                break
        if not reason and isinstance(body.get("errors"), dict):
            reason = ", ".join(str(key) for key in list(body["errors"])[:3])
    reason = re.sub(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}", "[email]", reason)
    reason = re.sub(r"(?<!\w)\+?\d[\d(). -]{7,}\d(?!\w)", "[phone]", reason)
    reason = re.sub(r"\s+", " ", reason)[:160]
    suffix = f": {reason}" if reason else ""
    return MedhuntCeipalError(f"Ceipal applicant creation failed (HTTP {response.status_code}){suffix}.")


def _configuration(configuration: dict | None = None) -> dict:
    values = {
        "base_url": settings.ceipal_base_url,
        "email": settings.ceipal_email,
        "password": settings.ceipal_password,
        "api_key": settings.ceipal_api_key,
        "resume_document_field": settings.ceipal_resume_document_field,
        "candidate_pass_url": settings.ceipal_candidate_pass_url,
        "phone_only_email": settings.ceipal_phone_only_email,
        "enabled": settings.ceipal_enabled,
    }
    if configuration:
        # Organization connections are independently enabled and do not store
        # the global CEIPAL_ENABLED flag.
        values["enabled"] = True
        values.update(configuration)
    return values


def _configured(configuration: dict | None = None) -> bool:
    values = _configuration(configuration)
    return bool(
        values.get("enabled", True) and values.get("email")
        and values.get("password") and values.get("api_key")
    )


def _api_url(path: str, configuration: dict | None = None) -> str:
    base_url = str(_configuration(configuration).get("base_url") or "https://api.ceipal.com")
    endpoint = path.strip("/") + "/"
    return f"{base_url.rstrip('/')}/v2/{endpoint}"


def _token(client: httpx.Client, configuration: dict | None = None) -> str:
    values = _configuration(configuration)
    cache_key = hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()
    cached = _TOKEN_CACHE.get(cache_key)
    if cached and cached[0] > time.time():
        return cached[1]
    if not _configured(values):
        raise MedhuntCeipalError("Ceipal applicant integration is not configured.")
    response = client.post(
        _api_url("createAuthtoken", values),
        json={
            "email": values["email"],
            "password": values["password"],
            "apiKey": values["api_key"],
        },
    )
    _check_limit(response)
    if response.is_error:
        raise MedhuntCeipalError(f"Ceipal authentication failed (HTTP {response.status_code}).")
    try:
        body = response.json()
    except ValueError:
        try:
            root = ElementTree.fromstring(response.content)
            body = {element.tag: element.text for element in root.iter() if element.text}
        except ElementTree.ParseError as exc:
            raise MedhuntCeipalError("Ceipal authentication returned an invalid response.") from exc
    for source in (body, body.get("data") if isinstance(body, dict) else None):
        if isinstance(source, dict):
            token = source.get("access_token") or source.get("token")
            if token:
                _TOKEN_CACHE[cache_key] = (time.time() + 55 * 60, str(token))
                return str(token)
    raise MedhuntCeipalError("Ceipal authentication returned no access token.")


def _records(body) -> tuple[list[dict], dict]:
    if isinstance(body, list):
        if any(not isinstance(row, dict) for row in body):
            raise MedhuntCeipalError("Ceipal applicant search returned an invalid row.")
        return body, {}
    if not isinstance(body, dict):
        raise MedhuntCeipalError("Ceipal applicant search returned an invalid response.")
    if str(body.get("status")) == "429":
        raise RetrySearch("Ceipal rate limit (HTTP 429).")
    if body.get("success") is False or body.get("error") or str(body.get("status") or "").casefold() in {
        "0", "400", "403", "429", "error", "failed", "failure",
    }:
        raise MedhuntCeipalError("Ceipal applicant search was rejected.")
    for key in ("results", "result", "records", "items", "applicants"):
        value = body.get(key)
        if isinstance(value, list):
            return _records(value)[0], body
    data = body.get("data")
    if isinstance(data, list):
        return _records(data)[0], body
    if isinstance(data, dict):
        rows, nested_metadata = _records(data)
        return rows, {**body, **nested_metadata}
    if any(key in body for key in ("applicant_id", "firstname", "email")):
        return [body], body
    return [], body


def _applicant_snapshot(client: httpx.Client, token: str,
                        configuration: dict | None = None) -> list[dict]:
    # Read afresh while the caller holds the per-contact database lock. A
    # process-local cache can miss an applicant created by another web worker.
    with _LOCK:
        url = _api_url("getApplicantsList", configuration)
        headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
        all_rows: list[dict] = []
        seen_ids: set[str] = set()
        seen_signatures: set[str] = set()
        page = 1
        next_url = url
        while page <= _MAX_PAGES:
            params = {"page": page} if next_url == url and page > 1 else None
            response = client.get(next_url, headers=headers, params=params)
            if response.is_error:
                raise MedhuntCeipalError("Ceipal applicant search failed.")
            try:
                rows, metadata = _records(response.json())
            except ValueError as exc:
                raise MedhuntCeipalError("Ceipal applicant search returned invalid JSON.") from exc
            if not rows:
                try:
                    declared_total = int(metadata.get("count") or metadata.get("total_count") or 0)
                except (TypeError, ValueError):
                    declared_total = 0
                if declared_total and len(all_rows) < declared_total:
                    raise MedhuntCeipalError("Ceipal applicant listing ended before all records were read.")
                break
            page_ids = [str(row.get("id") or row.get("applicant_id") or "") for row in rows]
            signature = "|".join(page_ids) if any(page_ids) else json.dumps(rows, sort_keys=True, default=str)
            if signature and signature in seen_signatures:
                # The endpoint ignored the page query. We cannot certify that
                # an absent contact is really absent, so fail closed.
                raise MedhuntCeipalError("Ceipal applicant pagination did not advance.")
            seen_signatures.add(signature)
            for row in rows:
                row_id = str(row.get("id") or row.get("applicant_id") or "")
                if row_id and row_id in seen_ids:
                    continue
                if row_id:
                    seen_ids.add(row_id)
                all_rows.append(row)
            next_value = metadata.get("next") or metadata.get("next_page")
            if next_value:
                next_text = str(next_value).strip()
                if next_text.isdigit():
                    next_url = url
                    page = int(next_text)
                else:
                    candidate_url = urljoin(url, next_text)
                    if (
                        urlparse(candidate_url).scheme != "https"
                        or urlparse(candidate_url).netloc.casefold() != urlparse(url).netloc.casefold()
                    ):
                        raise MedhuntCeipalError("Ceipal returned an unsafe pagination link.")
                    next_url = candidate_url
                    page += 1
                continue
            try:
                num_pages = int(metadata.get("num_pages") or metadata.get("total_pages") or 0)
            except (TypeError, ValueError):
                num_pages = 0
            if num_pages and page < num_pages:
                page += 1
                next_url = url
                continue
            if num_pages:
                break
            try:
                total_count = int(metadata.get("count") or metadata.get("total_count") or 0)
            except (TypeError, ValueError):
                total_count = 0
            if total_count and len(all_rows) < total_count:
                page += 1
                next_url = url
                continue
            # Some CEIPAL tenants omit pagination metadata. Ask for the next
            # page rather than mistaking the first page for the entire tenant.
            page += 1
            next_url = url
        else:
            raise MedhuntCeipalError("Ceipal applicant listing exceeded the page limit.")
        return [dict(row) for row in all_rows]


def _values(value) -> list[str]:
    if isinstance(value, (list, tuple, set)):
        values = value
    else:
        values = [value]
    output = []
    for item in values:
        if isinstance(item, dict):
            item = item.get("value") or item.get("email") or item.get("number") or ""
        text = " ".join(str(item or "").split())
        if text and text not in output:
            output.append(text)
    return output


def _email_key(value: str) -> str:
    value = value.strip().casefold()
    return value if "@" in value else ""


def _phone_key(value: str) -> str:
    digits = re.sub(r"\D", "", str(value or ""))
    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    return digits[-10:] if len(digits) >= 10 else ""


def _phone_search_values(value: str) -> list[str]:
    raw = str(value or "").strip()
    digits = _phone_key(raw)
    if not digits:
        return []
    return list(dict.fromkeys((
        raw, digits, f"+1{digits}", f"1{digits}",
        f"({digits[:3]}) {digits[3:6]}-{digits[6:]}",
        f"{digits[:3]}-{digits[3:6]}-{digits[6:]}",
    )))


def _candidate_matches(candidate: dict, applicants: list[dict]) -> dict | None:
    emails = {_email_key(value) for value in _values(candidate.get("emails"))}
    emails.discard("")
    phones = {
        _phone_key(value)
        for value in _values(candidate.get("phones")) + _values(candidate.get("wireless_phones"))
    }
    phones.discard("")
    email_fields = ("email", "email_address_1", "email_address_2", "alternate_email")
    phone_fields = (
        "mobile_number", "other_phone", "home_phone_number", "work_phone_number",
        "phone", "alternative_phone", "alternate_phone",
    )
    matches = []
    for applicant in applicants:
        found_by = set()
        for field in email_fields:
            if any(_email_key(value) in emails for value in _values(applicant.get(field))):
                found_by.add("email")
        for field in phone_fields:
            if any(_phone_key(value) in phones for value in _values(applicant.get(field))):
                found_by.add("phone")
        if found_by:
            matches.append((applicant, found_by))
    if not matches:
        return None
    applicant, matched_by = matches[0]
    return {
        "state": "already_in_ceipal",
        "blocked": True,
        "checked": True,
        "applicant_id": str(applicant.get("applicant_id") or applicant.get("id") or ""),
        "status": str(applicant.get("applicant_status") or ""),
        "matched_by": sorted(matched_by),
        "match_count": len(matches),
    }


def acquire_duplicate_locks(db, candidate: dict, configuration: dict | None = None) -> None:
    """Serialize same-contact upload attempts across Halo web workers on Postgres."""
    bind = db.get_bind()
    if getattr(getattr(bind, "dialect", None), "name", "") != "postgresql":
        return
    values = _configuration(configuration)
    tenant = hashlib.sha256(json.dumps([
        values.get("base_url"), values.get("email"), values.get("api_key"),
    ], sort_keys=True).encode()).hexdigest()
    contacts = {
        *(('email', key) for key in (_email_key(item) for item in _values(candidate.get("emails"))) if key),
        *(('phone', key) for key in (
            _phone_key(item) for item in (
                _values(candidate.get("phones")) + _values(candidate.get("wireless_phones"))
            )
        ) if key),
    }
    lock_ids = sorted({
        int.from_bytes(hashlib.sha256(f"{tenant}:{kind}:{value}".encode()).digest()[:8], "big", signed=True)
        for kind, value in contacts
    })
    for lock_id in lock_ids:
        db.execute(text("SELECT pg_advisory_xact_lock(:lock_id)"), {"lock_id": lock_id})


def _find_existing_applicant(client: httpx.Client, token: str, candidate: dict,
                             configuration: dict | None = None, *, progress=None) -> dict | None:
    """Use CEIPAL's exact contact filters; reject incomplete/ignored results."""
    emails = sorted({_email_key(value) for value in _values(candidate.get("emails"))} - {""})
    phones = sorted({_phone_key(value) for value in (
        _values(candidate.get("wireless_phones")) + _values(candidate.get("phones"))
    )} - {""})
    if not emails and not phones:
        raise MedhuntCeipalError("Candidate needs an email or phone number for Ceipal upload.")
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    url = _api_url("getApplicantsList", configuration)
    queries = [("email", email) for email in emails]
    # A missed email must not hide an existing phone-only applicant.
    if not emails or (progress and not progress.submitted and phones):
        # Check the supplied form of every number first. A match on a later
        # number should not require exhausting every format of earlier ones.
        raw_numbers = _values(candidate.get("wireless_phones")) + _values(candidate.get("phones"))
        formats = [_phone_search_values(raw) for raw in raw_numbers]
        queries += list(dict.fromkeys(
            ("mobileNumber", variant)
            for group in zip_longest(*formats) for variant in group if variant
        ))
    start = progress.cursor if progress else 0
    for index, (field, value) in enumerate(queries):
        if index < start:
            continue
        if progress:
            progress.before_search(index)
        response = client.get(url, headers=headers, params={field: value})
        _check_limit(response)
        if response.status_code in {408, 500, 502, 503, 504}:
            raise RetrySearch(f"Ceipal applicant search failed (HTTP {response.status_code}).")
        if response.is_error or response.is_redirect:
            raise MedhuntCeipalError(
                f"Ceipal applicant search failed (HTTP {response.status_code})."
            )
        try:
            body = response.json()
            rows, metadata = _records(body)
            if not rows and not isinstance(body, list) and not any(
                isinstance(metadata.get(key), list)
                for key in ("results", "result", "records", "items", "applicants", "data")
            ):
                raise MedhuntCeipalError("Ceipal applicant search returned an unknown result.")
            count = int(metadata.get("count", metadata.get("total_count", len(rows))))
        except (ValueError, TypeError) as exc:
            raise MedhuntCeipalError("Ceipal applicant search returned an invalid response.") from exc
        # A filtered CEIPAL response can have count=0 alongside one real
        # applicant. Only accept that discrepancy as positive evidence after
        # the exact contact and applicant ID checks below.
        zero_with_row = count == 0 and len(rows) == 1
        if metadata.get("next") or metadata.get("next_page") or (count != len(rows) and not zero_with_row):
            raise MedhuntCeipalError("Ceipal contact search returned an incomplete result.")
        # CEIPAL silently ignores unsupported filters. Require every returned
        # row to match the queried contact before trusting a zero or a match.
        if field == "email" and any(_email_key(row.get("email") or "") != value for row in rows):
            raise MedhuntCeipalError("Ceipal did not apply the email filter.")
        if field == "mobileNumber" and any(
            _phone_key(row.get("mobile_number") or "") != _phone_key(value) for row in rows
        ):
            raise MedhuntCeipalError("Ceipal did not apply the phone filter.")
        match = _candidate_matches(candidate, rows)
        if zero_with_row and not (match and match.get("applicant_id")):
            raise MedhuntCeipalError("Ceipal contact search returned an incomplete result.")
        if match:
            if progress and progress.submitted:
                progress.verify_owner(match, rows[0].get("ownership"))
            return match
    if progress:
        progress.search_complete()
    return None


def _location_ids(client: httpx.Client, token: str, state: str,
                  configuration: dict | None = None) -> tuple[str, str]:
    """Resolve US country/state IDs required by the applicant form."""
    global _COUNTRY_CACHE, _STATE_CACHE
    now = time.time()
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    if not _COUNTRY_CACHE or _COUNTRY_CACHE[0] <= now:
        response = client.get(_api_url("getCountriesList", configuration), headers=headers)
        _check_limit(response)
        if response.is_error:
            return "", ""
        try:
            body = response.json()
        except ValueError:
            return "", ""
        rows, _ = _records(body)
        _COUNTRY_CACHE = (time.time() + _CACHE_SECONDS, rows)
    countries = _COUNTRY_CACHE[1]
    country = next((row for row in countries if str(row.get("iso") or "").casefold() == "us"), None)
    if not country:
        country = next((row for row in countries if "united states" in str(row.get("name") or "").casefold()), None)
    if not country:
        return "", ""
    country_id = str(country.get("id") or "")
    if not _STATE_CACHE or _STATE_CACHE[0] <= now:
        response = client.get(
            _api_url("getStatesList", configuration), headers=headers, params={"country": "US"},
        )
        _check_limit(response)
        if response.is_error:
            return country_id, ""
        try:
            body = response.json()
        except ValueError:
            return country_id, ""
        rows, _ = _records(body)
        _STATE_CACHE = (time.time() + _CACHE_SECONDS, rows)
    normalized = state.strip().casefold()
    row = next((item for item in _STATE_CACHE[1] if normalized in {
        str(item.get("name") or "").strip().casefold(),
        str(item.get("abbreviation") or "").strip().casefold(),
    }), None)
    return country_id, str((row or {}).get("id") or "")


def _form_value(value: str) -> str:
    # Ceipal's v1 custom form expects JSON scalar text with a trailing comma.
    return json.dumps(str(value), ensure_ascii=False) + ","


def _validated_resume(candidate: dict) -> tuple[str, bytes] | None:
    encoded = str(candidate.get("resume_content_base64") or "")
    if not encoded:
        return None
    filename = Path(str(candidate.get("resume_filename") or "resume.pdf")).name
    if not filename.lower().endswith(".pdf"):
        raise MedhuntCeipalError("The Medhunt resume filename must be a PDF.")
    try:
        resume = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise MedhuntCeipalError("The Medhunt resume is not valid base64.") from exc
    if not resume.startswith(b"%PDF") or len(resume) > 15 * 1024 * 1024:
        raise MedhuntCeipalError("The Medhunt resume is not a valid PDF or is too large.")
    checksum = str(candidate.get("resume_sha256") or "").lower()
    if checksum and hashlib.sha256(resume).hexdigest() != checksum:
        raise MedhuntCeipalError("The Medhunt resume checksum does not match.")
    return filename, resume


def _create_applicant(client: httpx.Client, token: str, candidate: dict,
                      configuration: dict | None = None, *, progress=None) -> str:
    name_parts = " ".join(str(candidate.get("name") or "").split()).split()
    if not name_parts:
        raise MedhuntCeipalError("Candidate name is required by Ceipal.")
    email = next((value for value in _values(candidate.get("emails")) if _email_key(value)), "")
    phone = next((value for value in _values(candidate.get("wireless_phones")) if _phone_key(value)), "")
    if not phone:
        phone = next((value for value in _values(candidate.get("phones")) if _phone_key(value)), "")
    location = str(candidate.get("location") or "").split(",", 1)
    city = location[0].strip() if location else ""
    state = location[1].strip() if len(location) > 1 else ""
    country_id, state_id = (
        _location_ids(client, token, state, configuration) if state else ("", "")
    )
    fields = {
        "standard_fields.firstname": name_parts[0],
        "standard_fields.lastname": name_parts[-1] if len(name_parts) > 1 else "",
        "standard_fields.email": email,
        "standard_fields.mobile_number": phone,
        "standard_fields.city": city,
    }
    if country_id:
        fields["standard_fields.country"] = country_id
    if state_id:
        fields["standard_fields.state"] = state_id
    # CEIPAL accepts ordinary form fields. Quoted JSON scalars with trailing
    # commas (as in the documentation's generated curl example) are rejected
    # as an invalid email by the live API.
    form = {key: value for key, value in fields.items() if value}
    file_part = None
    validated_resume = _validated_resume(candidate)
    if validated_resume:
        filename, resume = validated_resume
        document_field = str(
            _configuration(configuration).get("resume_document_field") or "document_fields.1"
        )
        if not re.fullmatch(r"document_fields\.[1-9][0-9]*", document_field):
            raise MedhuntCeipalError("Ceipal resume document field is invalid.")
        file_part = {document_field: (filename, resume, "application/pdf")}
    if progress:
        progress.before_write()
    response = client.post(
        _api_url("createApplicant", configuration),
        headers={"Authorization": f"Bearer {token}"},
        data=form,
        **({"files": file_part} if file_part else {}),
    )
    _check_limit(response)
    if response.is_error:
        raise _creation_failure(response)
    try:
        body = response.json()
    except ValueError:
        body = {}
    if isinstance(body, dict):
        status = str(body.get("status") or "").casefold()
        if status in {"0", "400", "403", "429", "error", "failed", "failure"} or body.get("success") is False:
            raise MedhuntCeipalError("Ceipal applicant creation was rejected.")
        nested = body.get("data") if isinstance(body.get("data"), dict) else {}
        applicant_id = str(
            body.get("applicantId") or body.get("applicant_id") or body.get("id")
            or nested.get("applicantId") or nested.get("applicant_id") or nested.get("id") or ""
        )
        if applicant_id:
            return applicant_id
        if response.status_code == 201 and str(body.get("success")) == "1":
            # The live endpoint acknowledges creation without an applicant ID.
            # Read by the submitted contact to confirm the write and obtain ID.
            lookup = {"emails": [email]} if email else {"phones": [phone]}
            existing = _find_existing_applicant(client, token, lookup, configuration, progress=progress)
            if existing and existing.get("applicant_id"):
                return str(existing["applicant_id"])
    # The write may have succeeded despite an unrecognizable response. The
    # Medhunt outbox will mark it indeterminate and will not create again.
    raise AwaitingReadback("Ceipal applicant creation outcome is unconfirmed.")


def _candidate_pass_url(configuration: dict | None = None) -> str:
    url = str(_configuration(configuration).get("candidate_pass_url") or "").strip()
    parsed = urlparse(url)
    if (parsed.scheme != "https" or parsed.hostname != "api.ceipal.com"
            or parsed.username or parsed.password or parsed.port
            or not parsed.path.startswith("/savecustomapplicant")):
        raise MedhuntCeipalError("Ceipal Candidate Pass URL is invalid.")
    return url


def _candidate_pass_email(candidate: dict, configuration: dict | None = None) -> str:
    real_email = next((value for value in _values(candidate.get("emails")) if _email_key(value)), "")
    if real_email:
        return real_email
    template = str(_configuration(configuration).get("phone_only_email") or "").strip()
    if not template:
        raise MedhuntCeipalError("CEIPAL_PHONE_ONLY_EMAIL is required for phone-only uploads.")
    if template.count("{candidate_id}") != 1:
        raise MedhuntCeipalError(
            "CEIPAL_PHONE_ONLY_EMAIL must contain {candidate_id}; a shared email overwrites Ceipal applicants."
        )
    candidate_id = str(candidate.get("candidate_id") or "").strip()
    if not candidate_id:
        raise MedhuntCeipalError("Candidate ID is required for a unique Ceipal placeholder email.")
    digest = hashlib.sha256(candidate_id.encode()).hexdigest()[:20]
    template = template.replace("{candidate_id}", digest)
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", template):
        raise MedhuntCeipalError("CEIPAL_PHONE_ONLY_EMAIL must be a valid email or template.")
    return template


def _pass_directory(api_key: str, kind: str) -> dict[str, int]:
    """Return only unambiguous source names or active recruiter emails for this tenant."""
    cache_key = (hashlib.sha256(api_key.encode()).hexdigest(), kind)
    cached = _PASS_LISTS.get(cache_key)
    if cached and cached[0] > time.monotonic():
        return cached[1]

    # Candidate Pass embeds the key in the URL. Use a fixed host and avoid
    # automatic redirects and HTTP client request-URL logging.
    matches: dict[str, set[int]] = {}
    try:
        with closing(HTTPSConnection("api.ceipal.com", timeout=5)) as connection:
            connection.request("GET", f"/{api_key}/{kind}/")
            response = connection.getresponse()
            if response.status == 429:
                _rate_limited(response.getheader("Retry-After", ""))
            if response.status != 200:
                raise ValueError("Lookup unavailable")
            rows = json.loads(response.read())
        if not isinstance(rows, list):
            raise ValueError("Invalid directory")
        for row in rows:
            if not isinstance(row, dict):
                continue
            if kind == "users" and str(row.get("status")).strip().casefold() != "active":
                continue
            field = "email_id" if kind == "users" else "name"
            name = str(row.get(field) or "").strip().casefold()
            raw_id = str(row.get("id") or "")
            if name and raw_id.isdecimal() and int(raw_id) > 0:
                matches.setdefault(name, set()).add(int(raw_id))
    except (HTTPException, OSError, ValueError):
        raise RetrySearch(f"CEIPAL {kind} directory temporarily unavailable.") from None
    unique = {name: next(iter(ids)) for name, ids in matches.items() if len(ids) == 1}
    _PASS_LISTS[cache_key] = (time.monotonic() + 300, unique)
    return unique


def _active_owner_ids(client: httpx.Client, token: str, configuration: dict | None) -> dict[str, str]:
    """Only cache a complete account directory. Preserve opaque IDs exactly."""
    key = hashlib.sha256(token.encode()).hexdigest()
    now = time.monotonic()
    for expired in [k for k, (until, _) in _OWNER_IDS.items() if until <= now]:
        del _OWNER_IDS[expired]
    if key in _OWNER_IDS:
        return _OWNER_IDS[key][1]

    url = _api_url("getUsersList", configuration)
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    matches: dict[str, set[str]] = {}
    seen = set()
    for page in range(1, _MAX_PAGES + 1):
        response = client.get(url, headers=headers, params={"page": page})
        _check_limit(response)
        if response.status_code in {408, 500, 502, 503, 504}:
            raise RetrySearch("CEIPAL recruiter directory temporarily unavailable.")
        if response.status_code != 200:
            raise MedhuntCeipalError(f"CEIPAL recruiter lookup failed (HTTP {response.status_code}).")
        try:
            body = response.json()
            if not isinstance(body, dict) or not isinstance(body.get("results"), list):
                raise ValueError
            rows, meta = _records(body)
            total = int(meta["count"])
            if int(meta.get("page_number", page)) != page or (not rows and total):
                raise ValueError
            for row in rows:
                uid = row.get("id")
                if not isinstance(uid, str) or not uid.strip() or uid.isdecimal() or uid in seen:
                    raise ValueError
                seen.add(uid)
                if str(row.get("status")).strip().casefold() == "active":
                    email = str(row.get("email_id") or "").strip().casefold()
                    if email:
                        matches.setdefault(email, set()).add(uid)
            if not meta.get("next"):
                if len(seen) != total or int(meta.get("num_pages") or page) > page:
                    raise ValueError
                break
        except (ValueError, TypeError, KeyError) as exc:
            raise RetrySearch("CEIPAL returned an incomplete recruiter directory.") from exc
    else:
        raise RetrySearch("CEIPAL recruiter directory exceeded its page limit.")

    owners = {email: next(iter(ids)) for email, ids in matches.items() if len(ids) == 1}
    _OWNER_IDS[key] = (time.monotonic() + 300, owners)
    return owners


def _pass_attribution(client, token, candidate, configuration) -> tuple[dict[str, int | str], str]:
    """Return Candidate Pass fields and the corresponding v2 owner for readback."""
    recruiter = str(candidate.get("recruiter_email") or "").strip().casefold()
    if not recruiter and not candidate.get("user_id"):
        return {}, ""  # Legacy direct calls have no submitting Halo user.
    values = _configuration(configuration)
    if str(values.get("base_url") or "").rstrip("/").casefold() != "https://api.ceipal.com":
        raise MedhuntCeipalError("Check the CEIPAL account before assigning ownership.")
    if recruiter == "austin.carter@radixsol.com":
        recruiter = "aushtin.carter@radixsol.com"
    owner = _active_owner_ids(client, token, configuration).get(recruiter)
    if not owner:
        raise MedhuntCeipalError("No unique active CEIPAL account matches the submitting recruiter.")
    api_key = str(values.get("api_key") or "").strip()
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", api_key):
        raise MedhuntCeipalError("Check the CEIPAL API key before assigning ownership.")
    pass_id = _pass_directory(api_key, "users").get(recruiter)
    if not pass_id:
        raise MedhuntCeipalError("No unique active Candidate Pass user matches the submitting recruiter.")
    source = _pass_directory(api_key, "sources").get("medhunt")
    if not source:
        raise MedhuntCeipalError("No unique Medhunt source found in CEIPAL.")
    # A JSON number silently leaves ownership blank. Only the owner ID needs quoting.
    return {"ownership": str(pass_id), "source": source}, owner


def _create_candidate_pass_applicant(client: httpx.Client, token: str, candidate: dict,
                                     configuration: dict | None = None, *, progress=None) -> str:
    name_parts = " ".join(str(candidate.get("name") or "").split()).split()
    if not name_parts:
        raise MedhuntCeipalError("Candidate name is required by Ceipal.")
    phone = next((value for value in _values(candidate.get("wireless_phones")) if _phone_key(value)), "")
    if not phone:
        phone = next((value for value in _values(candidate.get("phones")) if _phone_key(value)), "")
    email = _candidate_pass_email(candidate, configuration)
    location = str(candidate.get("location") or "").split(",", 1)
    state = location[1].strip() if len(location) > 1 else ""
    country_id, state_id = (
        _location_ids(client, token, state, configuration) if state else ("", "")
    )
    payload = {
        "first_name": name_parts[0],
        "last_name": name_parts[-1] if len(name_parts) > 1 else "",
        "email_address": email,
        "mobile_number": phone,
        "city": location[0].strip() if location else "",
    }
    # Candidate Pass requires numeric Ceipal IDs, not US abbreviations.
    if country_id:
        payload["country"] = int(country_id)
    if state_id:
        payload["state"] = int(state_id)
    validated_resume = _validated_resume(candidate)
    if validated_resume:
        filename, resume = validated_resume
        payload["filename"] = filename
        payload["resume_content"] = base64.b64encode(resume).decode("ascii")

    # This custom endpoint can commit a candidate before its response arrives.
    # Confirm by a real contact after every response, including a timeout.
    url = _candidate_pass_url(configuration)
    fields, expected_owner = _pass_attribution(client, token, candidate, configuration)
    payload.update(fields)
    if progress:
        progress.before_write(owner=expected_owner)
    response = None
    try:
        response = client.post(
            url, json=[payload],
            headers={"Authorization": f"Bearer {token}"}, timeout=75.0,
        )
    except httpx.RequestError:
        pass
    if response is not None:
        _check_limit(response)
    for attempt in range(1 if progress else 3):
        if attempt:
            time.sleep(2)
        existing = _confirm_submission(client, token, candidate, configuration, progress)
        if existing and existing.get("applicant_id"):
            return str(existing["applicant_id"])
    if response is not None and response.is_error:
        raise _creation_failure(response)
    raise AwaitingReadback("Ceipal Candidate Pass outcome is unconfirmed; check before retrying.")


def _confirm_submission(client, token, candidate, configuration, progress):
    # Candidate Pass writes one email and one primary phone. Checking unrelated
    # contacts here can misattribute a different applicant to this submission.
    email = next((v for v in _values(candidate.get("emails")) if _email_key(v)), "")
    phones = _values(candidate.get("wireless_phones")) + _values(candidate.get("phones"))
    phone = next((v for v in phones if _phone_key(v)), "")
    lookup = {"emails": [email]} if email else {"phones": [phone]}
    return _find_existing_applicant(client, token, lookup, configuration, progress=progress)


def upload_candidate(candidate: dict, configuration: dict | None = None, *, progress=None) -> dict:
    """Check exact contact filters, then create only when no match exists."""
    if not _configured(configuration):
        raise MedhuntCeipalError("Ceipal applicant integration is not configured.")
    with httpx.Client(timeout=45.0) as client, _LOCK:
        token = _token(client, configuration)
        if progress and progress.submitted:
            existing = _confirm_submission(client, token, candidate, configuration, progress)
            if not existing or not existing.get("applicant_id"):
                raise AwaitingReadback("Ceipal submission is awaiting confirmation.")
            applicant_id = existing["applicant_id"]
        else:
            existing = _find_existing_applicant(client, token, candidate, configuration, progress=progress)
            if existing:
                return existing
            use_pass = str(_configuration(configuration).get("candidate_pass_url") or "").strip()
            create = _create_candidate_pass_applicant if use_pass else _create_applicant
            applicant_id = create(client, token, candidate, configuration, progress=progress)
        return {
            "state": "uploaded_to_ceipal",
            "blocked": False,
            "checked": True,
            "applicant_id": applicant_id,
            "resume_submitted": bool(candidate.get("resume_content_base64")),
        }


def check_and_create(candidate: dict, configuration: dict | None = None) -> dict:
    """Backward-compatible name for duplicate-checked upload."""
    return upload_candidate(candidate, configuration)
