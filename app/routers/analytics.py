"""Recruiter analytics: recruitment funnel + conversation/CRM table.

Backs the analytics view in healthboard-chat-platform.html.
"""
from __future__ import annotations

from collections import Counter
from datetime import date, datetime, timedelta, timezone
import threading
import time
import logging

from fastapi import APIRouter, HTTPException, Query
from sqlalchemy import func, or_, select, text

from ..deps import CurrentUser, DbSession
from ..models import (
    Application,
    AnalyticsMarketSnapshot,
    AuditLog,
    CreditAccount,
    ContactLookupJob,
    Employer,
    EmployerMember,
    JobPosting,
    Message,
    MessageThread,
    Offer,
    OrganizationTeam,
    OrganizationTeamMember,
    Profile,
    ProviderDirectoryContactLookupJob,
    User,
)
from ..models.enums import ApplicationStatus, JobStatus, OfferStatus
from ..database import SessionLocal, utcnow
from ..services import org_roles, team_access

router = APIRouter(prefix="/api/analytics", tags=["analytics"])
_MARKET_SNAPSHOT_TTL = timedelta(hours=1)
_MARKET_REFRESH_LOCK = threading.Lock()
_MARKET_REFRESH_RETRY_AT = 0.0
logger = logging.getLogger(__name__)


def _medhunt_visible_members(user, db, employer_id=None):
    member_ids = [user.user_id]
    scope = "personal"
    employer = None
    if employer_id:
        employer = db.get(Employer, employer_id)
        if not employer or org_roles.role_of(db, employer, user) is None:
            raise HTTPException(status_code=403, detail="Not a member of this organisation")
    else:
        employer_ids = _employer_ids_for(db, user)
        if employer_ids:
            employer = db.get(Employer, employer_ids[0])
    if employer:
        role = org_roles.role_of(db, employer, user)
        if org_roles.can(role, "analytics"):
            member_ids = sorted(team_access.scoped_member_ids(db, employer, user))
            scope = "team" if role == "manager" else "organization"
    return member_ids, scope, employer


def _employer_ids_for(db: DbSession, user: CurrentUser) -> list[str]:
    owned = db.scalars(
        select(Employer.employer_id).where(Employer.owner_user_id == user.user_id)
    ).all()
    member = db.scalars(
        select(EmployerMember.employer_id).where(EmployerMember.user_id == user.user_id)
    ).all()
    return list({*owned, *member})


@router.get("/website-contact-lookups")
def website_contact_lookups(
    user: CurrentUser,
    db: DbSession,
    employer_id: str,
    days: int = 30,
    member_id: str | None = None,
    outcome: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    page: int = 1,
    page_size: int = 50,
):
    """Organization-scoped website Find Contact history for owners and admins."""
    employer = db.get(Employer, employer_id)
    if not employer or org_roles.role_of(db, employer, user) not in {"owner", "admin"}:
        raise HTTPException(status_code=403, detail="Only organization owners and admins can view this report")
    if days < 1 or days > 365 or page < 1 or page_size < 1 or page_size > 100:
        raise HTTPException(status_code=422, detail="Invalid report period or page")
    if date_from and date_to and (date_from > date_to or (date_to - date_from).days > 366):
        raise HTTPException(status_code=422, detail="Choose a date range of at most 366 days")
    if outcome and outcome not in {"found", "not_found", "failed", "queued", "processing"}:
        raise HTTPException(status_code=422, detail="Invalid lookup result")

    member_ids = team_access.organization_member_ids(db, employer)
    member_ids.update(db.scalars(select(ContactLookupJob.requester_user_id).where(
        ContactLookupJob.employer_id == employer_id)).all())
    member_ids.update(db.scalars(select(ProviderDirectoryContactLookupJob.requester_user_id).where(
        ProviderDirectoryContactLookupJob.employer_id == employer_id)).all())
    if member_id and member_id not in member_ids:
        raise HTTPException(status_code=403, detail="Not a member of this organization")
    since = (datetime.combine(date_from, datetime.min.time(), timezone.utc)
             if date_from else datetime.combine(date_to - timedelta(days=days - 1),
                                                datetime.min.time(), timezone.utc)
             if date_to else utcnow() - timedelta(days=days))
    until = (datetime.combine(date_to + timedelta(days=1), datetime.min.time(), timezone.utc)
             if date_to else None)
    jobs = []
    for model in (ContactLookupJob, ProviderDirectoryContactLookupJob):
        conditions = [model.employer_id == employer_id, model.created_at >= since]
        if until:
            conditions.append(model.created_at < until)
        if member_id:
            conditions.append(model.requester_user_id == member_id)
        jobs.extend(db.scalars(select(model).where(*conditions)).all())
    jobs.sort(key=lambda job: (job.created_at, job.job_id), reverse=True)

    def result(job) -> str:
        if job.status == "completed":
            return "found" if job.found else "not_found"
        return job.status

    if outcome:
        jobs = [job for job in jobs if result(job) == outcome]
    users = {u.user_id: u for u in db.scalars(select(User).where(User.user_id.in_(member_ids)))}
    profiles = {p.user_id: p for p in db.scalars(
        select(Profile).where(Profile.user_id.in_(member_ids)))}
    options = [{"user_id": uid,
                "name": (f"{profiles[uid].first_name or ''} {profiles[uid].last_name or ''}".strip()
                         if uid in profiles else None),
                "email": users[uid].email if uid in users else None}
               for uid in member_ids]
    options.sort(key=lambda row: (row["name"] or row["email"] or "").casefold())
    counts = Counter(result(job) for job in jobs)
    daily: dict[str, dict] = {}
    by_member: dict[str, dict] = {}
    for job in jobs:
        status = result(job)
        day = job.created_at.date().isoformat()
        day_row = daily.setdefault(day, {"date": day, "lookups": 0, "found": 0,
                                         "not_found": 0, "failed": 0})
        day_row["lookups"] += 1
        if status in day_row:
            day_row[status] += 1
        member = by_member.setdefault(job.requester_user_id, {
            "user_id": job.requester_user_id,
            "email": users[job.requester_user_id].email if job.requester_user_id in users else None,
            "lookups": 0, "found": 0, "not_found": 0, "failed": 0,
        })
        member["lookups"] += 1
        if status in member:
            member[status] += 1
    page_jobs = jobs[(page - 1) * page_size:page * page_size]
    candidate_ids = {job.profile_id for job in page_jobs if isinstance(job, ContactLookupJob)}
    candidates = {p.profile_id: " ".join(filter(None, (p.first_name, p.last_name)))
                  for p in db.scalars(select(Profile).where(Profile.profile_id.in_(candidate_ids)))}
    return {
        "organization": {"employer_id": employer_id, "org_name": employer.org_name},
        "member_options": options,
        "summary": {"lookups": len(jobs), "found": counts["found"],
                    "not_found": counts["not_found"], "failed": counts["failed"],
                    "waiting": counts["queued"] + counts["processing"],
                    "credits_charged": sum(job.credits_charged or 0 for job in jobs)},
        "daily": [daily[day] for day in sorted(daily, reverse=True)],
        "members": sorted(by_member.values(), key=lambda row: (-row["lookups"], row["email"] or "")),
        "activity_total": len(jobs), "activity_page": page, "activity_page_size": page_size,
        "activity": [{"job_id": job.job_id,
                      "member_email": users[job.requester_user_id].email
                      if job.requester_user_id in users else "Former member",
                      "candidate_name": (candidates.get(job.profile_id) or "Candidate")
                      if isinstance(job, ContactLookupJob) else job.lookup_name,
                      "profile_id": job.profile_id if isinstance(job, ContactLookupJob) else None,
                      "npi": job.npi if isinstance(job, ProviderDirectoryContactLookupJob) else None,
                      "directory": "NPI directory" if isinstance(job, ProviderDirectoryContactLookupJob)
                      else "MedHunt profiles", "outcome": result(job),
                      "source": job.source, "detail": job.detail,
                      "credits_charged": job.credits_charged or 0,
                      "created_at": job.created_at, "updated_at": job.updated_at}
                     for job in page_jobs],
    }


