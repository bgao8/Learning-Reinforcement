import asyncio
import logging
import time
from datetime import UTC, datetime
from uuid import UUID
from functools import cache
from typing import Annotated, Literal
import numpy as np

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import select
from sqlalchemy.orm import Session as DbSession

from app.db.models import Attempt, Question, Quiz, Session, User, TranscriptChunk
from app.jobs.questions import (
    GeneratedQuiz, asked_questions, generate_questions, keep_grounded, known_concepts, lecture_topics, load_span, save_questions, save_course
)
from app.db.session import SessionLocal, get_db
from app.api.deps import get_current_user, get_shift_client, get_smart_client, get_owned_session
from app.llm import ModelClient
from app.topic_shift import QuizTrigger, run_checkpoint

from app.stt.factory import make_transcriber
from app.stt.live import LiveSession, OutOfOrderChunk, TranscriptPiece
from app.stt.transcriber import Transcriber


live_sessions: dict[UUID, LiveSession] = {}
# asyncio only keeps weak references to tasks; hold them here so they aren't garbage-collected mid-run
_background_tasks: set[asyncio.Task] = set()
log = logging.getLogger(__name__)


router = APIRouter(prefix="/sessions", tags=["sessions"])


class SessionCreate(BaseModel):
    title: str | None = None
    source: str | None = None


class SessionUpdate(BaseModel):
    # the video title the user typed or pasted after starting; "" clears it
    title: Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)] | None = None


class SessionOut(BaseModel):
    # reads model as SQLAlchemy object
    model_config = ConfigDict(from_attributes=True)
    session_id: UUID
    title: str | None
    source: str | None
    started_at: datetime
    ended_at: datetime | None

class PendingQuestion(BaseModel):
    # what the question card needs; answer_key is deliberately left out
    model_config = ConfigDict(from_attributes=True)
    question_id: UUID
    prompt: str
    question_type: str | None
    options: list[str] | None


class LastQuiz(BaseModel):
    # the session's newest quiz and how writing it ended (Quiz.status; None while it's being
    # written), so the app can tell "no questions" from "not yet"
    model_config = ConfigDict(from_attributes=True)
    quiz_id: UUID
    status: Literal["ready", "empty", "failed"] | None


class PendingQuiz(BaseModel):
    quiz_id: UUID | None
    topic: str | None
    questions: list[PendingQuestion]
    # how the recording is going on the server's side (LiveSession.status); None once it has ended
    status: Literal["quiz_trouble", "missing_audio", "making"] | None = None
    last_quiz: LastQuiz | None = None


@cache
def get_transcriber() -> Transcriber:
    return make_transcriber()



def _spawn(coro) -> None:
    """Run coro in the background, holding a strong reference until it finishes."""
    task = asyncio.create_task(coro)
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)

# HTTP request routes
@router.post("", response_model=SessionOut, status_code=201)
def create_session(body: SessionCreate, db: DbSession = Depends(get_db), user: User = Depends(get_current_user), transcriber: Transcriber = Depends(get_transcriber)):
    new_session = Session(user_id=user.user_id, title=body.title, source=body.source)
    # stage new row
    db.add(new_session)
    # saves to Postgres
    db.commit()
    # reloads row
    db.refresh(new_session)
    live_sessions[new_session.session_id] = LiveSession(transcriber, title=new_session.title)
    # hands back the database object
    return new_session

@router.patch("/{session_id}", response_model=SessionOut)
def update_session(body: SessionUpdate, session: Session = Depends(get_owned_session), db: DbSession = Depends(get_db)):
    """Set the session's title. Question generation reads it as LECTURE TITLE from the next quiz on."""
    session.title = body.title or None
    db.commit()
    db.refresh(session)
    # Whisper's prompt uses the title too, from the next window on
    live = live_sessions.get(session.session_id)
    if live is not None:
        live.title = session.title
    return session


@router.patch("/{session_id}/end", response_model=SessionOut)
async def end_session(session: Session = Depends(get_owned_session), db: DbSession = Depends(get_db)):
    live = live_sessions.pop(session.session_id, None)
    if live is not None:
        save_pieces(db, session.session_id, await live.finish())

    if session.ended_at is None:
        session.ended_at = datetime.now(UTC)
        db.commit()
        db.refresh(session)

    return session

def unanswered(session_id: UUID, user_id: UUID):
    """Query: this session's questions the user hasn't answered."""
    answered = select(Attempt.question_id).where(Attempt.user_id == user_id)
    return select(Question).where(Question.session_id == session_id, Question.question_id.not_in(answered))


@router.get("/{session_id}/questions/pending", response_model=PendingQuiz)
def pending_questions(session: Session = Depends(get_owned_session), db: DbSession = Depends(get_db), user: User = Depends(get_current_user)):
    """The oldest quiz in this session that still has questions the user hasn't answered, with only those questions."""
    # read first: if a quiz finishes in between, its questions still show up below
    last_quiz = db.scalar(
        select(Quiz).where(Quiz.session_id == session.session_id).order_by(Quiz.triggered_at.desc()).limit(1)
    )
    last = LastQuiz.model_validate(last_quiz) if last_quiz is not None else None
    rows = db.execute(
        unanswered(session.session_id, user.user_id)
        .add_columns(Quiz.topic)
        .join(Quiz, Question.quiz_id == Quiz.quiz_id)
        .order_by(Quiz.triggered_at, Question.created_at, Question.prompt)
    ).all()

    live = live_sessions.get(session.session_id)
    status = live.status if live is not None else None
    if not rows:
        return PendingQuiz(quiz_id=None, topic=None, questions=[], status=status, last_quiz=last)
    first_quiz = rows[0].Question.quiz_id
    return PendingQuiz(
        quiz_id=first_quiz,
        topic=rows[0].topic,
        questions=[PendingQuestion.model_validate(r.Question) for r in rows if r.Question.quiz_id == first_quiz],
        status=status,
        last_quiz=last,
    )


