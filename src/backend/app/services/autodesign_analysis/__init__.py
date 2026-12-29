"""Authorized measurements and disposable Python analysis for AutoDesign."""

import uuid
from pathlib import Path

from fastapi import HTTPException

from app.core.config import settings


def workspace_path(user_id: uuid.UUID, workspace_id: uuid.UUID) -> Path:
    """Return a backend-only directory outside every agent and task bind mount."""
    home = settings.project_home_path.resolve()
    root = home / ".autodesign-analysis" / str(user_id) / str(workspace_id)
    if root.resolve() != root:
        raise HTTPException(403, "Invalid analysis workspace")
    return root