@router.get("/medhunt")
def medhunt_extension_activity(
    user: CurrentUser,
    db: DbSession,
    days: int = Query(30, ge=1, le=365),
    employer_id: str | None = None,
    team_id: str | None = None,
    member_id: str | None = None,
    source: str | None = None,
    platform: str | None = None,
    provider: str | None = None,
    outcome: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    page: int = 1,
    page_size: int = 50,
):
    """Detailed MedHunt extension usage, scoped to the current organization.

    Owners, admins and managers can see their whole team. Regular members see
    only their own events. Returning raw event rows as well as aggregates makes
    the analytics page useful for both daily oversight and source attribution.
    """
    from .extension import MEDHUNT_ATTEMPT_ACTION, MEDHUNT_ENRICHED_ACTION

    member_ids, scope, employer = _medhunt_visible_members(user, db, employer_id)
    team_options: list[dict] = []
    selected_team = None
    if employer and scope in {"organization", "team"}:
        role = org_roles.role_of(db, employer, user)
        allowed_team_ids = (
            team_access.managed_team_ids(db, employer, user)
            if role == "manager"
            else team_access.accessible_team_ids(db, employer, user)
        )
        if allowed_team_ids:
            teams = db.scalars(select(OrganizationTeam).where(
                OrganizationTeam.employer_id == employer.employer_id,
                OrganizationTeam.team_id.in_(allowed_team_ids),
                OrganizationTeam.status == "active",
            ).order_by(OrganizationTeam.name, OrganizationTeam.team_id)).all()
            team_options = [{"team_id": t.team_id, "name": t.name} for t in teams]
        if team_id:
            selected_team = next((t for t in team_options if t["team_id"] == team_id), None)
            if selected_team is None:
                raise HTTPException(status_code=403,
                                    detail="That team is not available in this organization")
            selected_members = set(db.scalars(select(OrganizationTeamMember.user_id).where(
                OrganizationTeamMember.team_id == team_id,
                OrganizationTeamMember.status == "active",
            )).all())
            member_ids = sorted(set(member_ids).intersection(selected_members))
    elif team_id:
        raise HTTPException(status_code=403,
                            detail="Team analytics requires organization analytics access")

    since = (datetime.combine(date_from, datetime.min.time(), timezone.utc)
             if date_from else
             datetime.combine(date_to - timedelta(days=days - 1), datetime.min.time(), timezone.utc)
             if date_to else utcnow() - timedelta(days=days))
    until = (datetime.combine(date_to + timedelta(days=1), datetime.min.time(), timezone.utc)
             if date_to else None)
    if date_from and date_to and date_from > date_to:
        raise HTTPException(status_code=422, detail="Start date must be on or before end date")
    if date_from and date_to and (date_to - date_from).days > 366:
        raise HTTPException(status_code=422, detail="Choose a date range of at most 366 days")
    event_window = [AuditLog.created_at >= since]
    if until:
        event_window.append(AuditLog.created_at < until)
    events = db.scalars(
        select(AuditLog).where(
            AuditLog.actor_user_id.in_(member_ids),
            AuditLog.action.in_((MEDHUNT_ENRICHED_ACTION, MEDHUNT_ATTEMPT_ACTION)),
            *event_window,
        ).order_by(AuditLog.created_at.desc())
    ).all()
    sms_events = db.scalars(
        select(AuditLog).where(
            AuditLog.actor_user_id.in_(member_ids),
            AuditLog.action.in_((
                "medhunt_sms_received", "medhunt_sms_sent",
                "medhunt_conversation_assigned",
            )),
            *event_window,
        ).order_by(AuditLog.created_at.desc())
    ).all()

    # Keep filter choices from the full authorized window. A selected filter
    # should not make the other choices disappear from the controls.
    available_platforms = sorted({
        str((event.meta or {}).get("platform") or
            (event.meta or {}).get("source") or "Unknown").strip() or "Unknown"
        for event in events
    }, key=str.casefold)
    available_providers = sorted({
        str((event.meta or {}).get("provider") or "Unknown").strip() or "Unknown"
        for event in events
    }, key=str.casefold)
    if member_id and member_id not in member_ids:
        raise HTTPException(status_code=403, detail="Not a member of this organisation")
    if outcome and outcome not in {"success", "not_found", "failed", "enriched", "attempted"}:
        raise HTTPException(status_code=422, detail="Invalid outcome")
    if page < 1 or page_size < 1 or page_size > 100:
        raise HTTPException(status_code=422, detail="Invalid activity page")
    if member_id:
        events = [event for event in events if event.actor_user_id == member_id]
        sms_events = [event for event in sms_events if event.actor_user_id == member_id]
    selected_platform = platform or source
    if selected_platform:
        events = [event for event in events if (
            str((event.meta or {}).get("platform") or
                (event.meta or {}).get("source") or "Unknown").strip() or "Unknown"
        ).casefold() == selected_platform.casefold()]
    if provider:
        events = [event for event in events if (
            str((event.meta or {}).get("provider") or "Unknown").strip() or "Unknown"
        ).casefold() == provider.casefold()]
    def lookup_outcome(event: AuditLog) -> str:
        if event.action == MEDHUNT_ENRICHED_ACTION:
            return "success"
        status = str((event.meta or {}).get("status") or "").strip().casefold()
        status = status.replace("-", "_").replace(" ", "_")
        if status in {"not_found", "no_match"}:
            return "not_found"
        # An incomplete or unrecognized attempt has no confirmed no-match result.
        # Count it as failed so every recorded lookup has exactly one outcome.
        return "failed"

    if outcome:
        if outcome in {"enriched", "attempted"}:
            action = MEDHUNT_ENRICHED_ACTION if outcome == "enriched" else MEDHUNT_ATTEMPT_ACTION
            events = [event for event in events if event.action == action]
        else:
            events = [event for event in events if lookup_outcome(event) == outcome]

    users = {u.user_id: u for u in db.scalars(
        select(User).where(User.user_id.in_(member_ids))
    )}
    profiles = {p.user_id: p for p in db.scalars(
        select(Profile).where(Profile.user_id.in_(member_ids))
    )}
    member_options = [{
        "user_id": uid,
        "name": (f"{profiles[uid].first_name} {profiles[uid].last_name}".strip()
                 if uid in profiles else None),
        "email": users[uid].email if uid in users else None,
    } for uid in member_ids]
    member_options.sort(key=lambda row: (row["name"] or row["email"] or "").casefold())
    per_member: dict[str, dict] = {}
    source_counts: Counter[str] = Counter()
    source_checks: Counter[str] = Counter()
    source_not_found: Counter[str] = Counter()
    source_failed: Counter[str] = Counter()
    by_provider = {}
    outcome_counts: Counter[str] = Counter()
    enriched_candidates: set[str] = set()
    daily: dict[str, dict] = {}

    for uid in member_ids:
        account = users.get(uid)
        profile = profiles.get(uid)
        name = (f"{profile.first_name} {profile.last_name}".strip() if profile else None)
        per_member[uid] = {
            "user_id": uid,
            "name": name,
            "email": account.email if account else None,
            "checks": 0,
            "enriched": 0,
            "not_found": 0,
            "failed": 0,
            "candidates_enriched": set(),
            "last_used_at": None,
        }

    activity = []
    for event in events:
        meta = event.meta or {}
        uid = event.actor_user_id
        row = per_member.get(uid)
        if row is None:
            continue
        event_source = str(meta.get("platform") or meta.get("source") or "Unknown").strip() or "Unknown"
        candidate_id = str(meta.get("candidate_id") or "").strip()
        result = lookup_outcome(event)
        enriched = result == "success"
        failed = result == "failed"
        row["checks"] += 1
        outcome_counts[result] += 1
        if result != "success":
            row[result] += 1
        source_checks[event_source] += 1
        if row["last_used_at"] is None:
            row["last_used_at"] = event.created_at
        if enriched:
            row["enriched"] += 1
            source_counts[event_source] += 1
            if candidate_id:
                row["candidates_enriched"].add(candidate_id)
                enriched_candidates.add(candidate_id)
        elif result == "not_found":
            source_not_found[event_source] += 1
        else:
            source_failed[event_source] += 1
        day = event.created_at.date().isoformat()
        daily_row = daily.setdefault(day, {
            "date": day, "checks": 0, "enrichments": 0,
            "not_found": 0, "failed": 0,
            "users": set(), "candidates_enriched": set(),
        })
        # Count the final outcome only, including a fallback that used two providers.
        route = str(meta.get("provider") or "Unknown").strip() or "Unknown"
        split = by_provider.setdefault((day, route), {
            "date": day, "provider": route, "checks": 0, "users": set(),
            "success": 0, "not_found": 0, "failed": 0,
            "candidates_enriched": set(),
        })
        split["users"].add(uid)
        split["checks"] += 1
        split[result] += 1
        if enriched and candidate_id:
            split["candidates_enriched"].add(candidate_id)
        daily_row["checks"] += 1
        if result != "success":
            daily_row[result] += 1
        daily_row["users"].add(uid)
        if enriched:
            daily_row["enrichments"] += 1
            if candidate_id:
                daily_row["candidates_enriched"].add(candidate_id)
        activity.append({
            "event_id": event.entity_id,
            "user_id": uid,
            "user_name": row["name"] or row["email"] or "Team member",
            "user_email": row["email"],
            "candidate_id": candidate_id or None,
            "run_id": meta.get("run_id") or None,
            "source": event_source,
            "platform": event_source,
            "provider": meta.get("provider") or None,
            "status": meta.get("status") or ("success" if enriched else "attempted"),
            "outcome": result,
            "enriched": enriched,
            "failed": failed,
            "used_at": event.created_at,
        })

    members = []
    for row in per_member.values():
        candidate_ids = row.pop("candidates_enriched")
        row["candidates_enriched"] = len(candidate_ids)
        if row["checks"]:
            members.append(row)
    members.sort(key=lambda item: (item["last_used_at"] is not None,
                                   item["last_used_at"]), reverse=True)
    page_activity = activity[(page - 1) * page_size:page * page_size]
    candidate_ids = [row["candidate_id"] for row in page_activity if row["candidate_id"]]
    candidate_names = {profile.profile_id: f"{profile.first_name} {profile.last_name}".strip()
                       for profile in db.scalars(select(Profile).where(
                           Profile.profile_id.in_(candidate_ids)
                       ))} if candidate_ids else {}
    for row in page_activity:
        row["candidate_name"] = candidate_names.get(row["candidate_id"])
    return {
        "scope": scope,
        "organization": ({"employer_id": employer.employer_id, "org_name": employer.org_name}
                         if employer else None),
        "window_days": days,
        "filters": {"member_id": member_id, "team_id": team_id, "source": source,
                    "platform": selected_platform, "provider": provider,
                    "outcome": outcome,
                    "date_from": date_from.isoformat() if date_from else None,
                    "date_to": date_to.isoformat() if date_to else None},
        "source_options": available_platforms,
        "platform_options": available_platforms,
        "provider_options": available_providers,
        "member_options": member_options,
        "team_options": team_options,
        "team": selected_team,
        "summary": {
            "users": len(members),
            "checks": len(events),
            "enrichments": outcome_counts["success"],
            "not_found": outcome_counts["not_found"],
            "failed": outcome_counts["failed"],
            "candidates_enriched": len(enriched_candidates),
            "sms_sent": sum(1 for event in sms_events if event.action == "medhunt_sms_sent"),
            "sms_replies": sum(1 for event in sms_events if event.action == "medhunt_sms_received"),
            "sms_assignments": sum(1 for event in sms_events if event.action == "medhunt_conversation_assigned"),
        },
        "members": members,
        "sources": [{
            "source": item, "checks": count,
            "enriched": source_counts[item],
            "not_found": source_not_found[item],
            "failed": source_failed[item],
        } for item, count in source_checks.most_common()],
        "daily": [{
            **row,
            "users": len(row["users"]),
            "candidates_enriched": len(row["candidates_enriched"]),
        } for _, row in sorted(daily.items(), reverse=True)],
        "provider_daily": [
            {**entry, "users": len(entry["users"]),
             "candidates_enriched": len(entry["candidates_enriched"])}
            for _, entry in sorted(by_provider.items(), reverse=True)
        ],
        "activity_total": len(activity),
        "activity_page": page,
        "activity_page_size": page_size,
        "activity": page_activity,
        "sms_activity": [{
            "event_id": event.entity_id,
            "user_id": event.actor_user_id,
            "type": event.action.removeprefix("medhunt_"),
            "candidate_id": (event.meta or {}).get("candidate_id"),
            "candidate_name": (event.meta or {}).get("candidate_name"),
            "conversation_id": (event.meta or {}).get("conversation_id"),
            "used_at": event.created_at,
        } for event in sms_events[:100]],
    }


