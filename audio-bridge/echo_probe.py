"""Isolated speakerphone diagnostic. No voice provider or conversation."""
import asyncio
import json
import logging
import re
import shutil
import wave
from pathlib import Path

import numpy as np
from aiohttp import web

import voice_protocol as vp
from peer import REGISTRY, PeerSession, create_peer_connection, make_peer_id

ROOT = Path.home() / ".parley" / "echo-probe"
RATE = 16000
RUN = re.compile("[0-9a-f]{32}")
MAX_BYTES = 20 * RATE * 2


TAIL = RATE * 3 // 2
CAL = 27200
ESTIMATE = RATE // 4


RTC = ("A", "F", "J", "H", "H2", "G", "I", "B")
LOCAL = ("D", "C", "E")
sending = {}


def conditioning(key, speech):
    if key == "H":
        # Filter white noise with the long-term speech spectrum.
        blocks = speech.astype(float).reshape(-1, 800)
        power = np.mean(abs(np.fft.rfft(blocks * np.hanning(800)))**2, axis=0)
        white = np.random.default_rng(42).normal(size=3 * RATE)
        shape = np.interp(np.fft.rfftfreq(len(white)), np.fft.rfftfreq(800), power)
        samples = np.fft.irfft(np.fft.rfft(white) * np.sqrt(shape))
        level = -45
    else:
        # Two smoothly windowed rising test sweeps.
        t = np.arange(RATE) / RATE
        samples = np.concatenate([np.sin(2*np.pi*(hz*t + 70*t*t)) * np.sin(np.pi*t)**2
                                  for hz in (440, 580)])
        level = -25
    rms = np.sqrt(np.mean(samples**2))
    return np.rint(samples * (32768 * 10**(level/20) / max(rms, 1e-12))).astype("<i2")


def sequence(ref, key):
    """Padded PCM and speech spans relative to the first unpadded sample."""
    speech = np.frombuffer(ref, "<i2")[RATE:-RATE]
    if key in ("A", "B", *LOCAL):
        return ref, [(0, len(speech))]
    lengths, gap = {
        "F": ([3]*3, 4), "G": ([4]*2, 25), "J": ([.6]*5 + [6], 1.5)
    }.get(key, ([9], 0))
    speech = np.resize(speech, 9 * RATE)
    parts = [np.zeros(RATE, dtype="<i2")]
    if key in ("H", "H2"):
        parts.extend([conditioning(key, speech), parts[0]])
    spans = []
    cursor = 0
    for index, duration in enumerate(lengths):
        if index:
            parts.append(np.zeros(int(gap * RATE), dtype="<i2"))
        start = sum(map(len, parts)) - RATE
        count = round(duration * RATE)
        spans.append((start, start + count))
        parts.append(speech[cursor:cursor+count])
        cursor += count
    return np.concatenate(parts + [parts[0]]).astype("<i2").tobytes(), spans


def calibration():
    tone = (.1 * 32767 * np.sin(np.arange(3200) * np.pi / 8)).astype("<i2")
    return bytes(8000 * 2) + tone.tobytes() + bytes(RATE * 2)


def onset(y, rtc):
    """First sustained 1 kHz onset in 5 ms blocks. Only D can start late."""
    width = RATE // 200
    origin = 100 if rtc else 60
    blocks = y[:(origin + 305)*width].reshape(-1, width)
    power = np.mean(blocks**2, axis=1)
    tone = 2 * abs(np.fft.rfft(blocks, axis=1)[:, 5] / width)**2
    for i in range(origin if rtc else 20, origin + 301):
        # Require 25 ms of narrow-band energy 10 dB above broadband noise.
        floor = max(1e-9, power[:20].mean(), power[i-20:i].mean())
        peak = tone[i:i+5]
        if (peak > 10*floor).all() and (peak > .6*power[i:i+5]).all():
            return (i-origin)*width
    return None