@router.post("/{session_id}/chunks", status_code=204)
async def upload_chunk(seq: int, request: Request, session: Session = Depends(get_owned_session), db: DbSession = Depends(get_db), shift_client: ModelClient = Depends(get_shift_client), smart_client: ModelClient = Depends(get_smart_client)):
    live = live_sessions.get(session.session_id)
    if live is None:
        raise HTTPException(status_code=409, detail="session is not recording")

    raw = await request.body()
    if not raw or len(raw) % 4 != 0:
        raise HTTPException(status_code=400, detail="body must be float32 samples")

    try:
        pieces = await live.add_chunk(seq, np.frombuffer(raw, dtype=np.float32))
    except OutOfOrderChunk:
        raise HTTPException(status_code=409, detail=f"expected seq {live.next_seq}")

    save_pieces(db, session.session_id, pieces)

    # topic-shift check runs in the background so this request returns right away
    if not live.checking:
        live.checking = True
        _spawn(checkpoint_task(live, shift_client, smart_client, session.session_id))


def start_quiz(session_id: UUID, trigger: QuizTrigger, smart_client: ModelClient) -> UUID:
    """Save a quiz row and start writing its questions in the background."""
    with SessionLocal() as db:
        quiz = Quiz(
            session_id=session_id,
            trigger_reason=trigger.reason,
            span_start_ts=trigger.span_start,
            span_end_ts=trigger.span_end,
            topic=trigger.topic,
        )
        db.add(quiz)
        db.commit()
        quiz_id = quiz.quiz_id
    log.info("quiz triggered for %s: %s", session_id, trigger.reason)
    live = live_sessions.get(session_id)
    if live is not None:
        live.making += 1   # counted here, not in the task, which starts a moment later
    _spawn(questions_task(smart_client, session_id, quiz_id, trigger))
    return quiz_id


async def checkpoint_task(live: LiveSession, client: ModelClient, smart_client: ModelClient, session_id: UUID) -> None:
    try:
        trigger = await run_checkpoint(live, client)
        if trigger is not None:
            start_quiz(session_id, trigger, smart_client)
    except Exception:
        log.exception("checkpoint failed for %s", session_id)
    finally:
        live.checking = False


def set_quiz_status(quiz_id: UUID, status: str, skip_reason: str | None = None) -> None:
    """Record how generation ended, in its own transaction (see Quiz.status and Quiz.skip_reason)."""
    with SessionLocal() as db:
        quiz = db.get(Quiz, quiz_id)
        quiz.status, quiz.skip_reason = status, skip_reason
        db.commit()


def why_empty(generated: GeneratedQuiz) -> str | None:
    """Why no question survived: the model wrote none (its own reason, maybe None), or grounding dropped them all."""
    return generated.skip_reason if not generated.questions else "ungrounded"


async def questions_task(client: ModelClient, session_id: UUID, quiz_id: UUID, trigger: QuizTrigger) -> None:
    """Generate, filter and save the quiz's questions, then set the quiz's status.

    'ready' if any question survived, 'empty' if there was nothing worth asking (with
    skip_reason saying why), 'failed' on any error. The quiz row always stays.
    """
    live = live_sessions.get(session_id)   # None if the recording ended meanwhile
    failed = False
    try:
        with SessionLocal() as db:
            span = load_span(db, session_id, trigger.span_start, trigger.span_end)
            known = known_concepts(db, session_id)
            earlier = lecture_topics(db, session_id, exclude_quiz_id=quiz_id)
            asked = asked_questions(db, session_id)
            title, course = db.execute(
                select(Session.title, Session.course).where(Session.session_id == session_id)
            ).one()
        if span is None:
            log.warning("quiz %s: no transcript in span, no questions", quiz_id)
            set_quiz_status(quiz_id, "empty", "no_transcript")
            return

        # no DB session held during the LLM call
        started = time.perf_counter()
        generated = await generate_questions(client, span, trigger.topic, known, earlier, title, course, asked)
        elapsed = time.perf_counter() - started

        kept = keep_grounded(generated.questions, span.text)
        status, skip_reason = ("ready", None) if kept else ("empty", why_empty(generated))
        log.info(
            "quiz %s: %s%s, generated %d questions in %.1fs, kept %d, course %r, concepts %s",
            quiz_id, status, f" ({skip_reason})" if skip_reason else "", len(generated.questions), elapsed,
            len(kept), generated.course, [q.concept for q in kept],
        )

        with SessionLocal() as db:
            save_questions(db, session_id, quiz_id, span, kept)
            if status == "ready":
                save_course(db, session_id, generated.course)
            quiz = db.get(Quiz, quiz_id)
            quiz.status, quiz.skip_reason = status, skip_reason   # same commit as the questions
            db.commit()
    except Exception:
        failed = True
        log.exception("question generation failed for quiz %s", quiz_id)
        try:
            set_quiz_status(quiz_id, "failed")
        except Exception:
            log.exception("couldn't mark quiz %s failed", quiz_id)
    finally:
        if live is not None:
            live.making -= 1
            live.quiz_failures = live.quiz_failures + 1 if failed else 0


def save_pieces(db: DbSession, session_id: UUID, pieces: list[TranscriptPiece]) -> None:
    for p in pieces:
        db.add(TranscriptChunk(session_id=session_id, seq=p.seq, text_=p.text, start_ts=p.start, end_ts=p.end))

    db.commit()
