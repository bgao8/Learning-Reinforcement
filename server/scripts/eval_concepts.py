"""Replay past quizzes, oldest first, to compare ways of assigning a course and concept to each question.

Run from server/ with the venv active and Postgres running:
    python scripts/eval_concepts.py --dry-run                         # list the quizzes, no model calls
    python scripts/eval_concepts.py                                   # what the app does now, once
    python scripts/eval_concepts.py --variant app syllabus --runs 3   # compare, 3 runs each
    python scripts/eval_concepts.py --session 7ce14b75 --limit 2      # a cheaper, smaller run

Variants:
    app              what the app does now: free-form concept names, course locked by the first quiz
    syllabus         each new course gets a chapter list; questions are filed under a chapter, and
                     the course is re-checked every quiz, with the session's course shown as a guess
    syllabus-blind   the same, without showing the session's course

Each run starts with no known concepts and builds them up as in real use. Everything is kept in
memory: nothing is written to the DB. Every quiz is one real (billed) model call; in the syllabus
variants a course seen for the first time costs up to two more. Runs go in parallel, but quizzes
within a run can't: each one depends on the concepts picked before it.

Simplifications: every question counts as answered right away, and every concept is sent as
unrated ("new"), so ratings don't affect the result.

A high reuse rate isn't good by itself: read the per-quiz table for wrong matches too.
"""
import argparse
import asyncio
import json
import time
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

from sqlalchemy import select

from app.db.models import Question, Quiz, Session
from app.db.session import SessionLocal
from app.jobs import questions as jobs
from app.llm import Message, make_client
from app.llm.errors import ModelUnavailable

PROMPTS = Path(jobs.__file__).parent.parent / "prompts"
VARIANTS = ("app", "syllabus", "syllabus-blind")
RETRY_WAITS = (5, 15, 30)   # seconds; parallel runs can hit the rate limit, and the app's client doesn't retry it

CHAPTERS_SCHEMA = {
    "type": "object",
    "properties": {"chapters": {"type": "array", "items": {"type": "string"}}},
    "required": ["chapters"],
    "additionalProperties": False,
}


@dataclass
class Case:
    quiz_id: str
    session_id: str
    user_id: str
    title: str | None
    topic: str | None
    earlier_topics: list[str]
    span: jobs.Span


@dataclass
class History:
    """What one user's DB rows would hold at this point in the replay."""
    names: dict[str, str] = field(default_factory=dict)          # concept key -> name as first written
    recent: list[str] = field(default_factory=list)              # concept keys, most recently used first
    by_session: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    syllabi: dict[str, list[str]] = field(default_factory=dict)  # course -> chapters (syllabus variants)

    def known(self, session_id: str) -> list[jobs.KnownConcept]:
        """Same order and limit as jobs.known_concepts: this session's by name, then the recent ones."""
        mine = sorted(self.by_session[session_id], key=lambda k: self.names[k])
        keys = dict.fromkeys([*mine, *self.recent[:jobs.KNOWN_RECENT]])
        return [jobs.KnownConcept(self.names[k], None) for k in keys]

    def add(self, session_id: str, name: str) -> str:
        """Record a used concept. Returns "new", "same session" or "other session" (where it came from)."""
        key = jobs.concept_key(name)
        if key not in self.names:
            self.names[key] = name.strip()
            source = "new"
        else:
            source = "same session" if key in self.by_session[session_id] else "other session"
        self.by_session[session_id].add(key)
        if key in self.recent:
            self.recent.remove(key)
        self.recent.insert(0, key)
        return source


class CountingClient:
    """The app's client, plus retries on rate limits and a call count. One per run."""

    def __init__(self, client):
        self.client, self.calls = client, 0

    async def generate(self, **kwargs):
        for wait in (*RETRY_WAITS, None):
            try:
                self.calls += 1
                return await self.client.generate(**kwargs)
            except ModelUnavailable as e:
                if wait is None or "authentication_error" in str(e):
                    raise
                await asyncio.sleep(wait)


def load_cases(session: str | None, include_empty: bool) -> list[Case]:
    query = (
        select(Quiz, Session)
        .join(Session, Session.session_id == Quiz.session_id)
        .where(Quiz.span_start_ts.is_not(None), Quiz.span_end_ts.is_not(None))
        .order_by(Quiz.triggered_at)
    )
    cases, topics = [], defaultdict(list)
    with SessionLocal() as db:
        asked = {}   # quiz_id -> the transcript its saved questions were written from
        for quiz_id, text in db.execute(select(Question.quiz_id, Question.span_text)):
            asked.setdefault(quiz_id, text)
        for quiz, sess in db.execute(query):
            sid = str(sess.session_id)
            if session and not sid.startswith(session.lower()):
                continue
            span = jobs.load_span(db, sess.session_id, quiz.span_start_ts, quiz.span_end_ts)
            if span is not None and quiz.quiz_id in asked and asked[quiz.quiz_id] != span.text:
                print(f"skipping {str(quiz.quiz_id)[:8]} ({quiz.topic!r}): its questions came from a different transcript")
                continue
            # only topics from before this quiz: lecture_topics() would also return later ones here
            earlier = list(dict.fromkeys(topics[sid]))
            if quiz.topic:
                topics[sid].append(quiz.topic)
            if span is not None and (include_empty or quiz.quiz_id in asked):
                cases.append(Case(str(quiz.quiz_id), sid, str(sess.user_id), sess.title, quiz.topic, earlier, span))
    return cases