@router.get("/medhunt/events/{event_id}/response")
def medhunt_event_api_response(event_id: str, user: CurrentUser, db: DbSession,
                               employer_id: str | None = None):
    """Fetch the provider responses when a viewer opens an event."""
    from .extension import (MEDHUNT_ATTEMPT_ACTION, MEDHUNT_ENRICHED_ACTION,
                            _medhunt_request)

    member_ids, _, _ = _medhunt_visible_members(user, db, employer_id)
    event = db.scalar(select(AuditLog).where(
        AuditLog.entity_id == event_id,
        AuditLog.actor_user_id.in_(member_ids),
        AuditLog.action.in_((MEDHUNT_ENRICHED_ACTION, MEDHUNT_ATTEMPT_ACTION)),
    ))
    if not event:
        raise HTTPException(404, "Extension event not found")
    meta = event.meta or {}
    provider = str(meta.get("provider") or "").casefold()
    if provider not in {
        "quick_sourcer", "experimental_hub", "apify_truepeoplesearch", "apify_fallback",
    }:
        return {"available": False, "message": "No provider response is available for this event."}
    recorded_status = str(meta.get("status") or "").strip().lower().replace("-", "_")
    event_status = ("found" if event.action == MEDHUNT_ENRICHED_ACTION else
                    "not_found" if recorded_status in {"not_found", "no_match"} else
                    "failed")
    run_id = str(meta.get("run_id") or "")
    try:
        candidate_id = int(meta.get("candidate_id"))
    except (TypeError, ValueError):
        candidate_id = 0
    if not run_id or candidate_id <= 0:
        return {"available": False, "lookup_status": event_status,
                "message": "This event has no saved lookup reference."}
    try:
        payload = {
            "user_id": event.actor_user_id,
            "run_id": run_id,
            "candidate_id": candidate_id,
        }
        response = _medhunt_request("/internal/halo/lookup-response", payload, lookup_v2=provider != "quick_sourcer")
        if isinstance(response, dict) and not response.get("available"):
            return {**response, "lookup_status": response.get("lookup_status") or event_status}
        return response
    except HTTPException as exc:
        # The event is stored here, but the response body lives in MedHunt.
        # A failed lookup may have no saved body there. Keep that distinction
        # visible rather than turning the event into a generic modal error.
        message = ("MedHunt did not return a saved API response for this lookup (HTTP 404)."
                   if exc.status_code == 404 else
                   f"The saved API response could not be retrieved (MedHunt HTTP {exc.status_code}).")
        return {"available": False, "lookup_status": event_status,
                "upstream_status": exc.status_code, "message": message}


