"""Durable, per-account CEIPAL duplicate checks and read-only recovery."""
import asyncio
import hashlib
import hmac
import json
import logging
import time
import threading
from contextlib import nullcontext
from datetime import timedelta

import httpx
from fastapi import HTTPException
from sqlalchemy import exists, select, text
from sqlalchemy.orm import aliased

from ..config import settings
from ..database import SessionLocal, utcnow
from ..models import AuditLog, CeipalDelivery, User
from . import ats_connections, medhunt_ceipal as ceipal
from .zoom_oauth import decrypt, encrypt

logger = logging.getLogger("halo.ceipal")
MAX_RETRIES = 6
_SQLITE_LOCK = threading.Lock()


def _configuration(db, user_id):
    resolved = ats_connections.for_user(db, user_id, "ceipal", connected_only=False)
    if resolved and resolved[1].status != "connected":
        raise ceipal.MedhuntCeipalError("This organization's CEIPAL connection is disconnected.")
    return ats_connections.settings(resolved[1]) if resolved else None


def enqueue(db, candidate):
    configuration = _configuration(db, candidate["user_id"])
    account = ceipal.account_key(configuration)
    body = json.dumps(candidate, sort_keys=True)
    key = hashlib.sha256((account + body).encode()).hexdigest()
    # Serialize insertion order as well as duplicate requests across web workers.
    if db.get_bind().dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(:key)"),
                   {"key": int.from_bytes(bytes.fromhex(account[:16]), "big", signed=True)})
    previous = db.scalar(select(CeipalDelivery).where(CeipalDelivery.request_key == key))
    if previous:
        db.commit()
        return previous.log_id
    log = AuditLog(
        actor_user_id=candidate["user_id"], action="medhunt_ceipal_delivery",
        entity_type="medhunt_ceipal_delivery", entity_id=candidate["candidate_id"][:36] or None,
        meta={"candidate_id": candidate["candidate_id"], "candidate_name": candidate["name"],
              "location": candidate["location"], "state": "queued"},
    )
    db.add(log)
    db.flush()
    db.add(CeipalDelivery(account=account, request_key=key, log_id=log.log_id,
                          payload=encrypt(body), ready_at=utcnow()))
    db.commit()
    return log.log_id


class _ContinueLater(Exception):
    """Yield a long scan without charging a retry."""


def _contact_keys(account, candidate):
    """Durable comparison keys for a write that might not be searchable yet."""
    values = [("email", ceipal._email_key(v)) for v in ceipal._values(candidate.get("emails"))]
    values += [("phone", ceipal._phone_key(v)) for k in ("wireless_phones", "phones")
               for v in ceipal._values(candidate.get(k))]
    return sorted({hmac.digest(settings.jwt_secret.encode(), f"{account}:{kind}:{v}".encode(),
                               "sha256").hex() for kind, v in values if v})


class _HoldDuplicate(Exception):
    pass


def _guard_write(db, job, log, keys):
    # Writes in this account are serialized. Keep the guard even after a
    # confirmation ages out: an inconclusive search never permits a replay.
    previous = db.execute(select(AuditLog.entity_id, AuditLog.meta["write_keys"]).join(
        CeipalDelivery, CeipalDelivery.log_id == AuditLog.log_id
    ).where(CeipalDelivery.account == job.account, CeipalDelivery.submitted.is_(True),
            CeipalDelivery.id != job.id,
            (AuditLog.entity_id == log.entity_id) | (AuditLog.meta["write_keys"].as_string().is_not(None))))
    for candidate_id, prior in previous:
        if (log.entity_id and candidate_id == log.entity_id) or set(keys).intersection(prior or []):
            raise _HoldDuplicate()