def analyse(reference, mic, sample_rate, lag, source, spans=None):
    """Mono floats in full-scale units or signed int16. Reference has 1 s pads."""
    def samples(values):
        a = np.asarray(values)
        return a.astype(float) / (32768 if a.dtype.kind == "i" else 1)

    x, y = samples(reference), samples(mic)
    rate = sample_rate
    start, end = rate + lag, len(x) - rate + lag
    guard = rate // 5

    def db(a):
        return float(10 * np.log10(max(1e-12, np.mean(a * a))))

    # Leading silence may contain the pilot and its reverberation.
    # With a borrowed or estimated delay, speech could last until the
    # maximum round trip. WebRTC always supplies the full extra tail.
    quiet = end if source == "D" else len(x) - rate + int(1.5 * rate)
    if quiet + guard >= len(y):
        raise ValueError("Incomplete echo recording")
    noise = db(y[quiet + guard:])
    speech = y[start:end]
    original = x[rate:rate + len(speech)]

    def coherence(a, b):
        # Welch magnitude-squared coherence, averaged by reference power.
        # 32 ms Hann windows, 50% overlap. Silent bins contribute zero.
        width = min(len(a), max(2, round(.032 * rate)))
        window = np.hanning(width)

        def spectrum(signal):
            blocks = np.lib.stride_tricks.sliding_window_view(signal, width)[::width // 2]
            return np.fft.rfft(blocks * window)

        u, v = spectrum(a), spectrum(b)
        cross = abs(np.sum(u * v.conj(), axis=0)) ** 2
        power = np.sum(abs(v) ** 2, axis=0)
        shared = np.divide(cross, power, out=np.zeros_like(power), where=power > 0)
        return float(np.sum(shared) / max(1e-20, np.sum(abs(u) ** 2)))

    def segment(s):
        a, b = original[s], speech[s]
        level = db(b)
        return dict(level=level, above_noise=level - noise, coherence=coherence(a, b))

    hop = rate // 4
    profile = [db(speech[i:i+hop]) for i in range(0, len(speech), hop)]
    passages = []
    for left, right in spans or [(0, len(original))]:
        # Restart bins at each onset (J is not on a quarter-second grid).
        threshold = max(noise + 10, db(original[left:right]) - 40)
        cutoff = left
        for i in range(left, right, hop):
            stop = min(right, i + hop)
            if db(speech[i:stop]) > threshold:
                cutoff = stop
        passages.append(dict(start_s=left/rate, duration_s=(right-left)/rate,
                             threshold_dbfs=threshold,
                             converge_s=(cutoff-left)/rate if cutoff < right else None,
                             leak_dbfs=db(speech[left:cutoff]) if cutoff > left else None))

    return dict(profile_dbfs=profile, profile_step_ms=250, passages=passages,
                lag_source=source, delay_ms=1000 * lag / rate, noise=noise, overall=segment(slice(None)),
                first=segment(slice(rate // 2)), steady=segment(slice(rate // 2, None)))


def write_wav(path, data):
    with wave.open(str(path), "wb") as f:
        f.setparams((1, 2, RATE, 0, "NONE", ""))
        f.writeframes(data)


def reference(folder):
    if not (folder / "reference.wav").is_file():
        raise web.HTTPNotFound()
    with wave.open(str(folder / "reference.wav"), "rb") as f:
        return f.readframes(f.getnframes())


def table(folder):
    path = folder / "results.json"
    return json.loads(path.read_text()) if path.exists() else {}


def store(folder, rows):
    tmp = folder / "results.tmp"
    tmp.write_text(json.dumps(rows, indent=2, allow_nan=False))
    tmp.replace(folder / "results.json")


def measure(folder, ref, variants, spans):
    x = np.frombuffer(ref, "<i2")
    rtc = variants[0] in RTC
    signals, delays = {}, {}
    for key in variants:
        path = folder / (key + ".wav")
        if path.exists():
            with wave.open(str(path), "rb") as f:
                y = np.frombuffer(f.readframes(f.getnframes()), "<i2") / 32768.
            signals[key] = y[CAL:] if rtc else y
            if rtc or key == "D":
                delays[key] = onset(y, rtc)
    rows = {}
    for key, y in signals.items():
        source = next((k for k in (key, *variants) if delays.get(k) is not None), None)
        if not rtc and source is None:
            continue
        rows[key] = analyse(x, y, RATE, delays.get(source, ESTIMATE), source or "alignment estimated", spans)
    return rows


async def save(folder, variant, ref, data):
    write_wav(folder / (variant + ".wav"), data)
    variants = ("A", "B") if variant in ("A", "B") else LOCAL if variant in LOCAL else (variant,)
    ref, spans = sequence(ref, variant)
    # Recompute an earlier estimated row when its sibling supplies a lag.
    measured = await asyncio.to_thread(measure, folder, ref, variants, spans)
    rows = table(folder)
    for key in variants:
        old = rows.pop(key, {})
        if key in measured:
            rows[key] = measured[key]
            if "device" in old:
                rows[key]["device"] = old["device"]
        elif "device" in old:
            rows[key] = {"device": old["device"]}
    for variant_id, row in rows.items():
        if variant_id not in ("A", "B", "I", *LOCAL) or "overall" not in row:
            continue
        for key in ("overall", "first", "steady"):
            row[key].pop("erle", None)
            if "overall" in rows.get("D", {}):
                row[key]["erle"] = rows["D"][key]["level"] - row[key]["level"]
    store(folder, rows)
    if variant == "D" and variant not in measured:
        raise web.HTTPUnprocessableEntity(reason="No reliable baseline pilot")
    return rows


async def upload(request):
    run, variant = request.match_info["run"], request.match_info["variant"]
    if not RUN.fullmatch(run):
        raise web.HTTPBadRequest()
    folder = ROOT / run
    if variant == "results":
        if not (folder / "results.json").is_file():
            raise web.HTTPNotFound()
        if request.can_read_body:
            if request.content_length is None:
                raise web.HTTPLengthRequired()
            if request.content_length > 4096:
                raise web.HTTPBadRequest()
            try:
                device = await request.json()
            except ValueError as error:
                raise web.HTTPBadRequest() from error
            rows = table(folder)
            if (not isinstance(device, dict) or not isinstance(device.get("variant"), str)
                    or device["variant"] not in RTC + LOCAL
                    or ("ok" in device and not isinstance(device["ok"], bool))
                    or (device["variant"] not in rows and device.get("ok") is not False)):
                raise web.HTTPBadRequest()
            rows.setdefault(device["variant"], {})["device"] = device
            store(folder, rows)
        headers = {}
        if run in sending:
            elapsed = asyncio.get_running_loop().time() - sending[run]
            headers["X-Probe-Speech-Ms"] = str(round(1000 * elapsed - 2700))
        return web.json_response(table(folder), headers=headers)
    # The bridge also accepts large meetings. Bound this route before buffering.
    data = bytearray()
    async for chunk in request.content.iter_chunked(65536):
        if len(data) + len(chunk) > MAX_BYTES:
            raise web.HTTPRequestEntityTooLarge(max_size=MAX_BYTES, actual_size=len(data) + len(chunk))
        data.extend(chunk)
    if len(data) % 2 or len(data) < 4 * RATE * 2:
        raise web.HTTPBadRequest()
    if variant == "reference":
        if any(data[:2*RATE]) or any(data[-2*RATE:]) or not any(data):
            raise web.HTTPBadRequest()
        ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            folder.mkdir(mode=0o700)
        except FileExistsError:
            raise web.HTTPConflict()
        write_wav(folder / "reference.wav", data)
        (folder / "results.json").write_text("{}")
        runs = [p for p in ROOT.iterdir() if RUN.fullmatch(p.name) and (p / "reference.wav").is_file()]
        for old in sorted(runs, key=lambda p: (p / "reference.wav").stat().st_mtime_ns, reverse=True)[10:]:
            shutil.rmtree(old)
        return web.json_response({})
    if variant not in ("C", "D", "E"):
        raise web.HTTPBadRequest()
    ref = reference(folder)
    if abs(len(data) - len(ref) - 2 * TAIL) > RATE * 2:
        raise web.HTTPBadRequest()
    return web.json_response(await save(folder, variant, ref, data))


async def offer(payload):
    from aiortc import RTCSessionDescription
    from tts_bridge import PCMTrack

    run, variant = payload.get("run_id", ""), payload.get("variant")
    if not isinstance(run, str) or not RUN.fullmatch(run) or variant not in RTC:
        raise web.HTTPBadRequest()
    folder = ROOT / run
    ref = reference(folder)
    pc = create_peer_connection()
    peer = PeerSession(peer_id=make_peer_id(), mode="probe", pc=pc)
    playback, _ = sequence(ref, variant)
    signal = calibration() + playback
    output = PCMTrack(max_frames=len(signal) // PCMTrack.frame_bytes + 1)
    try:
        await pc.setRemoteDescription(RTCSessionDescription(sdp=payload["sdp"], type="offer"))
        tracks = [r.track for r in pc.getReceivers() if r.track and r.track.kind == "audio"]
        if len(tracks) != 1:
            raise ValueError("expected duplex audio")
        pc.addTrack(output)
        await pc.setLocalDescription(await pc.createAnswer())
        await REGISTRY.add(peer)
    except (ValueError, TypeError) as error:
        await pc.close()
        raise web.HTTPBadRequest() from error
    except BaseException:
        await pc.close()
        raise

    async def record():
        from av.audio.resampler import AudioResampler
        mono = AudioResampler(format="s16", layout="mono", rate=RATE)
        data = bytearray()
        # Start the padded signal only once the uplink is flowing.
        frame = await tracks[0].recv()
        # Anchor zero to the paced sender, not the offer or enqueue time.
        sent = asyncio.Event()
        def started(_):
            if variant == "I":
                sending[run] = asyncio.get_running_loop().time()
            sent.set()
            output.on_frame = None

        output.on_frame = started
        for i in range(0, len(signal), output.frame_bytes):
            output.feed(signal[i:i + output.frame_bytes])
        while True:
            frame = await tracks[0].recv()
            if not sent.is_set():
                continue
            for out in mono.resample(frame):
                data.extend(out.to_ndarray().tobytes())
            if len(data) >= len(signal) + 2 * TAIL:
                break
        await save(folder, variant, ref, bytes(data))

    async def lifecycle():
        try:
            await asyncio.wait_for(record(), timeout=60)
        except Exception:
            logging.getLogger(__name__).warning("Probe ended early", exc_info=True)
        finally:
            if variant == "I":
                sending.pop(run, None)
            await REGISTRY.evict(peer.peer_id)

    task = asyncio.create_task(lifecycle())

    @pc.on("connectionstatechange")
    def changed():
        if pc.connectionState in ("closed", "failed") and not task.done():
            if asyncio.current_task() is not task:
                task.cancel()

    return web.json_response(vp.answer(peer.peer_id, pc.localDescription.sdp, "probe"))