@router.get("/funnel")
def recruitment_funnel(user: CurrentUser, db: DbSession):
    """Counts of applications per ATS stage across the recruiter's jobs."""
    employer_ids = _employer_ids_for(db, user)
    if not employer_ids:
        return {"stages": {}, "total": 0}

    job_ids = db.scalars(
        select(JobPosting.job_id).where(JobPosting.employer_id.in_(employer_ids))
    ).all()
    stages = {}
    total = 0
    if job_ids:
        rows = db.execute(
            select(Application.status, func.count())
            .where(Application.job_id.in_(job_ids))
            .group_by(Application.status)
        ).all()
        for status_val, count in rows:
            name = status_val.value if hasattr(status_val, "value") else str(status_val)
            stages[name] = count
            total += count
    # Ensure every stage is represented.
    funnel = {s.value: stages.get(s.value, 0) for s in ApplicationStatus}
    return {"stages": funnel, "total": total}


@router.get("/kpis")
def kpis(user: CurrentUser, db: DbSession):
    """Top-line CRM KPIs for the recruiter dashboard."""
    employer_ids = _employer_ids_for(db, user)
    job_ids = (
        db.scalars(select(JobPosting.job_id).where(JobPosting.employer_id.in_(employer_ids))).all()
        if employer_ids else []
    )

    active_conversations = db.scalar(
        select(func.count()).select_from(MessageThread).where(
            (MessageThread.participant_a_id == user.user_id)
            | (MessageThread.participant_b_id == user.user_id)
        )
    ) or 0

    def _count_status(status_val):
        if not job_ids:
            return 0
        return db.scalar(
            select(func.count()).select_from(Application).where(
                Application.job_id.in_(job_ids), Application.status == status_val
            )
        ) or 0

    offers_out = db.scalar(
        select(func.count()).select_from(Offer).where(
            Offer.recruiter_user_id == user.user_id, Offer.status == OfferStatus.sent
        )
    ) or 0

    return {
        "active_conversations": active_conversations,
        "in_interview": _count_status(ApplicationStatus.interview),
        "offers_out": offers_out,
        "hired": _count_status(ApplicationStatus.hired),
        "rejected": _count_status(ApplicationStatus.rejected),
    }