class _Progress:
    def __init__(self, db, job, log, candidate):
        self.db = db
        self.job = job
        self.log = log
        self.keys = _contact_keys(job.account, candidate)
        self.deadline = time.monotonic() + 15

    @property
    def cursor(self):
        return self.job.cursor

    @property
    def submitted(self):
        return self.job.submitted

    def before_search(self, index):
        # A long list can cross multiple quota windows. Count consecutive
        # failures of the same filter, not the total over a progressing scan.
        if not self.job.submitted and index > self.job.cursor:
            self.job.failures = 0
        self.job.cursor = index
        if time.monotonic() >= self.deadline:
            raise _ContinueLater()
        time.sleep(settings.ceipal_search_interval_seconds)

    def search_complete(self):
        # A later confirmation must start at the first format again. A
        # throttled, partially completed search keeps its failing index.
        if self.job.submitted:
            self.job.cursor = 0

    def before_write(self, *, owner: str = ""):
        # Commit the point of no return BEFORE the network call. A crashed
        # worker leaves a verification job, never a second create attempt.
        if self.job.submitted:
            raise _HoldDuplicate()
        _guard_write(self.db, self.job, self.log, self.keys)
        self.log.meta = {**self.log.meta, "write_keys": self.keys}
        self.job.submitted = True
        self.job.cursor = 0
        self.job.failures = 0
        self.job.ready_at = utcnow() + timedelta(minutes=3)
        self.log.meta = {**self.log.meta, "state": "verifying", "error": "", "rate_limited": False}
        if owner:
            # Keep the recruiter's v2 ID hash for readback across restarts or account edits.
            self.log.meta["expected_owner_hash"] = hashlib.sha256(owner.encode()).hexdigest()
        self.db.commit()
        self.db.refresh(self.job, with_for_update=True)
        self.deadline = time.monotonic() + 15

    def verify_owner(self, match, ownership):
        expected = self.log.meta.get("expected_owner_hash")
        if not expected:
            return  # Older submissions and standard form uploads.
        if match["match_count"] != 1 or not match["applicant_id"]:
            raise ceipal.MedhuntCeipalError("Cannot confirm a unique CEIPAL applicant for ownership.")
        refs = [value.strip() for value in str(ownership or "").split(",") if value.strip()]
        if any(hashlib.sha256(ref.encode()).hexdigest() == expected for ref in refs):
            self.log.meta = {**self.log.meta, "ownership_verified": True}
            return
        self.log.meta = {**self.log.meta, "applicant_id": match["applicant_id"], "ownership_verified": False}
        if not refs and self.job.failures == 0:
            raise ceipal.AwaitingReadback("CEIPAL applicant found. Waiting for recruiter ownership.")
        reason = "does not match the submitting recruiter" if refs else "is blank"
        raise ceipal.MedhuntCeipalError(f"CEIPAL applicant found, but ownership {reason}. Check the existing record.")


def _finish(db, job, log, result):
    log.meta = {**log.meta, "error": "", **result}
    if result["state"] == "failed" and not job.submitted:
        # A corrected preflight may be attempted again.
        db.delete(job)
    else:
        job.ready_at = None
        job.payload = ""


def _retry(db, job, log, error):
    job.failures += 1
    if job.failures > MAX_RETRIES:
        state = "needs_review" if job.submitted else "failed"
        _finish(db, job, log, {"state": state, "error": str(error)[:240]})
        return
    delay = max(error.delay, min(300, 5 * 2 ** (job.failures - 1)))
    job.ready_at = utcnow() + timedelta(seconds=delay)
    log.meta = {**log.meta, "state": "verifying" if job.submitted else "retrying",
                "rate_limited": "HTTP 429" in str(error),
                "readback_wait": bool(job.submitted and isinstance(error, ceipal.AwaitingReadback)),
                "error": f"{error} Next check in {int(delay)} seconds."}


def process_once(db, log_id=None):
    # SQLite has no FOR UPDATE. Serialize its local dispatcher and request paths.
    with _SQLITE_LOCK if db.get_bind().dialect.name == "sqlite" else nullcontext():
        return _process_head(db, log_id)


