"""User routes (#33). GET /users/me: who the token in the Authorization header belongs to."""
import math
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict

from app.api.deps import get_owned_session
from app.db.models import Session
from app.api.sessions import live_sessions
from app.config import settings

router = APIRouter(prefix="/sessions", tags=["quiz"])


class QuizRequestOut(BaseModel):
    status: Literal["started", "too_early", "in_progress", "no_speech"]
    quiz_id: UUID | None = None
    seconds_left: int | None = None

@router.post("/{session_id}/quiz", response_model=QuizRequestOut)
async def request_quiz(session: Session = Depends(get_owned_session)) -> QuizRequestOut:
    live = live_sessions.get(session.session_id)
    if live is None:
        raise HTTPException(status_code=409, detail="session is not recording")

    left = settings.on_demand_min_s - live.audio_s
    if left > 0:
        # rounded up, so it never says 0 seconds while still refusing
        return QuizRequestOut(status="too_early", seconds_left=math.ceil(left))

    if live.making:
        return QuizRequestOut(status="in_progress")

    if live.buffer.last_end == 0:
        return QuizRequestOut(status="no_speech")

    return QuizRequestOut(status="started")
