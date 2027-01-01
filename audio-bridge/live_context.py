"""Live admission. Only LiveConfig.from_env reads process settings."""
import os
import re
import urllib.parse
from dataclasses import dataclass, field
from typing import Dict, Mapping, Optional

from agent_turn import DEFAULT_TIMEOUT_S
from config import ProviderSpec
import live_cues

DEFAULT_TRANSCRIBE_MODEL = "gpt-transcribe"


@dataclass(frozen=True)
class LiveConfig:
    url: str = ""
    api_key: Optional[str] = field(default=None, repr=False)
    model: Optional[str] = None
    voice: Optional[str] = None
    transcribe_model: Optional[str] = DEFAULT_TRANSCRIBE_MODEL
    agent_timeout_s: float = DEFAULT_TIMEOUT_S
    # PARLEY_LIVE_RECORD=0 exists for tests and for a deployment that
    # has no proxy capture API; the call UI says when a call is recorded.
    record: bool = True
    save: str = "text"
    meeting: Optional[str] = None  # agent label

    assists: str = ""
    cleaned: bool = False
    owner: str = ""
    audit: str = "separate"
    # How much of an agent's answer the voice says (sage_assist's word budgets; the chat
    # always keeps the whole answer). None leaves the library default; 0 turns shaping off.
    spoken_words: Optional[int] = None
    long_spoken_words: Optional[int] = None
    long_parts: Optional[int] = None  # parts a long-form answer is read on in
    decider_url: str = ""
    decider_model: str = "hermes"
    token: Optional[str] = field(default=None, repr=False)
    lead_s: float = 1.5
    dump_dir: Optional[str] = None
    # False: do not take a client's word that its echo is already cancelled;
    # the voice server cancels echo itself for every call and meeting.
    trust_client_echo: bool = True
    # A call opens with a short spoken line (greeting.py). Off: the client
    # sounds a ready tone instead (live_cues.py). PARLEY_LIVE_GREETING=1.
    greeting: bool = False
    # Clients that do not declare callCues get the ready and answer cues
    # rendered into the call audio, and no `answering` event (live_cues.py).
    # PARLEY_LIVE_LEGACY_CUES=0: render nothing for them, send `answering`.
    legacy_cues: bool = True

    @classmethod
    def from_env(cls, environ: Optional[Mapping[str, str]] = None, *, save=None, meeting=None) -> "LiveConfig":
        env = os.environ if environ is None else environ

        def get(name: str) -> Optional[str]:
            value = (env.get(name) or "").strip()
            return value or None

        transcribe = get("PARLEY_LIVE_TRANSCRIBE_MODEL") or DEFAULT_TRANSCRIBE_MODEL
        try:
            timeout = float(get("PARLEY_LIVE_AGENT_TIMEOUT_S") or DEFAULT_TIMEOUT_S)
        except ValueError:
            timeout = DEFAULT_TIMEOUT_S
        try:
            lead_s = float(get("PARLEY_STT_LEAD_S") or 1.5)
        except ValueError:
            lead_s = 1.5
        platform = env.get("PARLEY_PLATFORM_URL", "").rstrip("/")
        audit = (get("PARLEY_LIVE_AUDIT") or "separate").lower()

        def words(name: str) -> Optional[int]:
            try:
                value = int(get(name) or "")
            except ValueError:
                return None
            return value if value >= 0 else None

        return cls(
            assists=env.get("PARLEY_LIVE_ASSISTS", ""),
            cleaned=env.get("PARLEY_STT_CLEANED") == "1",
            owner=get("PARLEY_OWNER_LABEL") or "",
            audit=audit if audit in ("merged", "shadow") else "separate",
            spoken_words=words("PARLEY_LIVE_SPOKEN_WORDS"),
            long_spoken_words=words("PARLEY_LIVE_LONG_SPOKEN_WORDS"),
            long_parts=words("PARLEY_LIVE_LONG_PARTS"),
            decider_url=env.get("PARLEY_LIVE_DECIDER_URL") or (platform + "/v1/llm" if platform else ""),
            decider_model=env.get("PARLEY_LIVE_DECIDER_MODEL") or "hermes",
            token=env.get("PARLEY_PLATFORM_TOKEN"),
            lead_s=lead_s,
            dump_dir=env.get("PARLEY_LIVE_DUMP_DIR"),
            trust_client_echo=(get("PARLEY_LIVE_TRUST_CLIENT_ECHO") or "1").lower() not in ("0", "false", "no", "off"),
            greeting=(get("PARLEY_LIVE_GREETING") or "0").lower() in ("1", "true", "yes", "on"),
            legacy_cues=(get("PARLEY_LIVE_LEGACY_CUES") or "1").lower() not in ("0", "false", "no", "off"),
            url=get("PARLEY_LIVE_URL") or "",
            api_key=get("PARLEY_LIVE_API_KEY"),
            model=get("PARLEY_LIVE_MODEL"),
            voice=get("PARLEY_LIVE_VOICE"),
            transcribe_model=None if transcribe.lower() == "none" else transcribe,
            agent_timeout_s=timeout,
            meeting=meeting,
            save="off" if meeting else (save if save in ("full", "off") else "text"),
            record=(get("PARLEY_LIVE_RECORD") or "1").lower() not in ("0", "false", "no", "off"),
        )

    @property
    def off_record(self) -> bool:
        # Meetings own their recording and use save=off on the voice socket.
        return self.save == "off" and not self.meeting

    @property
    def configured(self) -> bool:
        return bool(self.url)

    def ws_url(self, record: bool = False) -> str:
        """The connection URL: http(s) is read as ws(s), and the model is
        added as ``?model=`` unless the URL already names one. ``record``
        asks the voice server to keep its own trace of the session (only for
        calls whose audio the owner chose to keep for troubleshooting)."""
        url = self.url
        if record:
            url += ("&" if "?" in url else "?") + "record=1"
        if url.startswith("http://"):
            url = "ws://" + url[len("http://"):]
        elif url.startswith("https://"):
            url = "wss://" + url[len("https://"):]
        if self.model:
            parts = urllib.parse.urlsplit(url)
            query = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
            if not any(k == "model" for k, _ in query):
                query.append(("model", self.model))
                url = urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query)))
        return url

    def headers(self) -> Dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}

    def host(self) -> str:
        """For log lines: where, never with what."""
        parts = urllib.parse.urlsplit(self.ws_url())
        return f"{parts.scheme}://{parts.netloc}{parts.path}"