@router.get("/conversations")
def conversation_table(user: CurrentUser, db: DbSession):
    """Per-thread CRM rows: counterpart, ATS stage, message counts, last activity."""
    threads = db.scalars(
        select(MessageThread).where(
            (MessageThread.participant_a_id == user.user_id)
            | (MessageThread.participant_b_id == user.user_id)
        ).order_by(MessageThread.last_message_at.desc().nullslast())
    ).all()

    rows = []
    for t in threads:
        other_id = (t.participant_b_id if t.participant_a_id == user.user_id
                    else t.participant_a_id)
        counterpart = db.scalar(select(Profile).where(Profile.user_id == other_id))
        # Friendly name when the other party has no candidate profile (e.g. a
        # recruiter): use their organisation name, else their email handle.
        if counterpart:
            other_name = f"{counterpart.first_name} {counterpart.last_name}"
        else:
            emp = db.scalar(select(Employer).where(Employer.owner_user_id == other_id))
            other_user = db.get(User, other_id)
            other_name = (emp.org_name if emp else
                          (other_user.email.split("@")[0].replace(".", " ").title()
                           if other_user else other_id))
        sent = db.scalar(
            select(func.count()).select_from(Message).where(
                Message.thread_id == t.thread_id, Message.sender_id == user.user_id
            )
        ) or 0
        received = db.scalar(
            select(func.count()).select_from(Message).where(
                Message.thread_id == t.thread_id, Message.recipient_id == user.user_id
            )
        ) or 0
        response_rate = round(received / sent, 2) if sent else 0.0
        rows.append({
            "thread_id": t.thread_id,
            "candidate": other_name,
            "ats_stage": t.ats_stage,
            "messages_sent": sent,
            "messages_received": received,
            "response_rate": response_rate,
            "last_message_at": t.last_message_at,
        })
    return {"conversations": rows, "total": len(rows)}


