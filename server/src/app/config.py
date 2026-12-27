from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

# .env lives at the repo root, three levels up from this file:
#   server/src/server/config.py -> server/src -> server -> <repo root>
ROOT_ENV = Path(__file__).resolve().parents[3] / ".env"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=ROOT_ENV, extra="ignore")

    database_url: str
    anthropic_api_key: str | None = None
    ollama_host: str = "http://localhost:11434"

    smart_provider: str = "anthropic"
    smart_model: str = "claude-sonnet-5"
    smart_timeout_s: float = 90.0    # adaptive thinking + 3 questions can run past 30s
    smart_max_tokens: int = 16000    # thinking counts toward max_tokens; 1024 truncates the JSON

    fast_provider: str = "anthropic"
    fast_model: str = "claude-haiku-5-5"
    fast_timeout_s: float = 60.0
    fast_max_tokens: int = 1024

    stt_provider: str = "groq"       # "mlx" (local, Apple Silicon only) or "groq" (hosted)
    stt_model: str = "mlx-community/whisper-large-v3-turbo"
    stt_language: str = "en"
    groq_api_key: str | None = None
    groq_stt_model: str = "whisper-large-v3-turbo"   # the same model as stt_model, hosted by Groq
    groq_timeout_s: float = 10.0    # much slower than stt_window_s and transcription falls behind
    # seconds of audio per transcription request. Groq's free plan allows 10 requests a minute:
    # 6.5 is the shortest that stays within it for ONE listener (6 can hit 11 when uploads bunch up)
    stt_window_s: float = 6.5

    # CheckpointGate timings, in lecture seconds. Short on purpose: frequent quizzes keep
    # the learner paying attention. Earliest topic-shift quiz = cooldown + one check.
    gate_cooldown_s: float = 120.0      # no checks or quizzes this soon after the last quiz
    gate_check_every_s: float = 30.0    # at most one topic-shift model call per this many seconds
    gate_force_s: float = 360.0         # force a "length" quiz if none happened for this long

    # "Quiz me now!" (#92)
    on_demand_min_s: float = 60.0       # audio needed since the recording started
    on_demand_reach_s: float = 150.0    # cover at least this much, even right after another quiz

    @property
    def sqlalchemy_url(self) -> str:
        """SQLAlchemy needs the driver named explicitly; we use psycopg (v3)."""
        if self.database_url.startswith("postgresql://"):
            return self.database_url.replace(
                "postgresql://", "postgresql+psycopg://", 1
            )
        return self.database_url


settings = Settings()