def chapter_name(name: str) -> str:
    """Lowercase, and without a "(new)" label copied along with the name."""
    return name.strip().lower().removesuffix("(new)").strip()


async def ask_chapters(client, prompt: str, text: str) -> list[str]:
    response = await client.generate(
        system=(PROMPTS / prompt).read_text(), messages=[Message(role="user", content=text)], schema=CHAPTERS_SCHEMA
    )
    return [chapter_name(c) for c in response.output["chapters"]]


async def syllabus_quiz(client, case: Case, history: History, guess: str | None):
    """One quiz the syllabus way. Returns (course, kept questions, their chapters, why it's empty, chapters added)."""
    sections = []
    if case.title:
        sections.append(f"LECTURE TITLE\n{case.title}")
    if guess:
        sections.append(f"CURRENT COURSE\n{guess}")
    if case.earlier_topics:
        sections.append("LECTURE SO FAR\n" + "\n".join(f"- {t}" for t in case.earlier_topics))
    if case.topic:
        sections.append(f"TOPIC\n{case.topic}")
    if history.syllabi:
        sections.append("COURSES\n" + "\n\n".join(
            f"{course}\n" + "\n".join(f"- {c} (new)" for c in chapters) for course, chapters in history.syllabi.items()
        ))
    sections.append(f"TRANSCRIPT\n{case.span.text}")

    response = await client.generate(
        system=(PROMPTS / "syllabus_questions_v1.txt").read_text(),
        messages=[Message(role="user", content="\n\n".join(sections))],
        schema=jobs.QUESTIONS_SCHEMA,
    )
    out = response.output
    course = out["course"].strip().lower()
    kept = jobs.keep_grounded([jobs.GeneratedQuestion(**q) for q in out["questions"][:3]], case.span.text)
    if not kept:
        return course, [], [], out.get("skip_reason") or f"{len(out['questions'])} generated, none grounded", []

    chapters = [chapter_name(q.concept) for q in kept]
    if course not in history.syllabi:
        # the list comes from the course name alone, so this video can't skew it
        listed = list(dict.fromkeys(await ask_chapters(client, "syllabus_v1.txt", f"COURSE\n{course}")))
        text = (
            f"COURSE\n{course}\n\nCHAPTERS\n" + "\n".join(f"- {c}" for c in listed)
            + "\n\nQUESTIONS\n" + "\n".join(f"{i}. {q.prompt}\n   Answer: {q.answer_key}" for i, q in enumerate(kept, 1))
        )
        chapters = await ask_chapters(client, "classify_v1.txt", text)
        if len(chapters) != len(kept):
            raise ValueError(f"{len(chapters)} chapters for {len(kept)} questions")
        history.syllabi[course] = listed

    keys = {jobs.concept_key(c) for c in history.syllabi[course]}
    added = [c for c in dict.fromkeys(chapters) if jobs.concept_key(c) not in keys]
    history.syllabi[course].extend(added)
    return course, kept, chapters, None, added


async def replay(client: CountingClient, variant: str, cases: list[Case]) -> dict:
    histories: dict[str, History] = defaultdict(History)
    courses: dict[str, str] = {}   # session -> its course so far
    rows, failures = [], []

    for c in cases:
        history = histories[c.user_id]
        before = courses.get(c.session_id)
        had_known = bool(history.names)
        started = time.perf_counter()
        added: list[str] = []
        try:
            if variant == "app":
                quiz = await jobs.generate_questions(
                    client, c.span, c.topic, history.known(c.session_id), c.earlier_topics, c.title, before
                )
                kept = jobs.keep_grounded(quiz.questions, c.span.text)
                course, names = quiz.course.strip().lower(), [q.concept for q in kept]
                reason = None if kept else quiz.skip_reason or f"{len(quiz.questions)} generated, none grounded"
            else:
                guess = before if variant == "syllabus" else None
                course, kept, names, reason, added = await syllabus_quiz(client, c, history, guess)
        except Exception as e:
            failures.append(f"{c.quiz_id[:8]} {type(e).__name__}: {e}")
            if len(failures) == 3:   # bad key, no credit, API down: don't keep going
                break
            continue

        if kept and course:
            if variant == "app":
                course = courses.setdefault(c.session_id, course)   # save_course never overwrites
            else:
                courses[c.session_id] = course
        # one entry per distinct concept: 3 questions on one concept are one decision, not three
        picked = {jobs.concept_key(n): n for n in names if jobs.concept_key(n)}
        rows.append({
            "quiz_id": c.quiz_id, "session_id": c.session_id, "title": c.title, "topic": c.topic,
            "course": course if kept else None, "course_before": before, "had_known": had_known,
            "concepts": [{"name": n, "source": history.add(c.session_id, n)} for n in picked.values()],
            "chapters_added": added, "empty_reason": reason, "seconds": round(time.perf_counter() - started, 1),
        })

    return {
        "variant": variant, "failures": failures, "summary": summarize(rows, len(cases), client.calls), "quizzes": rows,
        "syllabi": {course: ch for h in histories.values() for course, ch in h.syllabi.items()},
    }