# --- Sourcing analytics ---------------------------------------------------
# The funnel above measures inbound applications, which a sourcing-led agency
# has none of. What a recruiter here actually does is reveal contacts, build
# pools, run match jobs and message people — so measure that instead.

def _dashboard_contact_count(db: DbSession, uid: str) -> int:
    """Count revealed records, ignoring repeat reveals and failed lookups."""
    from sqlalchemy import literal, union
    from ..models import RecoveredDataContactLookupJob
    from .profiles import RELEASE_ACTION

    def releases(action, prefix):
        return select((literal(prefix) + AuditLog.entity_id).label("key")).where(
            AuditLog.actor_user_id == uid, AuditLog.action == action,
            AuditLog.entity_id.is_not(None))

    data = RecoveredDataContactLookupJob
    directory = ProviderDirectoryContactLookupJob
    records = union(
        releases(RELEASE_ACTION, "provider:"),
        releases("extension_contact_released", "extension:"),
        releases("recovered_data_contact_released", "profile:"),
        select(data.source_record_key).where(
            data.requester_user_id == uid, data.status == "completed", data.found.is_(True)),
        select(literal("npi:") + directory.npi).where(
            directory.requester_user_id == uid, directory.status == "completed",
            directory.found.is_(True)),
    ).subquery()
    return db.scalar(select(func.count()).select_from(records)) or 0


@router.get("/recruiter-dashboard")
def recruiter_dashboard(user: CurrentUser, db: DbSession):
    """Personal shortlist totals and four recent pool updates without résumé or contact data."""
    from ..models import TalentPool, TalentPoolMember as Member
    from ..models.enums import UserRole
    from .profiles import _masked_name, _released_profile_ids

    if user.role not in (UserRole.recruiter, UserRole.employer, UserRole.admin):
        raise HTTPException(status_code=403, detail="Recruiter access required")

    uid = user.user_id
    owned = select(TalentPool.pool_id).where(TalentPool.owner_user_id == uid)
    stages = dict(db.execute(
        select(Member.stage, func.count()).where(Member.pool_id.in_(owned))
        .group_by(Member.stage)
    ).all())
    # Different roles can have different stages for one candidate. The chart
    # counts entries, while the shortlist counts each active profile only once.
    active = db.scalar(select(func.count(func.distinct(Member.profile_id))).where(
        Member.pool_id.in_(owned), Member.stage.notin_(("hired", "rejected"))))
    rows = db.execute(
        select(Member.profile_id, Member.stage, Member.pool_id, Member.updated_at,
               TalentPool.name.label("pool_name"), Profile.first_name, Profile.last_name,
               Profile.user_id)
        .join(TalentPool, TalentPool.pool_id == Member.pool_id)
        .join(Profile, Profile.profile_id == Member.profile_id)
        .where(TalentPool.owner_user_id == uid)
        .order_by(Member.updated_at.desc(), Member.member_id.desc()).limit(4)
    ).all()
    visible = _released_profile_ids(db, user, [r.profile_id for r in rows])
    activity = []
    for row in rows:
        name = _masked_name(row)
        if row.profile_id in visible or row.user_id == uid:
            name = " ".join(filter(None, (row.first_name, row.last_name))) or name
        activity.append({"name": name, "stage": row.stage, "pool_id": row.pool_id,
                         "pool_name": row.pool_name, "updated_at": row.updated_at})
    return {"first_name": db.scalar(select(Profile.first_name).where(Profile.user_id == uid)),
            "contacts": _dashboard_contact_count(db, uid), "shortlisted": active or 0,
            "by_stage": stages, "activity": activity}


