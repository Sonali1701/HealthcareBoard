"""Pending CEIPAL work, serialized per account across web processes."""
from datetime import datetime

from sqlalchemy import Index, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from ..database import Base, TZDateTime, uuid_fk


class CeipalDelivery(Base):
    __tablename__ = "ceipal_deliveries"
    __table_args__ = (Index("ix_ceipal_account_order", "account", "id"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    account: Mapped[str] = mapped_column(String(64))
    request_key: Mapped[str] = mapped_column(String(64), unique=True)
    log_id: Mapped[str] = uuid_fk("audit_logs.log_id")
    payload: Mapped[str] = mapped_column(Text, deferred=True)
    ready_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    cursor: Mapped[int] = mapped_column(default=0)
    failures: Mapped[int] = mapped_column(default=0)
    submitted: Mapped[bool] = mapped_column(default=False)