def summarize(rows: list[dict], expected: int, calls: int) -> dict:
    picks = [(r, c) for r in rows for c in r["concepts"]]
    sources = [c["source"] for _, c in picks]
    could = [c["source"] for r, c in picks if r["had_known"]]
    return {
        "quizzes": f"{len(rows)}/{expected}",
        "empty": sum(not r["concepts"] for r in rows),
        "new": sources.count("new"),
        "same_session": sources.count("same session"),
        "other_session": sources.count("other session"),
        "reuse_rate": round(sum(s != "new" for s in could) / len(could), 2) if could else 0.0,
        "named_as_course": sum(jobs.concept_key(c["name"]) == jobs.concept_key(r["course"] or "") for r, c in picks),
        "courses": len({r["course"] for r in rows if r["course"]}),
        "switches": sum(switched(r) for r in rows),
        "added": sum(len(r["chapters_added"]) for r in rows),   # chapters the model added to a syllabus
        "calls": calls,
        "mean_s": round(sum(r["seconds"] for r in rows) / len(rows), 1) if rows else 0.0,
    }


def switched(row: dict) -> bool:
    return bool(row["course"] and row["course_before"] and row["course"] != row["course_before"])


def report(results: list[dict]) -> None:
    keys = list(results[0]["summary"])
    print("\n" + f"{'run':<18}" + "".join(f"{k:>{len(k) + 2}}" for k in keys))
    for r in results:
        print(f"{r['label']:<18}" + "".join(f"{r['summary'][k]!s:>{len(k) + 2}}" for k in keys))

    print("\nPer quiz (+ = first use of that concept in the run):")
    by_quiz = defaultdict(list)
    for r in results:
        for row in r["quizzes"]:
            by_quiz[row["quiz_id"]].append((r["label"], row))
    for quiz_id, entries in by_quiz.items():
        first = entries[0][1]
        print(f"\n{quiz_id[:8]}  session {first['session_id'][:8]}  {first['title'] or '(untitled)'}  |  {first['topic']}")
        for label, row in entries:
            names = ", ".join(("+" if c["source"] == "new" else "") + c["name"] for c in row["concepts"])
            course = (row["course"] or "-") + (" (SWITCHED)" if switched(row) else "")
            print(f"    {label:<18} {course:<34} {names or '(' + str(row['empty_reason']) + ')'}")

    for r in results:
        for failure in r["failures"]:
            print(f"FAILED {r['label']}: {failure}")
    if any(r["failures"] for r in results):
        print("WARNING: some quizzes failed, so those runs' numbers are incomplete")


async def main(args) -> None:
    cases = load_cases(args.session, args.include_empty)[:args.limit]
    if not cases:
        raise SystemExit("no matching quizzes with a saved transcript")

    if args.dry_run:
        for c in cases:
            print(f"{c.quiz_id[:8]}  session {c.session_id[:8]}  {len(c.span.text.split()):>5} words  {c.topic!r}")
        print(f"\n{len(cases)} quizzes = {len(cases)} model calls per run, plus up to 2 per new course for syllabus variants")
        return

    client = make_client("smart")
    runs = [(v, i) for v in args.variant for i in range(1, args.runs + 1)]
    print(f"model={client.model}  quizzes={len(cases)}  runs={len(runs)} (in parallel)", flush=True)
    results = await asyncio.gather(*(replay(CountingClient(client), v, cases) for v, _ in runs))
    for (variant, i), result in zip(runs, results):
        result["label"] = f"{variant} #{i}"

    report(results)
    if args.out:
        Path(args.out).write_text(json.dumps(results, indent=2) + "\n")
        print(f"\nwrote {args.out}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--variant", nargs="+", choices=VARIANTS, default=["app"])
    parser.add_argument("--runs", type=int, default=1, help="runs per variant (results vary between runs)")
    parser.add_argument("--session", help="only sessions whose id starts with this")
    parser.add_argument("--limit", type=int, help="only the first N quizzes")
    parser.add_argument("--include-empty", action="store_true", help="also replay quizzes that have no saved questions")
    parser.add_argument("--dry-run", action="store_true", help="list the quizzes without calling the model")
    parser.add_argument("--out", help="write the results as JSON")
    asyncio.run(main(parser.parse_args()))