@router.get("/sourcing")
def sourcing_activity(user: CurrentUser, db: DbSession, days: int = 30,
                      include_directory: bool = True):
    from datetime import timedelta

    from ..database import utcnow
    from ..models import (
        AuditLog,
        MatchRun,
        Notification,
        SavedSearch,
        TalentPool,
        TalentPoolMember,
    )
    from .profiles import RELEASE_ACTION
    from .extension import MEDHUNT_ATTEMPT_ACTION, MEDHUNT_ENRICHED_ACTION

    since = utcnow() - timedelta(days=max(1, days))
    uid = user.user_id

    def count(stmt) -> int:
        return db.scalar(stmt) or 0

    releases = count(select(func.count()).select_from(AuditLog)
                     .where(AuditLog.actor_user_id == uid, AuditLog.action == RELEASE_ACTION))
    releases_recent = count(select(func.count()).select_from(AuditLog)
                            .where(AuditLog.actor_user_id == uid,
                                   AuditLog.action == RELEASE_ACTION,
                                   AuditLog.created_at >= since))
    medhunt_enriched = count(select(func.count()).select_from(AuditLog).where(
        AuditLog.actor_user_id == uid,
        AuditLog.action == MEDHUNT_ENRICHED_ACTION,
    ))
    medhunt_enriched_recent = count(select(func.count()).select_from(AuditLog).where(
        AuditLog.actor_user_id == uid,
        AuditLog.action == MEDHUNT_ENRICHED_ACTION,
        AuditLog.created_at >= since,
    ))
    medhunt_attempts_recent = count(select(func.count()).select_from(AuditLog).where(
        AuditLog.actor_user_id == uid,
        AuditLog.action.in_((MEDHUNT_ENRICHED_ACTION, MEDHUNT_ATTEMPT_ACTION)),
        AuditLog.created_at >= since,
    ))
    medhunt_sms_sent = count(select(func.count()).select_from(AuditLog).where(
        AuditLog.actor_user_id == uid,
        AuditLog.action == "medhunt_sms_sent",
        AuditLog.created_at >= since,
    ))
    medhunt_sms_replies = count(select(func.count()).select_from(AuditLog).where(
        AuditLog.actor_user_id == uid,
        AuditLog.action == "medhunt_sms_received",
        AuditLog.created_at >= since,
    ))
    medhunt_sms_assignments = count(select(func.count()).select_from(AuditLog).where(
        AuditLog.actor_user_id == uid,
        AuditLog.action == "medhunt_conversation_assigned",
        AuditLog.created_at >= since,
    ))
    pool_ids = db.scalars(select(TalentPool.pool_id)
                          .where(TalentPool.owner_user_id == uid)).all()
    shortlisted = count(select(func.count()).select_from(TalentPoolMember)
                        .where(TalentPoolMember.pool_id.in_(pool_ids))) if pool_ids else 0
    by_stage = dict(db.execute(
        select(TalentPoolMember.stage, func.count())
        .where(TalentPoolMember.pool_id.in_(pool_ids))
        .group_by(TalentPoolMember.stage)).all()) if pool_ids else {}

    run_count, ranked, score_sum = db.execute(
        select(func.count(MatchRun.run_id),
               func.coalesce(func.sum(MatchRun.candidate_count), 0),
               func.coalesce(func.sum(MatchRun.avg_score), 0))
        .where(MatchRun.requested_by_user_id == uid)
    ).one()
    avg_score = round(float(score_sum) / run_count, 1) if run_count else 0.0

    sent = count(select(func.count()).select_from(Message).where(Message.sender_id == uid))
    received = count(select(func.count()).select_from(Message).where(Message.recipient_id == uid))
    threads = count(select(func.count()).select_from(MessageThread).where(
        (MessageThread.participant_a_id == uid) | (MessageThread.participant_b_id == uid)))

    listable = reachable = 0
    if include_directory:
        listable = count(select(func.count()).select_from(Profile)
                         .where(Profile.is_listable.is_(True)))
        reachable = count(select(func.count()).select_from(Profile).where(
            Profile.is_listable.is_(True),
            # trim() (not Postgres-only btrim) so this works on SQLite dev too.
            ((Profile.email.isnot(None)) & (func.length(func.trim(Profile.email)) > 0))
            | ((Profile.phone.isnot(None)) & (func.length(func.trim(Profile.phone)) > 0))))

    # How much of the shortlist actually got worked, and how far it got.
    moved = sum(n for s, n in by_stage.items() if s != "sourced")
    return {
        "window_days": days,
        "directory": {
            "listable": listable,
            "reachable": reachable,
            "reachable_pct": round(100 * reachable / listable, 1) if listable else 0.0,
        } if include_directory else None,
        "contacts": {"released_total": releases, "released_recent": releases_recent},
        "medhunt": {
            "enriched_total": medhunt_enriched,
            "enriched_recent": medhunt_enriched_recent,
            "attempts_recent": medhunt_attempts_recent,
            "sms_sent_recent": medhunt_sms_sent,
            "sms_replies_recent": medhunt_sms_replies,
            "sms_assignments_recent": medhunt_sms_assignments,
        },
        "pools": {
            "pools": len(pool_ids),
            "shortlisted": shortlisted,
            "by_stage": by_stage,
            "worked": moved,
            "worked_pct": round(100 * moved / shortlisted, 1) if shortlisted else 0.0,
        },
        "sourcing_runs": {
            "runs": run_count, "candidates_ranked": ranked, "avg_match_score": avg_score,
        },
        "messaging": {"threads": threads, "sent": sent, "received": received},
        "saved_searches": count(select(func.count()).select_from(SavedSearch)
                                .where(SavedSearch.owner_user_id == uid)),
        "notifications": count(select(func.count()).select_from(Notification)
                               .where(Notification.user_id == uid)),
    }


# Real US state codes — the imported directory carries junk state values, so a
# plain distinct count over-reports; constrain to the 50 states + DC.
_US_STATES = (
    "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL",
    "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT",
    "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI",
    "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "DC",
)


