"""Score jobs/filing.py on the questions already saved in the DB, against evals/concept_pairs.json.

Run from server/ with the venv active and Postgres running:
    python scripts/eval_filing.py --runs 3 --out /tmp/filing.json
    python scripts/eval_filing.py --score /tmp/v5.json     # score saved results, no model calls;
                                                           # also takes eval_concepts.py results

Quizzes are filed oldest first, starting from no known concepts, as in real use. The questions are
the same every run, so differences come from the filing alone. One small (billed) model call per
quiz; runs go in parallel. Nothing is written to the DB.

found: labeled pairs that share a concept, out of the should_share pairs where both quizzes got one.
wrong: pairs that share a concept but must not (different fields, or listed in must_not_share).
"""
import argparse
import asyncio
import json
import time
from collections import defaultdict
from itertools import combinations
from pathlib import Path

from sqlalchemy import select

from app.db.models import Question, Quiz, Session
from app.db.session import SessionLocal
from app.jobs.filing import QuestionToFile, file_questions
from app.jobs.questions import concept_key
from app.llm import make_client

PAIRS = json.loads((Path(__file__).parent.parent / "evals" / "concept_pairs.json").read_text())


def load_quizzes() -> list[dict]:
    query = (
        select(Quiz, Session, Question)
        .join(Session, Session.session_id == Quiz.session_id)
        .join(Question, Question.quiz_id == Quiz.quiz_id)
        .order_by(Quiz.triggered_at, Question.created_at, Question.question_id)
    )
    quizzes = {}
    with SessionLocal() as db:
        for quiz, sess, question in db.execute(query):
            entry = quizzes.setdefault(quiz.quiz_id, {
                "quiz_id": str(quiz.quiz_id), "session_id": str(sess.session_id), "user_id": str(sess.user_id),
                "title": sess.title, "topic": quiz.topic, "questions": [],
            })
            entry["questions"].append(QuestionToFile(question.prompt, question.answer_key or ""))
    return list(quizzes.values())


async def run(client, quizzes: list[dict]) -> dict:
    known: dict[str, dict[str, list[str]]] = defaultdict(dict)   # user -> course -> concepts
    courses: dict[str, str] = {}                                 # session -> its course so far
    rows, failures, times = [], [], []
    for quiz in quizzes:
        shelf = known[quiz["user_id"]]
        seen = {concept_key(c) for concepts in shelf.values() for c in concepts}
        started = time.perf_counter()
        try:
            filing = await file_questions(
                client, quiz["questions"], shelf, quiz["title"], quiz["topic"], courses.get(quiz["session_id"])
            )
        except Exception as e:
            failures.append(f"{quiz['quiz_id'][:8]} {type(e).__name__}: {e}")
            if len(failures) == 3:   # bad key, no credit, API down: don't keep going
                break
            continue
        times.append(time.perf_counter() - started)
        courses[quiz["session_id"]] = filing.course
        picked = {concept_key(c): c for c in filing.concepts if concept_key(c)}
        for key, name in picked.items():
            if key not in seen:
                shelf.setdefault(filing.course, []).append(name)
        rows.append({
            "quiz_id": quiz["quiz_id"], "title": quiz["title"], "topic": quiz["topic"], "course": filing.course,
            "concepts": [{"name": n, "source": "old" if k in seen else "new"} for k, n in picked.items()],
        })
    return {"quizzes": rows, "failures": failures, "mean_s": round(sum(times) / len(times), 1) if times else 0.0}


def score(rows: list[dict]) -> dict:
    concepts = {r["quiz_id"][:8]: {concept_key(c["name"]) for c in r["concepts"]} for r in rows}
    concepts = {quiz: names for quiz, names in concepts.items() if names}
    field = {quiz: name for name, ids in PAIRS["fields"].items() for quiz in ids}
    should = [(a, b) for a, b, _ in PAIRS["should_share"] if a in concepts and b in concepts]
    banned = {frozenset(p[:2]) for p in PAIRS["must_not_share"]}
    wrong = [
        (a, b) for a, b in combinations(concepts, 2)
        if concepts[a] & concepts[b] and (field[a] != field[b] or frozenset((a, b)) in banned)
    ]
    return {
        "found": sum(bool(concepts[a] & concepts[b]) for a, b in should), "possible": len(should),
        "missed": [f"{a}/{b}" for a, b in should if not concepts[a] & concepts[b]],
        "wrong": [f"{a}/{b}: {', '.join(sorted(concepts[a] & concepts[b]))}" for a, b in wrong],
        "concepts": len(set().union(*concepts.values())) if concepts else 0,
        "courses": len({r["course"] for r in rows if r["course"]}),
        "no_concept": len(rows) - len(concepts),
    }


def report(results: list[dict]) -> None:
    for r in results:
        s = r["score"] = score(r["quizzes"])
        print(f"{r['label']:<12} found {s['found']}/{s['possible']}  wrong {len(s['wrong'])}  "
              f"concepts {s['concepts']}  courses {s['courses']}  no concept {s['no_concept']}")
        for pair in s["missed"]:
            print(f"    missed {pair}")
        for pair in s["wrong"]:
            print(f"    WRONG  {pair}")
        for failure in r.get("failures", []):
            print(f"    FAILED {failure}")


async def main(args) -> None:
    if args.score:
        results = json.loads(Path(args.score).read_text())
        report(results)
        return

    quizzes = load_quizzes()
    client = make_client("smart")
    print(f"model={client.model}  quizzes={len(quizzes)}  runs={args.runs} (in parallel)\n", flush=True)
    results = await asyncio.gather(*(run(client, quizzes) for _ in range(args.runs)))
    for i, r in enumerate(results, 1):
        r["label"] = f"filing #{i}"
    report(results)
    print(f"mean call: {', '.join(str(r['mean_s']) + 's' for r in results)}")

    print("\nPer quiz (+ = first use of that concept in the run):")
    for quiz in quizzes:
        print(f"\n{quiz['quiz_id'][:8]}  {quiz['title'] or '(untitled)'}  |  {quiz['topic']}")
        for r in results:
            for row in r["quizzes"]:
                if row["quiz_id"] == quiz["quiz_id"]:
                    names = ", ".join(("+" if c["source"] == "new" else "") + c["name"] for c in row["concepts"])
                    print(f"    {row['course']:<28} {names or '(none)'}")
    if args.out:
        Path(args.out).write_text(json.dumps(results, indent=2) + "\n")
        print(f"\nwrote {args.out}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument("--out", help="write the results as JSON")
    parser.add_argument("--score", help="score a results file instead of calling the model")
    asyncio.run(main(parser.parse_args()))
