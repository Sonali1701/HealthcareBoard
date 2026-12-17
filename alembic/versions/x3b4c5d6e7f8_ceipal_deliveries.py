"""Persist resumable CEIPAL searches and verification-only recovery."""
from alembic import op
import sqlalchemy as sa

revision = "x3b4c5d6e7f8"
down_revision = "w2a3b4c5d6e7"
branch_labels = None
depends_on = None


def upgrade():
    if not op.get_context().as_sql and sa.inspect(op.get_bind()).has_table("ceipal_deliveries"):
        return  # The app's startup create_all already provisioned this table.
    op.create_table(
        "ceipal_deliveries",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("account", sa.String(64), nullable=False),
        sa.Column("request_key", sa.String(64), nullable=False, unique=True),
        sa.Column("log_id", sa.String(36), sa.ForeignKey("audit_logs.log_id", ondelete="CASCADE"), nullable=False),
        sa.Column("payload", sa.Text(), nullable=False),
        sa.Column("ready_at", sa.DateTime()),
        sa.Column("cursor", sa.Integer(), nullable=False),
        sa.Column("failures", sa.Integer(), nullable=False),
        sa.Column("submitted", sa.Boolean(), nullable=False),
    )
    op.create_index("ix_ceipal_account_order", "ceipal_deliveries", ["account", "id"])


def downgrade():
    # Keep queued resumes and write markers through a code rollback.
    pass