def _market_uncached(db: DbSession):
    """Marketplace supply & demand — the real, populated data every recruiter can
    use: the size and shape of the talent directory (supply) and the open roles
    on the board (demand). Platform-wide figures plus this recruiter's credits.
    """
    def top(rows):
        return [{"label": str(k), "count": int(c)} for k, c in rows if k]

    if db.get_bind().dialect.name == "postgresql":
        # Combine listable, reachable, states and profession supply into one
        # pass over the 13M-row directory instead of four full table scans.
        rows = db.execute(text("""
            SELECT profession_type, upper(state_code) AS state_code,
                   count(*) AS row_count,
                   count(*) FILTER (WHERE
                       (email IS NOT NULL AND length(trim(email)) > 0) OR
                       (phone IS NOT NULL AND length(trim(phone)) > 0)
                   ) AS reachable_count,
                   GROUPING(profession_type) AS profession_rollup,
                   GROUPING(upper(state_code)) AS state_rollup
            FROM profiles
            WHERE is_listable IS TRUE
            GROUP BY GROUPING SETS ((profession_type), (upper(state_code)), ())
        """)).mappings().all()
        total = next(row for row in rows
                     if row["profession_rollup"] == 1 and row["state_rollup"] == 1)
        listable = int(total["row_count"])
        reachable = int(total["reachable_count"])
        states = sum(1 for row in rows if row["profession_rollup"] == 1
                     and row["state_rollup"] == 0 and row["state_code"] in _US_STATES)
        supply_rows = sorted(
            ((row["profession_type"], row["row_count"]) for row in rows
             if row["profession_rollup"] == 0 and row["profession_type"]
             and row["profession_type"].strip()),
            key=lambda item: (-item[1], item[0]),
        )[:7]
    else:
        listable = db.scalar(select(func.count()).select_from(Profile)
                             .where(Profile.is_listable.is_(True))) or 0
        reachable = db.scalar(select(func.count()).select_from(Profile).where(
            Profile.is_listable.is_(True),
            # trim() (not btrim) so this also works on SQLite in dev.
            or_((Profile.email.isnot(None)) & (func.length(func.trim(Profile.email)) > 0),
                (Profile.phone.isnot(None)) & (func.length(func.trim(Profile.phone)) > 0)))) or 0
        states = db.scalar(
            select(func.count(func.distinct(func.upper(Profile.state_code))))
            .where(Profile.is_listable.is_(True),
                   func.upper(Profile.state_code).in_(_US_STATES))) or 0
        supply_rows = db.execute(
            select(Profile.profession_type, func.count())
            .where(Profile.is_listable.is_(True),
                   Profile.profession_type.isnot(None),
                   func.length(func.trim(Profile.profession_type)) > 0)
            .group_by(Profile.profession_type)
            .order_by(func.count().desc()).limit(7)).all()
    jobs_active = db.scalar(select(func.count()).select_from(JobPosting)
                            .where(JobPosting.status == JobStatus.active)) or 0

    supply = top(supply_rows)
    demand_specialty = top(db.execute(
        select(JobPosting.specialty, func.count())
        .where(JobPosting.status == JobStatus.active, JobPosting.specialty.isnot(None))
        .group_by(JobPosting.specialty)
        .order_by(func.count().desc()).limit(7)).all())
    demand_state = top(db.execute(
        select(JobPosting.state_code, func.count())
        .where(JobPosting.status == JobStatus.active, JobPosting.state_code.isnot(None))
        .group_by(JobPosting.state_code)
        .order_by(func.count().desc()).limit(8)).all())

    # The Providers tab uses these exact directory rules for its category tabs.
    # Preparing the counts here avoids a new 13M-row group-by on a user's visit.
    from .profiles import _directory_category_counts
    provider_categories = _directory_category_counts(db)

    return {
        "providers": {
            "listable": listable,
            "reachable": reachable,
            "reachable_pct": round(100 * reachable / listable, 1) if listable else 0.0,
            "states": states,
        },
        "jobs_active": jobs_active,
        "supply": supply,
        "demand_specialty": demand_specialty,
        "demand_state": demand_state,
        "provider_categories": provider_categories,
    }


def refresh_market_snapshot(db: DbSession, *, force: bool = False,
                            blocking: bool = False) -> bool:
    """Refresh once across all Render workers; keep the previous snapshot readable."""
    if db.get_bind().dialect.name == "postgresql":
        lock = ("pg_advisory_xact_lock" if blocking else "pg_try_advisory_xact_lock")
        acquired = db.execute(text(
            f"SELECT {lock}(hashtext('medhunt-analytics-market-snapshot'))"
        )).scalar()
        if acquired is False:
            db.rollback()
            return False
    snapshot = db.get(AnalyticsMarketSnapshot, 1)
    if (not force and snapshot is not None
            and utcnow() - snapshot.refreshed_at < _MARKET_SNAPSHOT_TTL):
        db.rollback()
        return False
    payload = _market_uncached(db)
    if snapshot is None:
        snapshot = AnalyticsMarketSnapshot(snapshot_id=1, payload=payload,
                                           refreshed_at=utcnow())
        db.add(snapshot)
    else:
        snapshot.payload = payload
        snapshot.refreshed_at = utcnow()
    db.commit()
    return True


def _refresh_market_background() -> None:
    try:
        with SessionLocal() as db:
            refresh_market_snapshot(db)
    except Exception:
        logger.exception("Could not refresh Analytics market snapshot")
    finally:
        _MARKET_REFRESH_LOCK.release()


def _schedule_market_refresh() -> None:
    global _MARKET_REFRESH_RETRY_AT
    now = time.monotonic()
    if now < _MARKET_REFRESH_RETRY_AT or not _MARKET_REFRESH_LOCK.acquire(False):
        return
    _MARKET_REFRESH_RETRY_AT = now + 60
    threading.Thread(target=_refresh_market_background, daemon=True,
                     name="analytics-market-refresh").start()


def schedule_market_refresh_if_stale(snapshot: AnalyticsMarketSnapshot) -> None:
    if utcnow() - snapshot.refreshed_at >= _MARKET_SNAPSHOT_TTL:
        _schedule_market_refresh()


@router.get("/market")
def market(user: CurrentUser, db: DbSession):
    """Read prepared global aggregates; attach the current recruiter's balance."""
    snapshot = db.get(AnalyticsMarketSnapshot, 1)
    if snapshot is None:
        # Only the first request after the migration pays for the initial scan.
        # The production snapshot is normally primed before the new web build.
        refresh_market_snapshot(db, blocking=True)
        snapshot = db.get(AnalyticsMarketSnapshot, 1)
    else:
        schedule_market_refresh_if_stale(snapshot)
    shared = snapshot.payload
    acct = db.scalar(select(CreditAccount).where(CreditAccount.user_id == user.user_id))
    return {**shared, "credits": {
        "balance": acct.balance if acct else 0,
        "spent": acct.lifetime_spent if acct else 0,
    }, "market_refreshed_at": snapshot.refreshed_at.isoformat()}
