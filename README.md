# Frizz
A learning reinforcement tool that quizzes you on the lecture you're watching, as you watch it, and adapts questions based on what you already know.

*Named after a certain teacher with a magical school bus.*

## The Problem
In a classroom, a teacher stops to check understanding: they ask questions, notice confusion, and revisit weak spots. 

This classic teaching method is lost in recorded online lectures, which tend to be unengaging and forgettable. There is nothing that makes you actively recall what you just heard.

## How It Works
A small expandable window that lives in your MacBook's notch as a small Dynamic Island-style strip that expands into a panel on demand or when a quiz is ready. On Macs without notch, it floats as a capsule right under the menu bar. 
It:
1. Listens to your Mac's system audio and transcribes it.
2. Detects topic changes.
3. At a natural checkpoint (a topic shift, or enough new material), pauses the video and asks a question grounded in what was just said.
4. Grades your answer and updates a mastery Elo score for each concept.
5. Adapts future questions to reinforce topics you're still weak on.

**Why system audio?**
- Platform APIs (like YouTube's) lock functionality to one site. Capturing system audio makes it universal to all websites, recorded lectures and meetings, etc.

## Stack
- **Audio ingestion:** Apple ScreenCaptureKit
- **Transcription:** Whisper large-v3-turbo, hosted by Groq (or run locally on Apple Silicon with MLX)
- **LLMs:** Claude Sonnet 5 for question generation and grading; Claude Haiku 5.5 for topic-shift detection (or Qwen2.5:7b, run locally via Ollama)
- **Backend:** FastAPI, SQLAlchemy, Alembic
- **Data:** Postgres (pgvector is set up for future embedding search)
- **Frontend:** Electron.js (Node.js), Swift helpers
- **Cloud:** AWS EC2, running Docker Compose with Caddy for HTTPS

## Design Decisions
- **Grounded questions.** Questions are generated only from the transcript of what was actually said, so the LLM quizzes you on the lecture, not on whatever it thinks the topic should contain.
- **Checkpoints before timers.** Quizzes trigger on topic shifts, so questions land at natural breaks. A cooldown keeps them from coming too often, and if no shift is found for a while (6 minutes by default), a quiz triggers anyway.
- **Elo-style mastery per concept.** Each answer updates a score for (you, concept), weighted by how surprising the result is given your current score. Future questions favor weak concepts and get harder on ones you know well.
- **Swappable models.** A provider-agnostic model layer routes each task to a model that fits it: a small, fast one for frequent topic-shift checks, a stronger one for questions and grading. Providers are set in `.env`, so transcription and topic-shift detection can run hosted or locally without code changes.
- **Shared concepts across lectures.** Concepts are matched by normalized name, so "Gradient Descent" in one video and "gradient descent" in another share one mastery score. Matching by embedding similarity, to also catch variants like "GD", is planned.

## Local Setup

**Requirements**
- A Mac with Apple Silicon
- Docker
- Python 3.13+
- Node.js 22.12+
- Xcode Command Line Tools, for `swiftc` (`xcode-select --install`)
- An [Anthropic API key](https://platform.claude.com/) (questions, grading, topic shifts) and a [Groq API key](https://console.groq.com/) (transcription)

### 1. Clone and configure
```bash
git clone https://github.com/bgao8/Learning-Reinforcement.git
cd Learning-Reinforcement
```

Create a `.env` file in the repo root:
```bash
DATABASE_URL=postgresql://dev:dev@localhost:5432/learning
ANTHROPIC_API_KEY=your-anthropic-key
GROQ_API_KEY=your-groq-key
```

### 2. Start the database
```bash
docker compose up -d
```

### 3. Start the backend
```bash
cd server
python3.13 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pip install -e .
alembic upgrade head
```

Set `EMAIL` and `user_name` in `server/scripts/seed.py` to your own, then create your user and a device token:
```bash
python scripts/seed.py
python scripts/create_token.py --email you@example.com --label "MacBook"
```
The token (`frz_...`) is printed only once, so save it. It expires after 30 days without use.

Start the API, and leave it running:
```bash
uvicorn app.main:app --reload
```
http://127.0.0.1:8000/health should return `{"status":"ok"}`.

### 4. Start the app
In a second terminal, from the repo root:
```bash
cd client
npm install
npm run build:native
FRIZZ_TOKEN=frz_your_token npm start
```
The client doesn't read `.env`, so pass the token on the command line or export it in your shell. To use a server other than `http://127.0.0.1:8000`, set `FRIZZ_API_URL` the same way.

### 5. Grant macOS permissions
In **System Settings > Privacy & Security**, allow the app you launched from (e.g. Terminal) under:
- **Screen & System Audio Recording:** required to hear the lecture.
- **Accessibility:** lets Frizz pause and resume the video. Quizzes still work without it.

Quit and reopen your terminal app, then run the last command from step 4 again. Play a lecture, click the island at the top of your screen (or press `Cmd+Shift+K`) to open the panel, and start listening.

### Optional: use less data, or run offline
Settings files in the repo root switch where the models run. Each one holds only what differs from `.env`, and is ignored by git, so create the ones you need.

`.env.travel` transcribes on your Mac (Apple Silicon only) and still uses Claude, so no audio is uploaded:
```bash
STT_PROVIDER=mlx
```

`.env.offline` runs everything on your Mac:
```bash
STT_PROVIDER=mlx
HF_HUB_OFFLINE=1
FAST_PROVIDER=ollama
FAST_MODEL=qwen2.5:7b
SMART_PROVIDER=ollama
SMART_MODEL=qwen2.5:7b
```

While you still have internet, use `.env.travel` once so the Whisper model downloads, and run `ollama pull qwen2.5:7b`. Then, from `server/`, start the backend with one of them:
```bash
uvicorn app.main:app --reload --env-file ../.env.travel
uvicorn app.main:app --reload --env-file ../.env.offline   # run `OLLAMA_CONTEXT_LENGTH=8192 ollama serve` first
```
Offline quizzes are weaker: the prompts are tuned for Claude, and some have no usable questions.

### Run the tests
From `server/`, with the virtual environment active:
```bash
pip install pytest
pytest -m "not slow"
```
Tests that need the database are skipped if Postgres isn't running.

## MVP Roadmap
- [x] **Housekeeping:** repo hygiene, audio-capture spike (GO: native ScreenCaptureKit loopback, no BlackHole)
- [x] **Foundations:** Electron app, overlay window, Postgres + pgvector, agent framework basics (provider-agnostic model client: Anthropic + local)
- [x] **Pipeline:** agent loop + tracing, chunked audio upload, Whisper transcription with silence filtering, rolling transcript buffer
- [x] **Quiz loop:** checkpoint detection, grounded question generation, media-key pause, question card UI, LLM grading
- [x] **Adaptation:** concept extraction + dedup, Elo mastery, adaptive prompting
- [ ] **Quality & polish:** eval harness (grader agreement, groundedness, local vs. API model comparison), SM-2 review mode (stretch), architecture diagram + demo

**Done when:** a 20-minute lecture produces grounded questions at sensible points, results persist, and the next session adapts.

## Status
**MVP in progress.**
The core loop works end to end. App listens to a video, detects topic shifts, generates a quiz and pops up a quiz card, pauses playback, grades each answer, updates concept Elo, and resumes playback.

macOS on Apple Silicon only. The Electron client lives in `client/`, the FastAPI backend in `server/`. See [Local Setup](#local-setup) to run it.
