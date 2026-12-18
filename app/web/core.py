"""Web layer plumbing: templates, cookie sessions, flash messages, auth deps."""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Optional

import jwt
from fastapi import Depends, Request
from fastapi.responses import RedirectResponse
from fastapi.templating import Jinja2Templates
from itsdangerous import BadSignature, URLSafeSerializer
from sqlalchemy.orm import Session

from .. import __version__
from ..config import settings
from ..database import get_db
from ..models import User, UserStatus
from ..security import ACCESS_TOKEN, decode_token
from ..services.session_control import session_ok

PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
templates = Jinja2Templates(directory=str(PROJECT_ROOT / "templates"))

SESSION_COOKIE = "hb_session"
FLASH_COOKIE = "hb_flash"
_flash_signer = URLSafeSerializer(settings.jwt_secret, salt="hb-flash")

# Template globals
templates.env.globals["app_name"] = "MedHunt"


def _asset_version() -> str:
    """Content fingerprint so every asset change invalidates browser caches."""
    digest = hashlib.sha256()
    static_root = PROJECT_ROOT / "static"
    files = (
        "css/app.css", "css/launch-board.css", "css/legal.css",
        "js/launch-board.js", "medhunt-logo.jpg", "favicon.svg",
        "clinical-team.webp", "recruiter.webp", "care-team.webp",
        "vendor/fontawesome/css/all.min.css",
        "vendor/fontawesome/webfonts/fa-solid-900.woff2",
        "vendor/fontawesome/webfonts/fa-regular-400.woff2",
        "vendor/htmx/htmx.min.js",
    )
    found = False
    for relative in files:
        path = static_root / relative
        if path.is_file():
            found = True
            digest.update(relative.encode("utf-8"))
            digest.update(path.read_bytes())
    return digest.hexdigest()[:12] if found else __version__


templates.env.globals["asset_version"] = _asset_version()


# --- Redirect-based auth guard --------------------------------------------

class RedirectException(Exception):
    def __init__(self, url: str):
        self.url = _web_url(url)


_WEB_ROUTES = (
    "/signup", "/login", "/logout", "/jobs", "/talent",
    "/dashboard", "/profile", "/recruiter", "/matching",
    "/messages", "/tools",
)


def _web_url(url: str) -> str:
    """Keep legacy web redirects inside the /app mount."""
    if any(url == route or url.startswith(route + "/") or
           url.startswith(route + "?") for route in _WEB_ROUTES):
        return "/app" + url
    return url


# --- Session cookie helpers ------------------------------------------------

def set_session(resp, token: str) -> None:
    resp.set_cookie(
        SESSION_COOKIE, token,
        httponly=True, samesite="lax",
        # Robust across "prod"/"release"; a plain == "production" check would
        # silently ship the session cookie over plaintext HTTP otherwise.
        secure=settings.is_production,
        max_age=settings.refresh_token_expire_days * 86400,
        path="/",
    )


def clear_session(resp) -> None:
    resp.delete_cookie(SESSION_COOKIE, path="/")


def _user_from_request(request: Request, db: Session) -> Optional[User]:
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        return None
    try:
        payload = decode_token(token)
    except jwt.PyJWTError:
        return None
    if payload.get("type") != ACCESS_TOKEN:
        return None
    user = db.get(User, payload.get("sub"))
    if not user or user.deleted_at is not None or user.status != UserStatus.active:
        return None
    # Single active session: a cookie whose login was superseded elsewhere is
    # treated as signed out (the web guard then redirects to /login).
    if not session_ok(user, payload.get("sid")):
        return None
    return user


# --- Dependencies ----------------------------------------------------------

def current_user(request: Request, db: Session = Depends(get_db)) -> Optional[User]:
    return _user_from_request(request, db)


def require_user(request: Request, db: Session = Depends(get_db)) -> User:
    user = _user_from_request(request, db)
    if not user:
        raise RedirectException(f"/login?next={request.url.path}")
    return user


# --- Flash messages (signed cookie, read-once) -----------------------------

def _set_flash(resp, message: str, kind: str = "success") -> None:
    resp.set_cookie(FLASH_COOKIE, _flash_signer.dumps({"m": message, "k": kind}),
                    httponly=True, samesite="lax", max_age=30, path="/")


def _pop_flash(request: Request):
    raw = request.cookies.get(FLASH_COOKIE)
    if not raw:
        return None
    try:
        return _flash_signer.loads(raw)
    except BadSignature:
        return None


def redirect(url: str, flash: str | None = None, kind: str = "success", status: int = 303):
    resp = RedirectResponse(_web_url(url), status_code=status)
    if flash:
        _set_flash(resp, flash, kind)
    return resp


def render(request: Request, template: str, context: dict | None = None,
           status_code: int = 200, db: Session | None = None):
    """Render a template with request, current_user, flash, settings in context."""
    ctx = dict(context or {})
    ctx["request"] = request
    if "user" not in ctx:
        ctx["user"] = getattr(request.state, "web_user", None)
    flash = _pop_flash(request)
    ctx["flash"] = flash
    resp = templates.TemplateResponse(template, ctx, status_code=status_code)
    if flash:
        resp.delete_cookie(FLASH_COOKIE, path="/")
    return resp