@dataclass(frozen=True)
class Identity:
    label: str = ""
    aliases: tuple[str, ...] = ()
    about: str = ""
    speak: str = "addressed"

    def updated(self, payload: Mapping) -> "Identity":
        name = payload.get("agentLabel")
        aliases = payload.get("agentAliases")
        about = payload.get("agentAbout")
        speak = payload.get("meetingAgentSpeak")
        return Identity(
            name.strip()[:64] if isinstance(name, str) else self.label,
            tuple(n.strip()[:64] for n in aliases[:8] if isinstance(n, str) and n.strip())
            if isinstance(aliases, list) else self.aliases,
            about.strip()[:1000] if isinstance(about, str) else self.about,
            speak if speak in ("free", "addressed") else self.speak,
        )


@dataclass(frozen=True)
class StartContext:
    config: LiveConfig
    peer_id: str
    chat_id: Optional[str] = None
    proxy_url: Optional[str] = None
    capture_id: Optional[str] = None
    meeting_url: Optional[str] = None
    recorder_ms: int = 0
    echo_cancelled: bool = False
    identity: Identity = Identity()
    stt_spec: Optional[ProviderSpec] = None
    muted: bool = False
    client_echo_cancelled: bool = False
    # Who sounds the call's cues: live_cues.STREAM, OUTPUT or LEGACY.
    call_cues: str = ""

    @classmethod
    def admit(cls, config, peer_id, payload, *, chat_id=None, proxy_url=None, stt_spec=None, muted=False):
        capture = payload.get("capture_id")
        if not isinstance(capture, str) or not re.fullmatch(r"cap_[0-9]+_[0-9a-f]{6}", capture):
            capture = None
        url = None
        if config.meeting and proxy_url and capture:
            url = f"{proxy_url.rstrip('/')}/api/parley/captures/{capture}/transcript"
        offset = payload.get("recorder_ms")
        declared = payload.get("echoCancelled") is True
        return cls(config, peer_id, chat_id, proxy_url, capture, url,
                   offset if isinstance(offset, int) and 0 <= offset < 2**53 else 0,
                   declared and config.trust_client_echo, Identity(config.meeting or "").updated(payload),
                   stt_spec, muted, client_echo_cancelled=declared,
                   call_cues=live_cues.mode(payload.get("callCues")))
