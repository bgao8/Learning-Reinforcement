"""On-demand quizzes (#92). POST /sessions/{id}/quiz: the "Quiz me now!" button."""
import math
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session as DbSession

from app.api.deps import get_current_user, get_owned_session, get_smart_client
from app.api.sessions import live_sessions, start_quiz, unanswered
from app.config import settings
from app.db.models import Quiz, Session, User
from app.db.session import get_db
from app.llm import ModelClient
from app.topic_shift import QuizTrigger

router = APIRouter(prefix="/sessions", tags=["quiz"])


class QuizRequestOut(BaseModel):
    status: Literal["started", "too_early", "in_progress", "no_speech"]
    # the quiz to wait for: its questions, or how it ended, arrive through questions/pending
    quiz_id: UUID | None = None
    seconds_left: int | None = None


@router.post("/{session_id}/quiz", response_model=QuizRequestOut)
async def request_quiz(
    session: Session = Depends(get_owned_session),
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
    smart_client: ModelClient = Depends(get_smart_client),
) -> QuizRequestOut:
    # no await anywhere below: that's what keeps two requests from both getting past the checks
    live = live_sessions.get(session.session_id)
    if live is None:
        raise HTTPException(status_code=409, detail="session is not recording")

    left = settings.on_demand_min_s - live.audio_s
    if left > 0:
        # rounded up, so it never says 0 seconds while still refusing
        return QuizRequestOut(status="too_early", seconds_left=math.ceil(left))

    # one at a time: still being written, or written and not answered yet
    if live.making or db.scalar(unanswered(session.session_id, user.user_id).limit(1)) is not None:
        latest = db.scalar(
            select(Quiz.quiz_id).where(Quiz.session_id == session.session_id).order_by(Quiz.triggered_at.desc()).limit(1)
        )
        return QuizRequestOut(status="in_progress", quiz_id=latest)

    now = live.buffer.last_end
    if now == 0:
        return QuizRequestOut(status="no_speech")

    # everything since the last quiz, reaching back further if that's too short to ask about
    start = max(0.0, min(live.gate.last_quiz, now - settings.on_demand_reach_s))
    trigger = QuizTrigger("on_demand", start, now, live.topic_so_far)
    quiz_id = start_quiz(session.session_id, trigger, smart_client)
    # the automatic timer starts over, and a half-confirmed topic shift is covered by this quiz
    live.gate.mark_quiz(now)
    live.pending_shift = False
    return QuizRequestOut(status="started", quiz_id=quiz_id)