def _process_head(db, log_id):
    # A committed, delayed verification can yield to independent work.
    # A rate limit, in-flight POST or interrupted preflight still blocks the account.
    older = aliased(CeipalDelivery)
    prior_log = aliased(AuditLog)
    now = utcnow()
    waiting = exists().where(prior_log.log_id == older.log_id,
                             prior_log.meta["readback_wait"].as_boolean().is_(True))
    cooling = aliased(CeipalDelivery)
    cooldown_log = aliased(AuditLog)
    query = select(CeipalDelivery).where(
        CeipalDelivery.ready_at <= now,
        ~exists().where(older.account == CeipalDelivery.account,
                        older.ready_at.is_not(None), older.id < CeipalDelivery.id,
                        ~((older.ready_at > now) & older.submitted.is_(True) &
                          waiting)),
        ~exists().where(cooling.account == CeipalDelivery.account, cooling.ready_at > now,
                        cooldown_log.log_id == cooling.log_id,
                        cooldown_log.meta["rate_limited"].as_boolean().is_(True)),
    )
    if log_id:
        query = query.where(CeipalDelivery.log_id == log_id)
    job = db.scalar(
        query.order_by(CeipalDelivery.id).limit(1)
        .execution_options(populate_existing=True).with_for_update(skip_locked=True)
    )
    if job and db.get_bind().dialect.name == "postgresql":
        # A verification can become due while the next preflight is running.
        if not db.scalar(text("SELECT pg_try_advisory_xact_lock(hashtext(:name))"),
                         {"name": "halo-ceipal-search:" + job.account}):
            db.rollback()
            return False
    if not job:
        db.rollback()
        return False
    log = db.get(AuditLog, job.log_id, populate_existing=True)
    try:
        candidate = json.loads(decrypt(job.payload))
        user = db.get(User, candidate["user_id"], populate_existing=True)
        if not user or user.deleted_at or not user.medhunt_ceipal_enabled:
            raise ceipal.MedhuntCeipalError("CEIPAL access is no longer active.")
        config = _configuration(db, user.user_id)
        if ceipal.account_key(config) != job.account:
            raise ceipal.MedhuntCeipalError("CEIPAL account changed. Check the original connection.")
        # Resolve the submitting recruiter from Halo, never from applicant contact fields.
        candidate["recruiter_email"] = user.email
        ceipal.acquire_duplicate_locks(db, candidate, config)
        progress = _Progress(db, job, log, candidate)
        if job.submitted and "write_keys" not in log.meta:
            log.meta = {**log.meta, "write_keys": progress.keys}
        result = ceipal.upload_candidate(candidate, config, progress=progress)
        _finish(db, job, log, result)
    except _HoldDuplicate:
        _finish(db, job, log, {"state": "needs_review",
                               "error": "A prior submission shares this candidate or contact. No new write."})
    except _ContinueLater:
        job.ready_at = utcnow()
    except ceipal.RetrySearch as exc:
        _retry(db, job, log, exc)
    except httpx.RequestError:
        _retry(db, job, log, ceipal.RetrySearch("CEIPAL connection interrupted."))
    except (ceipal.MedhuntCeipalError, HTTPException) as exc:
        message = str(exc) if isinstance(exc, ceipal.MedhuntCeipalError) else "Check CEIPAL connection settings."
        _finish(db, job, log, {"state": "needs_review" if job.submitted else "failed",
                               "error": message[:240]})
    except Exception as exc:
        logger.error("CEIPAL delivery %s failed (%s)", job.id, type(exc).__name__)
        _finish(db, job, log, {"state": "needs_review" if job.submitted else "failed",
                               "error": "CEIPAL processing failed. Check the delivery log."})
    db.commit()
    return True


def deliver(db, candidate, *, asynchronous=False):
    """Keep the synchronous response for ordinary calls. Queued work survives disconnects."""
    deadline = time.monotonic() + 85
    try:
        log_id = enqueue(db, candidate)
    except ceipal.MedhuntCeipalError as exc:
        raise HTTPException(503, str(exc)) from exc
    if asynchronous:
        # Medhunt polls the receipt separately. No worker is held for 85 seconds.
        return {"state": "queued", "checked": False, "delivery_id": log_id}
    process_once(db, log_id)
    while True:
        meta = db.scalar(select(AuditLog.meta).where(AuditLog.log_id == log_id))
        db.rollback()
        state = meta["state"]
        if state in {"failed", "needs_review"}:
            raise HTTPException(503, meta["error"])
        if state in {"uploaded_to_ceipal", "already_in_ceipal"}:
            return {key: meta[key] for key in (
                "state", "applicant_id", "checked", "blocked", "resume_submitted",
                "matched_by", "match_count", "status",
            ) if key in meta}
        if time.monotonic() >= deadline:
            return {"state": state, "checked": False, "delivery_id": log_id}
        time.sleep(1)


def _work():
    with SessionLocal() as db:
        return process_once(db)


async def scheduler():
    while True:
        try:
            if await asyncio.to_thread(_work):
                continue
        except Exception:
            logger.exception("CEIPAL dispatcher unavailable")
        await asyncio.sleep(2)
