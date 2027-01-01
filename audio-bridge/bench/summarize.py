"""One line per bench result file, for tallying runs. Read-only.

    python -m bench.summarize <dir> [<dir> ...]     (from audio-bridge/)
    python audio-bridge/bench/summarize.py <dir>

Each ``*.json`` under the directories (a run's ``result.json``, or copies of them)
is re-evaluated from its own trace with the current rules (bench/handover.py,
bench/answer_words.py), so older results are judged by the words too. Columns:

    file  scenario  silenced (count, seconds played, fragment text)  outcome
          heard answer text  answer-to-speech  false interrupts

A file with several hand-overs prints one line per hand-over; a file without any
prints its silenced replies and ``-`` for the rest. The scripted answer is the
scenario's (stored in the result as ``agent`` since 2027-01-01); an older result
is compared with what the backend returned for the call (its completion row).
"""
import json
import sys
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bench import handover  # noqa: E402


def scenario_of(path, result):
    if result.get("scenario"):
        return result["scenario"]
    if path.name == "result.json":
        return path.parent.name
    # Copies named <route>-<scenario>-<n>.json.
    stem, route = path.stem, result.get("route") or ""
    if route and stem.startswith(route + "-"):
        stem = stem[len(route) + 1:]
    return stem.rsplit("-", 1)[0] if stem.rsplit("-", 1)[-1].isdigit() else stem


def evaluate(result):
    """(handover summary, cuts marked, false interrupts) from a saved result, without changing it."""
    trace = result.get("events") or []
    cuts = [dict(c) for c in result.get("cuts") or []]
    handover.mark_silenced_cuts(trace, cuts, result)
    agent = result.get("agent")
    summary = handover.summarize(trace, result, result.get("rows") or [], "", agent=agent if agent else None)
    return summary, cuts, sum(bool(c.get("false")) for c in cuts)


def _silenced(entries):
    if not entries:
        return "silenced 0"
    return f"silenced {len(entries)} (" + "; ".join(f"{x['played_s']:.2f}s {x['text']!r}" for x in entries) + ")"


def lines(path):
    result = json.loads(Path(path).read_text())
    summary, _cuts, false = evaluate(result)
    name = scenario_of(Path(path), result)
    if not summary["handovers"]:
        return [" | ".join([Path(path).name, name, _silenced(summary["silenced"]), "-", "-", "-",
                            f"false interrupts {false}"])]
    out = []
    for h in summary["handovers"]:
        to_speech = "-" if h["answer_to_speech_s"] is None else f"{h['answer_to_speech_s']:.2f}s"
        words = h.get("words") or {}
        judged = f" [{words.get('rule')}, score {words.get('score')}]" if words else ""
        out.append(" | ".join([Path(path).name, name, _silenced(h["silenced"]), h["outcome"] + judged,
                               f"heard {h['heard']!r}" if h["heard"] is not None else "heard -",
                               f"answer-to-speech {to_speech}", f"false interrupts {false}"]))
    return out


def main(argv):
    if not argv:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    files = []
    for arg in argv:
        p = Path(arg)
        files += sorted(p.rglob("*.json")) if p.is_dir() else [p]
    for f in files:
        try:
            for line in lines(f):
                print(line)
        except (ValueError, KeyError, TypeError) as error:
            print(f"{f.name} | unreadable: {type(error).__name__}: {error}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
