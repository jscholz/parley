/**
 * @fileoverview Settings — persist, hydrate, apply. One source of truth.
 */

import { bindAgentProfile } from './config.ts';
import { icon } from './ui/icons.ts';
import { choiceRow } from './ui/menuRows.ts';
import { applySearch } from './settings/search.ts';
import { vocabularySummary } from './settings/voiceSummary.ts';
import * as backend from './backend.ts';
import * as agentSettings from './agentSettings.ts';
import * as tasksSettings from './tasksSettings.ts';
import * as usageSettings from './usageSettings.ts';
import * as skillsSettings from './skillsSettings.ts';
import * as memorySettings from './memorySettings.ts';
import * as statusSettings from './statusSettings.ts';
import { supports } from './capabilities.ts';
import { isDevMode, setDevMode } from './util/devMode.ts';
import * as storageSettings from './storageSettings.ts';
import * as speechSettingsUi from './speechSettingsUi.ts';
import { log } from './util/log.ts';
import {
  isPushSupported,
  getActiveSubscription,
  subscribe as pushSubscribe,
  unsubscribe as pushUnsubscribe,
  getPermission as getPushPermission,
} from './notifications/index.ts';
import { clearAllUnread, totalUnreadCount } from './notifications/badge.ts';
import * as activityStore from './notifications/activityStore.ts';
import { apiUrl } from './apiBase.ts';

const STORAGE_KEY = 'parley.settings.v2';
// Last-good snapshot of the SYNCED settings (parley.db-backed). Written
// after every successful /prefs read so the next boot can hydrate synced
// values synchronously from localStorage instead of awaiting the network —
// see load() / revalidate().
const SYNCED_CACHE_KEY = 'parley.synced.cache.v1';

// Model state — tracked separately from user settings (lives in openclaw
// config on the gateway, not in localStorage). Re-fetched on panel open
// and on a background poll so CLI-side changes reflect in the UI.
const modelState = {
  /** @type {string|null} */   current: null,
  /** @type {Array<Object>}  */ catalog: [],
};

type ModelHandlers = {
  onModelChange?: (ref: string, catalog: Object[], opts?: { silent?: boolean }) => void;
  reloadKeyterms?: () => void;
};
let modelHandlers: ModelHandlers = {};
let modelPollTimer: ReturnType<typeof setInterval> | null = null;

export function getCurrentModel() { return modelState.current; }
export function getModelCatalog() { return modelState.catalog; }
export function getCurrentModelEntry() {
  return modelState.catalog.find(e => e.id === modelState.current) || null;
}
/** Force a model-state refresh (e.g. after gateway reconnect). */
export function refreshModels() { return refreshModelState(); }

/** Stable fingerprint of a catalog so we can skip the full DOM rebuild
 *  when polling returns the same data. The dropdown gets re-rendered
 *  from scratch otherwise — `sel.innerHTML = ''` collapses the element
 *  height, then the re-population grows it back. With the catalog
 *  endpoint polling every 30s plus the post-set-model verify storm
 *  during a gateway restart, the user sees a high-frequency vertical
 *  jitter as the panel re-flows. Fingerprinting kills that. */
function catalogFingerprint(entries: any[]): string {
  // id list is enough — names, modalities, group tags don't drive the
  // <option> set's STRUCTURE, only its content (and we re-set sel.value
  // anyway). Sort to absorb backend ordering instability.
  return entries.map(e => e.id).sort().join('|');
}
let lastRenderedFingerprint = '';

async function refreshModelState() {
  const [catalog, current] = await Promise.all([
    backend.listModels(),
    backend.getCurrentModel(),
  ]);

  // Empty catalog usually means the gateway wasn't ready — don't clobber the
  // existing dropdown (HTML default "Loading…" or previously-populated list).
  if (catalog.length === 0) return;

  const wasInitial = modelState.current === null;
  const changed = current && current !== modelState.current;
  modelState.catalog = catalog;
  if (current) modelState.current = current;

  const sel = document.getElementById('set-model') as HTMLSelectElement | null;
  if (sel) {
    // Catalog unchanged from the last render? Just update the selection
    // and bail — avoids the wipe-and-rebuild flicker on rapid polls.
    const fp = catalogFingerprint(catalog) + '|' + (current || '');
    if (fp === lastRenderedFingerprint) {
      sel.value = modelState.current || '';
      // Still fire onModelChange below if `current` flipped (e.g. the
      // post-set-model verify came back with a different model).
      if (changed && modelHandlers.onModelChange) {
        modelHandlers.onModelChange(modelState.current, catalog, { silent: wasInitial });
      }
      return;
    }
    lastRenderedFingerprint = fp;
    sel.innerHTML = '';
    // Placeholder for when the effective model can't be determined — better
    // to show blank than to lie. Kept at the top so the assignment below has
    // a valid fallback target when `current` is null.
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '— select model —';
    placeholder.disabled = true;
    sel.appendChild(placeholder);

    // Ensure the currently-active model is ALWAYS present in the dropdown,
    // even if it didn't survive the catalog's filter (e.g. agent config
    // set something the openrouter feed dropped below the 64K context floor
    // or doesn't carry at all). Without this, `sel.value = current` would
    // silently fail and the picker would fall back to the placeholder.
    const catalogHas = (id: string) => catalog.some((e: any) => e.id === id);
    const extras: any[] = [];
    if (current && !catalogHas(current)) {
      extras.push({ id: current, name: current, group: 'preferred' });
    }

    // Partition into groups so preferred models surface first. Entries
    // without a `group` field (backends that don't tag — e.g. openclaw)
    // fall into `other` and render flat (no optgroup).
    const preferred = [...extras, ...catalog.filter((e: any) => e.group === 'preferred')];
    const other = catalog.filter((e: any) => e.group !== 'preferred');

    const appendOption = (parent: Element, entry: any) => {
      const opt = document.createElement('option');
      opt.value = entry.id;
      opt.textContent = (entry.name || entry.id).replace(/^openrouter\//, '');
      parent.appendChild(opt);
    };

    if (preferred.length > 0) {
      // Curated filter is active — show only the preferred set. Widening
      // the picker is a server-side concern (edit PARLEY_PREFERRED_MODELS
      // or clear it to get the full catalog back), not a per-user toggle.
      for (const entry of preferred) appendOption(sel, entry);
    } else {
      // No preferred config (or catalog came back flat) → render the full
      // catalog. This covers backends that don't tag groups (e.g. openclaw).
      for (const entry of other) appendOption(sel, entry);
    }

    // `current` should now match exactly one <option> (either a catalog
    // entry, an injected extra, or — if null — the placeholder).
    sel.value = modelState.current || '';
  }

  if (changed && modelHandlers.onModelChange) {
    // Pass `silent` flag for the initial discovery so main.ts can gate the
    // attachment buttons without emitting a "Model: X" chat line on load.
    modelHandlers.onModelChange(modelState.current, catalog, { silent: wasInitial });
  }
}

function shouldPollModels(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

function startModelPoll() {
  if (modelPollTimer) return;
  // 30s — cheap, but still avoid hidden-page wakeups on phone PWAs.
  modelPollTimer = setInterval(() => {
    if (shouldPollModels()) refreshModelState().catch(() => {});
  }, 30_000);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (shouldPollModels()) refreshModelState().catch(() => {});
    });
  }
}

// Built-in fallbacks. Two storage backends — keep the split principled,
// not opportunistic.
//
// ## Device-local (localStorage) — `PER_DEVICE_KEYS` set below
//
// Settings whose right value differs per device by nature:
//   * **Hardware-bound**: `micDevice`, `ttsVoiceLocal`. The actual
//     device id only exists on this browser; cross-device sync would
//     be meaningless.
//   * **Form-factor-bound**: `contentSize` (text size — phone wants
//     16px, desktop wants 18px), `listenSttEngine` (Safari has Web
//     Speech, Firefox doesn't).
//
// Persists across reload + browser restart via `localStorage`. **Reset
// triggers**: explicit user clear ("Clear site data" in browser
// settings), PWA reinstall on iOS, or a localStorage corruption (we
// fall through to DEFAULTS on parse failure). Schema version bumps do
// NOT reset — we read the old shape and migrate in-place.
//
// ## Synced (parley.db `user_settings`) — everything else
//
// Settings whose right value is the user's account-level preference,
// independent of which device they're on:
//   * **Voice + speech-flow**: voice id, commit phrase, silence
//     timeout, barge threshold, TTS engine choice.
//   * **Account-bound**: push prefs, quiet hours, kind toggles,
//     theme, agent-activity verbosity.
//   * **Workflow defaults**: model selection, attach-image vision
//     gate, realtime call mode.
//
// Persists in `parley.db` (table `user_settings`, one row
// per key). Read via GET /api/parley/prefs, written via PUT
// /api/parley/prefs/<key>. YAML (`parley.config.yaml`, GET
// /api/parley/config) survives ONLY as a one-time read-only seed: a
// synced key absent from the DB is backfilled from the YAML value on
// first load, then the DB wins. **Reset triggers**: an explicit DB edit
// (CLI or another device). Survives all device-level state clears, syncs
// across devices, and rides the parley.db snapshot for backup +
// host migration.
//
// ## The DEFAULTS object below
//
// Used when:
//   1. proxy fetch fails (offline / 503) — last-resort fallback so
//      the UI still renders.
//   2. A new key was added to the schema and existing yamls don't
//      have it yet.
//
// Keys + values match `proxy/parley/frontend-config.ts`'s
// FRONTEND_SETTINGS table for the server-side keys. For per-device
// keys, only DEFAULTS holds the fallback (no server entry).
//
// The DEFAULTS object below is only used when:
//   1. The proxy-fetch fails (offline / 503 / unconfigured) — last-
//      resort fallback so the UI still renders.
//   2. A new key was added to the schema and existing yamls don't
//      have it yet.
//
// Keys + values match `proxy/parley/frontend-config.ts`'s
// FRONTEND_SETTINGS table. If you add a setting, add it to BOTH.
const DEFAULTS = {
  // Speak-replies + realtime default ON for fresh installs: a
  // brand-new user opening the call menu and seeing both toggles off
  // makes the voice features look broken out of the box. Existing
  // users keep whatever they've already
  // toggled (load() merges over DEFAULTS, so a yaml-persisted false
  // stays false).
  tts: true,
  voice: 'aura-2-thalia-en',
  // Per-provider voice for text-to-speech providers other than Deepgram
  // Aura (which keeps `voice`): see proxy/parley/frontend-config.ts.
  ttsVoices: {} as Record<string, string>,
  micDevice: '',
  streamingEngine: 'server',
  // Dictation mode (mic-button tap). ON (default) = live streaming
  // dictation into the composer cursor as you speak. OFF = record the
  // whole utterance, batch one /transcribe on stop, and drop the clean
  // transcript into the composer WITHOUT auto-send — fixes long-form
  // over-punctuation from per-pause streaming finals. OFF reuses the
  // memo/outbox pipeline via startMemo(false). Synced (not per-device).
  dictateRealtime: true,
  // Two-pass live dictation: see proxy/parley/frontend-config.ts.
  dictationTwoPass: true,
  ttsEngine: 'server',
  ttsVoiceLocal: '',
  wakeLock: true,
  commitPhrase: 'over',
  // Sendword→commit grace window (seconds). 0 = commit the instant the
  // sendword lands — the lived behavior while the slider was decorative
  // (2026-08-04 audit: its consumer died with the classic pipeline), so
  // 0 stays the default and dragging the slider is the opt-in.
  commitDelaySec: 0,
  silenceSec: 30,
  bargeIn: true,
  // Silero VAD's positiveSpeechThreshold (0..1). Lower = more
  // sensitive. Library default 0.3, our default 0.5 — slightly stricter
  // to absorb environmental noise. The call-mode slider maps 0..100%
  // to 1.0..0.0 inversely (100% = most sensitive). Slider 0% sets
  // bargeIn=false (kill switch); the threshold is only consulted when
  // bargeIn=true. See sensitivityToVadThreshold() / vadThresholdToSensitivity().
  bargeVadThreshold: 0.5,
  contentSize: 15,
  transcriptGutter: 12,  // per-side empty margin of the chat column, in %; lower = wider transcript
  readerWidthPct: 65,    // full-screen document reading column, in % of the window (phones ignore it)
  panelMaxWidthPct: 60,
  // Meeting-capture defaults (fed into POST /captures at start time).
  captureDiarize: true,
  // Browser spell/grammar checking in the composer (per device). OFF is
  // the A/B lever for the Safari long-paragraph editing lag (2026-11-17).
  composerSpellcheck: true,
  captureAutoIngest: true,  // desktop only: max % of the window width a side panel (sidebar / pin+docs drawer) can be dragged to. Phones use a separate full-width overlay layout, so this is inert there.
  audioFeedbackVolume: 0.85,  // 2026-05-09: 0.5 → 0.85 for bike/walk audibility (BT-headset wind noise was burying chimes)
  theme: 'dark',
  // Mic-button mode: gesture-driven (tap = live dictation to composer
  // cursor; hold = PTT memo, fire-and-forget). The `streaming` and
  // `micAutoSend` settings retired in 2026-05 (the gesture IS the
  // affordance — see mic-button gesture-machine in main.ts). Old keys
  // are silently dropped in load() below.
  // Hotkeys. `hotkeyToggleCall` (renamed from `hotkeyCallMode` in
  // 2026-05; silent migration in load() below) toggles btn-call's
  // start/stop. `hotkeyToggleMic` toggles btn-mic (TAP semantics =
  // dictate). hotkeyAutoSend retired with the autoSend menu toggle.
  hotkeyToggleCall: 'Cmd+Shift+C',
  hotkeyToggleMic: 'Cmd+Shift+D',
  // Open-document hotkeys. Stored as ONE example combo (whatever digit
  // the user pressed while recording); the dispatcher strips the digit
  // and applies the MODIFIERS to all of 1…9 (and 0 = the Documents list)
  // — configuring the prefix once rather than nine bindings. Default ⌘⌥
  // (Ctrl+Alt elsewhere) since 2026-12-25: bare ⌘1/2/3 go to the right
  // drawer's tabs, and ⌘⇧3/4/5 are macOS screenshot keys the page never
  // receives. The two earlier defaults (bare ⌘, then ⌘⇧ briefly) migrate
  // to ⌘⌥ on read (migrateDocTabsPrefix); any other stored prefix is the
  // user's and is kept. Empty = disabled, like the other hotkeys.
  hotkeyDocTabs: 'Cmd+Alt+1',
  // Meeting-polish #25: toggle meeting capture in the CURRENT session
  // (start when idle; stop when one is recording — same start↔stop
  // flip as the header capture button).
  hotkeyToggleMeeting: 'Cmd+Shift+M',
  // Keyboard-only loop between the two things you alternate between:
  // picking a session and replying in it (regression case — a shortcut for quick replies). ArrowUp/Down
  // already navigate sessions whenever focus is OUTSIDE a text field
  // (sessionDrawer.ts), so the only missing pieces were the two moves
  // that cross that boundary: get INTO the composer, and get back OUT
  // to the list. Enter/Escape cover it modifier-free; these bindings do
  // the same from anywhere, including from inside another field.
  // Cmd+Shift+S is taken (toggle sidebar) — J for "jump to sessions".
  hotkeyFocusComposer: 'Cmd+Shift+Enter',
  hotkeyFocusSessions: 'Cmd+Shift+J',
  // Right drawer. hotkeyToggleArtifacts (key name kept so stored
  // bindings survive) = TOGGLE the drawer since 2026-12-25 (⌘⇧A, left
  // hand, next to ⌘⇧S for the sessions drawer); ⌘⇧E / ⌘⇧P = go to
  // Activity / Saved. ⌘1/2/3 are fixed go-to-tab keys (no setting).
  hotkeyToggleArtifacts: 'Cmd+Shift+A',
  hotkeyToggleActivity: 'Cmd+Shift+E',
  hotkeyTogglePins: 'Cmd+Shift+P',
  agentActivity: 'summary' as 'off' | 'summary' | 'full',
  // Voice-call transport selector. The `realtime` flag is the mic-menu
  // toggle: when ON, a mic-button tap opens a WebRTC realtime call
  // (sub-100ms duplex audio, optimized for upcoming duplex models).
  // When OFF (the default), a mic-button tap arms turn-based Listen
  // mode (full local audio buffer, sent to the server only when the
  // user finishes speaking — optimized for fidelity + reliability over
  // mobile networks, matches what classic 3-phase pipelines did but
  // with the modern audio shim).
  //
  // Handsfree triggers (commitPhrase + silenceSec) are shared across
  // both modes — see src/audio/shared/handsfree.ts. Legacy
  // listenSendword + listenSilenceSec keys migrate into commitPhrase /
  // silenceSec on first load (see migrateLegacyHandsfreeKeys below).
  realtime: true,
  // Live voice (docs/LIVE_VOICE.md): with this ON, Live call ON and a
  // live provider configured on the server, the call button opens a
  // speech-to-speech call (`live` mode) instead of talk/stream. OFF by
  // default: calls stay what they were.
  liveVoice: false,
  agentName: '',
  meetingAgentSpeak: 'addressed',
  meetingAgentEcho: 'browser',
  agentAliases: [],
  agentAbout: '',
  liveCallSave: 'text',
  callKeepAudio: false,
  callOffRecord: false,
  // Sendword detector toggle for Listen mode. With design A
  // (`streamingEngine` is the canonical body-STT switch as of v0.403),
  // this setting now controls ONLY the sendword detector — body
  // transcription is determined entirely by streamingEngine. Two
  // values:
  //   'local'        — sendword detector ON (Web Speech, in-browser).
  //                    When streamingEngine='local' it shares the
  //                    same SR session as body transcription.
  //                    When streamingEngine='server' it opens a
  //                    standalone session in parallel with the
  //                    MediaRecorder blob.
  //   'silence-only' — sendword detector OFF. Listen commits only on
  //                    the silence timeout. Useful when the user
  //                    doesn't want the mic listening for trigger
  //                    phrases (privacy, or Web Speech unreliability
  //                    on their device).
  // The legacy 'server' value (reserved for a never-wired backend
  // sendword detector) is migrated to 'local' on first load.
  listenSttEngine: 'local' as 'local' | 'silence-only',
  // Pinned sessions: a JSON-encoded ordered array of session ids, e.g.
  // '["s_abc","s_def"]'. Synced (cross-device) and written
  // programmatically — there's no Settings-pane row. Stored as a STRING
  // because the prefs store is scalar-only (coerceValue handles
  // string/number/boolean); src/sessionPins.ts owns the parse/serialize.
  // Empty string = no pins. Order is landing order (index 0 = top, the
  // cold-open default session when no deep-link target is present).
  pinnedSessions: '',
  // Per-session identity: a JSON-encoded map of session id →
  // { nickname?, voice?, persona? } giving each session a friendly name
  // and its own TTS voice. Synced (cross-device) and written
  // programmatically — no Settings-pane row. Stored as a STRING for the
  // same scalar-only reason as pinnedSessions; src/sessionIdentity.ts owns
  // the parse/serialize. Empty string = no identities.
  sessionIdentities: '',
};

/** Settings stored in localStorage rather than the yaml. See the
 *  device-local-vs-server-side discussion in the file-level docstring
 *  for the criteria. Adding a key here means it stops being deployment-
 *  wide and becomes per-browser; existing yaml values (if any) are
 *  ignored on subsequent loads (the proxy keeps returning them but
 *  load() prefers localStorage for these keys). */
const PER_DEVICE_KEYS = new Set<string>([
  'micDevice',
  'ttsVoiceLocal',
  'listenSttEngine',
  // Text size is per-device: desktop needs ~18px, phone needs ~14-16px —
  // sharing one value either bloats desktop or shrinks phone illegible.
  'contentSize',
  // Transcript gutter is per-device: it only applies on wide (desktop)
  // viewports — phones override it to zero — so it's form-factor-bound.
  'transcriptGutter',
  'readerWidthPct',
  // Panel max width is per-device for the same reason: it only governs the
  // desktop side-panel drag ceiling — phones override panels to a full-width
  // overlay — so a laptop and a 4K external monitor each want their own value.
  'panelMaxWidthPct',
  'captureDiarize',
  'captureAutoIngest',
  'composerSpellcheck',
]);

/** The synced settings — every DEFAULTS key that isn't per-device. These
 *  live in parley.db (`user_settings`) and sync across devices. The set
 *  matches proxy/parley/frontend-config.ts FRONTEND_SETTINGS. */
function syncedKeys(): string[] {
  return Object.keys(DEFAULTS).filter(k => !PER_DEVICE_KEYS.has(k));
}

const current = { ...DEFAULTS };
bindAgentProfile(current);

// Barge sensitivity slider ↔ Silero positiveSpeechThreshold mapping.
// User-facing label is "sensitivity %" (higher = more sensitive,
// matches intuition); under the hood the value passed to Silero is
// inverse — lower threshold = fires more easily.
/** Slider sensitivity (0..100%) → Silero `positiveSpeechThreshold` (0..1).
 *  Inverse mapping: higher sensitivity → lower threshold (fires easier).
 *
 *    100% → 0.0 — fires on any frame the model can grade (max sensitivity)
 *     50% → 0.5 — default; only confident speech fires
 *      1% → 0.99 — almost nothing fires (degenerate; bargeIn=false is
 *           the cleaner kill-switch and slider position 0 maps to that)
 *      0% → handled separately as bargeIn=false; this function is only
 *           called for sens > 0
 *
 *  Full [0..1] is exposed because Silero's validation only requires
 *  the value be in that range; users can dial through the whole space. */
export function sensitivityToVadThreshold(sens: number): number {
  const clamped = Math.max(1, Math.min(100, sens));
  return +((100 - clamped) / 100).toFixed(2);
}

/** Inverse: Silero threshold (0..1) → slider position (0..100%).
 *  Rounded to nearest 5% to match the call-mode slider's step. */
export function vadThresholdToSensitivity(thr: number): number {
  const clamped = Math.max(0, Math.min(1, thr));
  const raw = (1 - clamped) * 100;
  return Math.round(raw / 5) * 5;
}

function audioFeedbackLabel(vol) {
  return vol <= 0 ? 'Off' : `${Math.round(vol * 100)}%`;
}

/** Migrate the legacy listenSilenceSec / listenSendword keys into the
 *  canonical silenceSec / commitPhrase keys. Runs once per load() —
 *  if a user customised the legacy keys (and didn't separately customised
 *  the canonical ones), this carries their tuning forward. After the
 *  copy, the legacy values are unread; the proxy still ships them in
 *  /api/parley/config until the server-side cleanup lands. */
function migrateLegacyHandsfreeKeys(snapshot: Record<string, any>): void {
  const lSilence = snapshot.listenSilenceSec;
  const lSendword = snapshot.listenSendword;
  // Only migrate if the legacy value is non-default AND the canonical
  // is at default (avoid overwriting an explicit canonical setting).
  if (typeof lSilence === 'number' && lSilence > 0 && lSilence !== 8
      && (current.silenceSec === DEFAULTS.silenceSec)) {
    (current as any).silenceSec = lSilence;
    void set('silenceSec' as any, lSilence);
  }
  if (typeof lSendword === 'string' && lSendword.trim() !== ''
      && (current.commitPhrase === DEFAULTS.commitPhrase)) {
    (current as any).commitPhrase = lSendword.trim().toLowerCase();
    void set('commitPhrase' as any, (current as any).commitPhrase);
  }
}

/** Migrate `micCall` (the old single-mic-button toggle) and
 *  `hotkeyCallMode` (the old hotkey name) into the two-button-split
 *  shape:
 *    - micCall=true was "user routes mic taps to a call mode" — the
 *      call button now does that explicitly; their `realtime` value
 *      already maps onto the new call menu's Realtime toggle, so
 *      there's nothing to copy across. Just drop micCall from our
 *      in-memory snapshot so the new code path doesn't see it.
 *    - micCall=false was memo-only — also nothing to copy; the
 *      streaming default (off) matches.
 *    - `hotkeyCallMode` → `hotkeyToggleCall`: copy the user's binding
 *      across if old key present and new absent. Drop the old key.
 *
 *  Idempotent — re-running on an already-migrated snapshot is a no-op.
 *  The proxy yaml still carries the legacy keys until the server-side
 *  cleanup lands; the in-memory snapshot is the source of truth for
 *  the rest of the PWA. */
function migrateMicCallToButtonSplit(snapshot: Record<string, any>): void {
  // Old hotkey → new hotkey. Only copy if the new value is at default
  // AND the old value differs (so we don't overwrite an explicit new
  // binding the user might have set in a recent build).
  const oldHotkey = snapshot.hotkeyCallMode;
  if (typeof oldHotkey === 'string' && oldHotkey
      && (current as any).hotkeyToggleCall === DEFAULTS.hotkeyToggleCall
      && oldHotkey !== DEFAULTS.hotkeyToggleCall) {
    (current as any).hotkeyToggleCall = oldHotkey;
    void set('hotkeyToggleCall' as any, oldHotkey);
  }
  // Drop legacy keys from in-memory snapshot. They may still exist in
  // the proxy yaml; the next set() round-trip won't write them.
  delete (current as any).micCall;
  delete (current as any).hotkeyCallMode;
  // Mic-button gesture refactor (2026-05) retired streaming +
  // micAutoSend (gesture replaces the toggles), and hotkeyAutoSend
  // (no setting to flip). Drop from snapshot — proxy yaml may still
  // ship them but the runtime ignores them.
  delete (current as any).streaming;
  delete (current as any).micAutoSend;
  delete (current as any).hotkeyAutoSend;
}

/** Apply per-device values (localStorage) — guaranteed available even
 *  when the proxy is unreachable. Synchronous. */
function applyPerDevice(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const stored = JSON.parse(raw) as Record<string, any>;
      for (const k of PER_DEVICE_KEYS) {
        if (Object.prototype.hasOwnProperty.call(stored, k)) {
          (current as any)[k] = stored[k];
        }
      }
    }
  } catch {}
  // listenSttEngine migration (v0.403): the reserved 'server' value
  // never had a backend wire-up; collapse it to 'local' so users on
  // old localStorage snapshots don't see the picker stuck on a
  // value the new <select> doesn't render.
  if ((current as any).listenSttEngine === 'server') {
    (current as any).listenSttEngine = 'local';
    save();
  }
}

// Presence of each new key is its migration marker. An explicit false wins.
export function migrateCallPrefs(prefs: Record<string, any>): Record<string, boolean> {
  if (!['off', 'full', 'text'].includes(prefs.liveCallSave)) return {};
  const missing: Record<string, boolean> = {};
  if (prefs.callOffRecord == null) missing.callOffRecord = prefs.liveCallSave === 'off';
  if (prefs.callKeepAudio == null) missing.callKeepAudio = prefs.liveCallSave === 'full';
  return missing;
}

/** Open-document prefix migration (2026-12-25): a stored hotkeyDocTabs
 *  that is one of the old defaults — bare ⌘ ("Cmd+1") or ⌘⇧
 *  ("Cmd+Shift+1"), any digit — becomes ⌘⌥ with the same example digit.
 *  Anything else (a prefix the user recorded, or '' = disabled) is kept.
 *  Returns the keys to change ({} = nothing to do), like migrateCallPrefs. */
export function migrateDocTabsPrefix(prefs: Record<string, any>): Record<string, string> {
  const v = prefs.hotkeyDocTabs;
  if (typeof v !== 'string' || !v.trim()) return {};
  const parts = v.split('+').map(p => p.trim().toLowerCase()).filter(Boolean);
  const digit = parts.find(p => /^\d$/.test(p)) ?? '1';
  const mods = parts.filter(p => !/^\d$/.test(p)).map(p => (p === 'meta' || p === 'command' ? 'cmd' : p));
  const key = [...new Set(mods)].sort().join('+');
  if (key !== 'cmd' && key !== 'cmd+shift') return {};
  return { hotkeyDocTabs: `Cmd+Alt+${digit}` };
}

/** Apply the last-good synced snapshot (written by revalidate() after each
 *  successful /prefs read) so boot hydrates synced values synchronously
 *  from localStorage instead of blocking on the network. */
function applyCachedSynced(): void {
  try {
    const raw = localStorage.getItem(SYNCED_CACHE_KEY);
    if (!raw) return;
    const cached = JSON.parse(raw) as Record<string, any>;
    Object.assign(cached, migrateCallPrefs(cached), migrateDocTabsPrefix(cached));
    for (const k of syncedKeys()) {
      if (Object.prototype.hasOwnProperty.call(cached, k)) {
        (current as any)[k] = cached[k];
      }
    }
  } catch {}
}

/** Persist the current synced values so the next boot can hydrate them
 *  synchronously. Called only after a successful DB read so we never
 *  freeze DEFAULTS/YAML as if they were authoritative. */
function persistSyncedCache(): void {
  try {
    const slice: Record<string, any> = {};
    for (const k of syncedKeys()) {
      if (Object.prototype.hasOwnProperty.call(sessionOverrides, k)) continue;
      if (Object.prototype.hasOwnProperty.call(current, k)) {
        slice[k] = (current as any)[k];
      }
    }
    localStorage.setItem(SYNCED_CACHE_KEY, JSON.stringify(slice));
  } catch {}
}

/** Hydrate settings for boot — CACHE-FIRST and NON-BLOCKING. Per-device
 *  values and the last-good synced snapshot are applied synchronously from
 *  localStorage, so boot never awaits the network here (the old blocking
 *  `await fetch('/prefs')` was the dominant relaunch stall). The server is
 *  revalidated in the background; when fresh values land, a
 *  `parley:settings-changed` event re-syncs the UI. Use reload() when you
 *  need to AWAIT fresh server values (the Refresh button). */
let firstSync: Promise<void> = Promise.resolve();
/** Resolves once the boot's pull of synced settings has landed (or
 *  failed). A one-time write of a synced key at boot (a migration) waits
 *  for it, or the server's older value would overwrite it on arrival. */
export function whenSynced(): Promise<void> { return firstSync; }

export async function load() {
  applyPerDevice();
  applyCachedSynced();
  firstSync = revalidate().catch(() => undefined);
  return current;
}

let revalidateInFlight: Promise<void> | null = null;

/** Pull synced settings from the server and reconcile `current`. On a
 *  successful DB read, persist the synced snapshot for the next cache-first
 *  boot and broadcast `parley:settings-changed` so live UI re-syncs.
 *  Single-flight: concurrent callers share the in-flight fetch. */
async function revalidate(): Promise<void> {
  if (revalidateInFlight) return revalidateInFlight;
  revalidateInFlight = (async () => {
    // Synced settings: parley.db `user_settings` (GET /api/parley/prefs)
    // is the source of truth. We apply every synced key the DB carries.
    let dbOk = false;
    const dbSettings: Record<string, any> = {};
    try {
      const r = supports('user-settings') === false
        ? new Response(null, { status: 404 })      // agent declares no synced settings: local only, no probe
        : await fetch(apiUrl('/api/parley/prefs'), { cache: 'no-store' });
      if (r.ok) {
        dbOk = true;
        const j = await r.json() as { settings?: Record<string, any> };
        const s = j?.settings || {};
        // Migrations write their result back to the DB at once (the
        // same read that found the old value), so every device converges.
        for (const [key, value] of Object.entries({ ...migrateCallPrefs(s), ...migrateDocTabsPrefix(s) })) {
          s[key] = value;
          putServerSetting(key, value);
        }
        for (const k of syncedKeys()) {
          if (Object.prototype.hasOwnProperty.call(s, k)) {
            dbSettings[k] = s[k];
            (current as any)[k] = s[k];
          }
        }
      }
    } catch {
      // DB unreachable — fall through to the YAML read below so the UI
      // still renders, but DON'T seed: a transient /prefs failure must
      // not clobber DB-resident settings with stale YAML defaults.
    }

    // YAML (parley.config.yaml, GET /api/parley/config) survives ONLY
    // as a one-time read-only seed. Any synced key absent from the DB is
    // backfilled from the YAML value, then the DB wins forever after. Once
    // every synced key has a DB row, YAML is never read again.
    const missing = syncedKeys().filter(
      k => k !== 'liveCallSave' && !Object.prototype.hasOwnProperty.call(dbSettings, k),
    );
    if (missing.length) {
      try {
        const r = await fetch(apiUrl('/api/parley/config'), { cache: 'no-store' });
        if (r.ok) {
          const j = await r.json() as { settings?: Record<string, any> };
          const cfg = j?.settings || {};
          for (const k of missing) {
            if (!Object.prototype.hasOwnProperty.call(cfg, k)) continue;
            if (!dbOk && (k === 'callOffRecord' || k === 'callKeepAudio')) continue;
            // A failed prefs read cannot authorize replacing a cached name (even an empty one).
            if (!dbOk && (k === 'agentName' || k === 'meetingAgentSpeak') && supports('user-settings') !== false) continue;
            (current as any)[k] = cfg[k];
            // Backfill the DB once — but only when we KNOW the DB genuinely
            // lacked the key (successful /prefs read). On a failed DB read
            // we apply the YAML value to the UI but leave the DB untouched.
            if (dbOk) putServerSetting(k, cfg[k]);
          }
          // Legacy-key migrations read the YAML snapshot directly (those
          // keys never move into the DB). Idempotent — no-ops once migrated.
          migrateLegacyHandsfreeKeys(cfg);
          migrateMicCallToButtonSplit(cfg);
        }
      } catch {
        // Offline / proxy down — `current` keeps cached or DEFAULT values.
        // The Refresh button will retry.
      }
    }

    // Cache the reconciled synced values for the next cache-first boot, but
    // only when the DB read actually succeeded.
    if (dbOk) persistSyncedCache();
    // Re-sync any live UI bound to settings (idempotent listeners — the
    // hydrate() handler re-applies form controls + visuals).
    try {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('parley:settings-changed'));
      }
    } catch {}
  })();
  try {
    await revalidateInFlight;
  } finally {
    revalidateInFlight = null;
  }
}

/** Re-fetch synced settings from the proxy and AWAIT them — the
 *  Refresh-button call site wants fresh server values, not the cache. */
export async function reload() {
  await revalidate();
  return current;
}

// Cross-tab sync for per-device keys (the yaml-backed ones round-
// trip through the server, so other tabs see them on their own
// reload/refresh). Storage event fires only on the OTHER tab when
// localStorage changes here; we re-pull and broadcast.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return;
    void load().then(() => {
      window.dispatchEvent(new CustomEvent('parley:settings-changed'));
    });
  });
}

/** Persist per-device values to localStorage. Synced values
 *  ride through set() → PUT /api/parley/prefs and don't touch localStorage. */
export function save() {
  try {
    const slice: Record<string, any> = {};
    for (const k of PER_DEVICE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(sessionOverrides, k)) continue;
      if (Object.prototype.hasOwnProperty.call(current, k)) {
        slice[k] = (current as any)[k];
      }
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(slice));
  } catch {}
}

// Page-lifetime overrides that NEVER persist (2026-10-29). A test URL
// flag (?listen=1&silence_sec=1) used to call set(), which PUTs to the
// account's synced prefs; one smoke run wrote silenceSec=1 into the real
// account and call mode then sent on every pause for two days. Values
// here win over whatever load()/revalidate() bring in, and are kept out
// of localStorage and the synced cache.
const sessionOverrides: Record<string, any> = {};

/** Override a setting for this page load only: no PUT, no localStorage,
 *  no cache. For test hooks and diagnostics; a reload drops it. */
export function overrideForSession(key: string, value: any): void {
  if (key === 'liveCallSave') return;
  sessionOverrides[key] = value;
  (current as any)[key] = value;
}

/** @returns {Readonly<typeof DEFAULTS>} */
/** Settings' Advanced mode, per device (the toggle at the foot of the
 *  Settings nav). Read outside the panel too: the call options menu shows
 *  Speak replies and Barge only with it on. */
export const ADVANCED_CHANGED_EVENT = 'parley:settings-advanced-changed';
export function isAdvancedMode(): boolean {
  try { return localStorage.getItem('parley.settings.advanced') === '1'; } catch { return false; }
}

export function get() {
  for (const k in sessionOverrides) (current as any)[k] = sessionOverrides[k];
  return current;
}

/** Persist one synced setting to parley.db via the prefs endpoint
 *  (one row per key in the `user_settings` table). Fire-and-forget; on
 *  failure the local cache keeps the user's value and the next load()
 *  resyncs from the DB. */
function putServerSetting(key: string, value: any): void {
  if (supports('user-settings') === false) return;   // agent declares no synced settings: local only
  void fetch(apiUrl(`/api/parley/prefs/${encodeURIComponent(key)}`), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value }),
  }).then((r) => {
    if (!r.ok) {
      console.warn(`[settings] PUT /api/parley/prefs/${key} failed: ${r.status}`);
    }
  }).catch((e) => {
    console.warn(`[settings] PUT /api/parley/prefs/${key} threw:`, e);
  });
}

/** Update one setting. Per-device keys land in localStorage; all
 *  others write to parley.db (PUT /api/parley/prefs/<key>). The
 *  local cache updates synchronously regardless so call sites that read
 *  settings.get() right after set() see the new value. */
export function set(key: string, value: any) {
  // A real user change ends any page-lifetime override of the same key.
  delete sessionOverrides[key];
  if (key === 'liveCallSave') return;
  (current as any)[key] = value;
  if (PER_DEVICE_KEYS.has(key)) {
    save();
    return;
  }
  if (key === 'callOffRecord' || key === 'callKeepAudio') {
    try {
      const cached = JSON.parse(localStorage.getItem(SYNCED_CACHE_KEY) || '{}');
      localStorage.setItem(SYNCED_CACHE_KEY, JSON.stringify({ ...cached, [key]: value }));
    } catch { /* storage unavailable */ }
  }
  putServerSetting(key, value);
  if (key === 'agentName' || key === 'meetingAgentSpeak' || key === 'agentAliases' || key === 'agentAbout') window.dispatchEvent(new Event('parley:agent-profile'));
}

/** Apply visual settings that need immediate DOM effects. */
export function applyVisuals() {
  document.documentElement.style.setProperty('--content-size', current.contentSize + 'px');
  document.documentElement.style.setProperty('--transcript-gutter', current.transcriptGutter + '%');
  document.documentElement.style.setProperty('--reader-width', Math.min(100, Math.max(40, Number(current.readerWidthPct) || 65)) + '%');
}

/**
 * Hydrate all settings controls from current values + wire change handlers.
 * @param {Object} handlers — { onThemeChange, onVoiceChange, onWakeLockChange, onSave, onModelChange }
 */
// Hoisted from hydrate() so other modules (the /cron slash command) can
// open the panel to a section without reaching into the DOM themselves.
let openPanelFn: (() => void) | null = null;
let showSectionFn: ((target: string, opts?: { drill?: boolean }) => void) | null = null;

let closePanelFn: (() => void) | null = null;

/** Close the Settings panel (subject to the close guards below). No-op before hydrate. */
export function closeSettings(): void { closePanelFn?.(); }

/** Something in the panel that would be lost by closing it (an unsaved edit). A guard returns
 *  true when closing is fine; one that returns false owns the follow-up — it asks the user and
 *  calls closeSettings() again once there is nothing left to lose. */
const closeGuards = new Set<() => boolean>();
export function addCloseGuard(guard: () => boolean): () => void {
  closeGuards.add(guard);
  return () => { closeGuards.delete(guard); };
}

/** Open Settings to a nav target ("cron", "agent", …). No-op before hydrate. */
export function openSettingsTo(target: string): void {
  openPanelFn?.();
  showSectionFn?.(target);
}

export function hydrate(handlers: {
  onThemeChange?: () => void;
  onVoiceChange?: () => void;
  onWakeLockChange?: () => void;
  onSave?: () => void;
  onModelChange?: (ref: string, catalog: Object[], opts?: { silent?: boolean }) => void;
  onMicChange?: () => void;
  onStreamingEngineChange?: () => void;
  onAutoSendChange?: () => void;
} = {}) {
  modelHandlers = { onModelChange: handlers.onModelChange };
  const $inp = (id: string) => document.getElementById(id) as HTMLInputElement | null;
  const $sel = (id: string) => document.getElementById(id) as HTMLSelectElement | null;
  const $any = (id: string) => document.getElementById(id);

  const setMic = $sel('set-mic');
  const setStreamEngine = $sel('set-streaming-engine');
  const setSttKeyterms = document.getElementById('set-stt-keyterms') as HTMLInputElement | null;
  const keytermsChips = document.getElementById('keyterms-chips');
  const setHotkeyCall = $inp('set-hotkey-call');
  const setHotkeyDocTabs = $inp('set-hotkey-doctabs');
  const setHotkeyMic = $inp('set-hotkey-mic');
  const setHotkeyMeeting = $inp('set-hotkey-meeting');
  const setHotkeyFocusComposer = $inp('set-hotkey-focus-composer');
  const setHotkeyFocusSessions = $inp('set-hotkey-focus-sessions');
  const setHotkeyToggleArtifacts = $inp('set-hotkey-toggle-artifacts');
  const setHotkeyToggleActivity = $inp('set-hotkey-toggle-activity');
  const setHotkeyTogglePins = $inp('set-hotkey-toggle-pins');
  const setTtsEngine = $sel('set-tts-engine');
  const setVoice = $sel('set-voice');
  const setWake = $inp('set-wake');
  const name = $inp('set-agent-name');
  const echo = $sel('set-meeting-agent-echo');
  if (echo) echo.onchange = () => set('meetingAgentEcho', echo.value);
  // Settings › Meetings › Agent speaks: a choice row writing the same synced
  // meetingAgentSpeak the meeting start menu edits (one write path: set()).
  const speakHost = document.getElementById('row-meeting-agent-speak');
  const speak = speakHost && choiceRow(speakHost, 'agent', 'Agent speaks', [
    { value: 'addressed', label: 'When addressed', description: 'Speaks only when someone says its name or asks it directly.' },
    { value: 'free', label: 'Freely', description: 'May speak whenever it has something useful.' },
  ], value => set('meetingAgentSpeak', value));
  if (speak) window.addEventListener('parley:settings-closed', speak.close);
  if (name) name.onchange = () => set('agentName', name.value.trim());
  if (speak) window.addEventListener('parley:agent-profile', () => speak.paint(current.meetingAgentSpeak));
  const aliases = $inp('set-agent-aliases');
  const about = $inp('set-agent-about');
  if (aliases) aliases.onchange = () => {
    const names = aliases.value.split(',').map(s => s.trim().slice(0, 64)).filter(Boolean).slice(0, 8);
    aliases.value = names.join(', ');
    set('agentAliases', names);
  };
  if (about) about.onchange = () => set('agentAbout', about.value.trim());
  const setCommitPhrase = $inp('set-commit-phrase');
  const setCommitDelay = $inp('set-commit-delay');
  const setCommitDelayVal = $any('set-commit-delay-val');
  const setSilence = $inp('set-silence');
  const setSilenceVal = $any('set-silence-val');
  const setListenStt = $sel('set-listen-stt');
  // Barge controls (set-barge, set-barge-sens) moved to call-mode menu
  // in v0.421 — see main.ts and settings/callSettings.ts. The
  // settings-panel rows are gone; these vars stay null and the
  // applyToDOM/handler blocks below no-op gracefully.
  const setBarge = $inp('set-barge');
  const setBargeSens = $inp('set-barge-sens');
  const setBargeSensVal = $any('set-barge-sens-val');
  const setAudioFeedback = $inp('set-audio-feedback');
  const setAudioFeedbackVal = $any('set-audio-feedback-val');
  const setFontSize = $inp('set-fontsize');
  const setFontSizeVal = $any('set-fontsize-val');
  const setGutter = $inp('set-gutter');
  const setGutterVal = $any('set-gutter-val');
  const setReaderWidth = $inp('set-reader-width');
  const setReaderWidthVal = $any('set-reader-width-val');
  const setPanelWidth = $inp('set-panel-width');
  const setPanelWidthVal = $any('set-panel-width-val');
  const setTheme = $sel('set-theme');
  const setAgentActivity = $sel('set-agent-activity');
  const setPush = $inp('set-push');
  const setPushHint = $any('set-push-hint');
  // Notifications panel — controls landed 2026-05-12. Quiet hours +
  // test-push button + last-decision readout wire to the proxy's
  // /api/parley/notifications/* endpoints (no local persistence —
  // prefs and decision ring live server-side; UI just renders).
  // Per-kind push toggles — UX is a collapsible grid below the
  // trigger row. Each checkbox carries `data-push-kind` matching the
  // plugin's pref key suffix (`push_kind_<name>` server-side; here we
  // POST as the `kinds.<name>` shape the proxy /preferences endpoint
  // accepts). Settings panel renders the same 9 kinds the plugin's
  // _icon_for / _is_kind_enabled know about.
  const pushCategoriesToggle = $any('set-push-categories-toggle');
  const pushCategoriesGrid = $any('set-push-categories-grid');
  const pushCategoriesSummary = $any('set-push-categories-summary');
  const pushKindInputs = Array.from(
    document.querySelectorAll<HTMLInputElement>(
      '#set-push-categories-grid input[type=checkbox][data-push-kind]',
    ),
  );
  /** Roll up the current grid state into "All on" / "N muted" /
   *  "All muted" so the user can read the state without expanding. */
  function refreshPushCategoriesSummary(): void {
    if (!pushCategoriesSummary) return;
    const total = pushKindInputs.length;
    const off = pushKindInputs.filter(i => !i.checked).length;
    if (off === 0) pushCategoriesSummary.textContent = 'All on';
    else if (off === total) pushCategoriesSummary.textContent = 'All muted';
    else pushCategoriesSummary.textContent = `${off} muted`;
  }
  const setMarkAllRead = $any('set-mark-all-read');
  const setMarkAllReadHint = $any('set-mark-all-read-hint');

  // Apply `current` snapshot to every form control + label. Called
  // once at hydrate time and again on the cross-tab `parley:settings-
  // changed` event so two PWA tabs stay visibly in sync without reload.
  // Pure DOM writes — does NOT fire onchange handlers (the cross-tab
  // path's source of truth is `current`, already updated by load()).
  function applyToDOM() {
    if (setStreamEngine) setStreamEngine.value = current.streamingEngine;
    if (setTtsEngine) setTtsEngine.value = current.ttsEngine;
    if (setAudioFeedback) setAudioFeedback.value = String(Math.round(current.audioFeedbackVolume * 100));
    if (setAudioFeedbackVal) setAudioFeedbackVal.textContent = audioFeedbackLabel(current.audioFeedbackVolume);
    if (setVoice) { setVoice.value = current.voice; speechSettingsUi.apply(); }
    if (setWake) setWake.checked = current.wakeLock;
    // Developer mode (util/devMode.ts): module-level flags, so a reload follows.
    const setDev = $any('set-devmode') as HTMLInputElement | null;
    if (setDev) {
      setDev.checked = isDevMode();
      setDev.onchange = () => { setDevMode(setDev.checked); window.location.reload(); };
    }
    if (name) name.value = current.agentName;
    if (echo) echo.value = current.meetingAgentEcho;
    if (speak) speak.paint(current.meetingAgentSpeak);
    if (aliases) aliases.value = current.agentAliases.join(', ');
    if (about) about.value = current.agentAbout;
    if (setCommitPhrase) setCommitPhrase.value = current.commitPhrase;
    if (setCommitDelay) setCommitDelay.value = String(current.commitDelaySec);
    if (setCommitDelayVal) setCommitDelayVal.textContent = `${current.commitDelaySec}s`;
    if (setSilence) setSilence.value = String(current.silenceSec);
    if (setSilenceVal) setSilenceVal.textContent = current.silenceSec === 0 ? 'Off' : `${current.silenceSec}s`;
    if (setListenStt) setListenStt.value = (current as any).listenSttEngine || 'local';
    if (setBarge) setBarge.checked = current.bargeIn;
    // Sensitivity slider is the INVERSE of Silero's positiveSpeechThreshold.
    // Map threshold 0..1 onto slider 100..0 so "100%" = fire on any
    // graded frame, "0%" = effectively off (bargeIn=false handles the
    // cleaner kill-switch case in main.ts).
    if (setBargeSens) setBargeSens.value = String(vadThresholdToSensitivity((current as any).bargeVadThreshold));
    if (setBargeSensVal) setBargeSensVal.textContent = `${vadThresholdToSensitivity((current as any).bargeVadThreshold)}%`;
    if (setFontSize) setFontSize.value = String(current.contentSize);
    if (setFontSizeVal) setFontSizeVal.textContent = `${current.contentSize}px`;
    if (setGutter) setGutter.value = String(current.transcriptGutter);
    if (setGutterVal) setGutterVal.textContent = `${current.transcriptGutter}%`;
    if (setReaderWidth) setReaderWidth.value = String(current.readerWidthPct);
    if (setReaderWidthVal) setReaderWidthVal.textContent = `${current.readerWidthPct}%`;
    const setCapDiar = document.getElementById('set-capture-diarize') as HTMLInputElement | null;
    if (setCapDiar) {
      setCapDiar.checked = current.captureDiarize;
      setCapDiar.onchange = () => { set('captureDiarize', setCapDiar.checked); };
    }
    const setSpell = document.getElementById('set-composer-spellcheck') as HTMLInputElement | null;
    if (setSpell) {
      setSpell.checked = current.composerSpellcheck !== false;
      setSpell.onchange = () => { set('composerSpellcheck', setSpell.checked); };
    }
    const setTwoPass = document.getElementById('set-dictation-two-pass') as HTMLInputElement | null;
    if (setTwoPass) {
      setTwoPass.checked = current.dictationTwoPass !== false;
      setTwoPass.onchange = () => { set('dictationTwoPass', setTwoPass.checked); };
    }
    const setCapIngest = document.getElementById('set-capture-autoingest') as HTMLInputElement | null;
    if (setCapIngest) {
      setCapIngest.checked = current.captureAutoIngest;
      setCapIngest.onchange = () => { set('captureAutoIngest', setCapIngest.checked); };
    }
    if (setPanelWidth) setPanelWidth.value = String(current.panelMaxWidthPct);
    if (setPanelWidthVal) setPanelWidthVal.textContent = `${current.panelMaxWidthPct}%`;
    if (setTheme) setTheme.value = current.theme;
    if (setAgentActivity) setAgentActivity.value = current.agentActivity;
    if (setHotkeyCall) setHotkeyCall.value = (current as any).hotkeyToggleCall;
    if (setHotkeyDocTabs) setHotkeyDocTabs.value = (current as any).hotkeyDocTabs;
    if (setHotkeyMic) setHotkeyMic.value = current.hotkeyToggleMic;
    if (setHotkeyMeeting) setHotkeyMeeting.value = (current as any).hotkeyToggleMeeting;
    if (setHotkeyFocusComposer) setHotkeyFocusComposer.value = (current as any).hotkeyFocusComposer;
    if (setHotkeyFocusSessions) setHotkeyFocusSessions.value = (current as any).hotkeyFocusSessions;
    if (setHotkeyToggleArtifacts) setHotkeyToggleArtifacts.value = (current as any).hotkeyToggleArtifacts;
    if (setHotkeyToggleActivity) setHotkeyToggleActivity.value = (current as any).hotkeyToggleActivity;
    if (setHotkeyTogglePins) setHotkeyTogglePins.value = (current as any).hotkeyTogglePins;
  }
  applyToDOM();

  // Cross-tab sync: re-apply on `parley:settings-changed` so the
  // <select> / <input> elements catch up after another tab wrote to
  // localStorage. Also re-apply visual side-effects (theme handler,
  // font size CSS var, TTS engine row visibility) so the page LOOKS
  // consistent — not just the form controls. handlers.onThemeChange
  // is the canonical "make the theme stick" callback in main.ts.
  window.addEventListener('parley:settings-changed', () => {
    applyToDOM();
    applyVisuals();
    applyTtsEngineVisibility();
    if (handlers.onThemeChange) handlers.onThemeChange();
  });

  // Change handlers
  if (setStreamEngine) setStreamEngine.onchange = () => {
    set('streamingEngine', setStreamEngine.value);
    if (handlers.onStreamingEngineChange) handlers.onStreamingEngineChange();
  };
  // Keyterms: chip-based input, persisted PER USER server-side
  // (parley.db user_settings, via src/keyterms.ts) so the list syncs
  // across devices; IDB is a write-through offline mirror. On first boot
  // the list seeds from /api/keyterms (default_stt_keyterms.txt on the
  // server). Each chip is one keyterm — Enter or comma commits, × on a
  // chip removes.
  if (setSttKeyterms && keytermsChips) {
    let terms: string[] = [];
    // Bumped on every local chip mutation. loadKeyterms() snapshots it
    // before its async read and discards the result if it changed —
    // otherwise a slow in-flight loadOrSeed() (panel open fires one)
    // resolves with a pre-edit server snapshot and clobbers a chip the
    // user just added (stale-snapshot race, same family as
    // serverBackedStore's mutationEpoch).
    let editEpoch = 0;
    const renderChips = () => {
      const count = document.getElementById('vocabulary-value');
      if (count) count.textContent = vocabularySummary(terms.length);
      keytermsChips.innerHTML = '';
      for (const t of terms) {
        const chip = document.createElement('span');
        chip.className = 'kt-chip';
        chip.textContent = t;
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'kt-chip-x';
        x.setAttribute('aria-label', `remove ${t}`);
        x.innerHTML = icon('close', { size: 12 });
        x.onclick = () => { editEpoch++; terms = terms.filter(v => v !== t); renderChips(); saveKeyterms(); };
        chip.appendChild(x);
        keytermsChips.appendChild(chip);
      }
    };
    async function loadKeyterms() {
      const { loadOrSeed } = await import('./keyterms.ts');
      const epoch = editEpoch;
      try {
        const fresh = await loadOrSeed();
        if (epoch !== editEpoch) return; // a local edit raced this read; the edit wins
        terms = fresh;
        renderChips();
      } catch {}
    }
    async function saveKeyterms() {
      const { writeList } = await import('./keyterms.ts');
      try { await writeList(terms); } catch {}
    }
    const commit = () => {
      const t = setSttKeyterms.value.trim().replace(/,$/, '').trim();
      if (!t) { setSttKeyterms.value = ''; return; }
      if (!terms.some(v => v.toLowerCase() === t.toLowerCase())) {
        editEpoch++;
        terms.push(t);
        renderChips();
        saveKeyterms();
      }
      setSttKeyterms.value = '';
    };
    setSttKeyterms.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commit(); }
      else if (e.key === 'Backspace' && !setSttKeyterms.value && terms.length) {
        // Backspace on empty input removes the last chip (standard chip UX).
        editEpoch++; terms.pop(); renderChips(); saveKeyterms();
      }
    });
    setSttKeyterms.addEventListener('blur', () => { if (setSttKeyterms.value.trim()) commit(); });
    loadKeyterms();
    modelHandlers.reloadKeyterms = loadKeyterms;
  }

  // (Legacy preferred-models chip wiring removed — agentSettings.ts
  // renders preferred_models as a `string-list` SettingDef declared
  // by the agent via /v1/settings/schema.)

  if (setTtsEngine) setTtsEngine.onchange = () => {
    set('ttsEngine', setTtsEngine.value);
    applyTtsEngineVisibility();
  };

  // Local TTS voice picker — populated from browser's speechSynthesis API.
  // Voice list often loads async, so we also listen on voiceschanged.
  const setTtsVoiceLocal = document.getElementById('set-tts-voice-local') as HTMLSelectElement | null;
  if (setTtsVoiceLocal) {
    setTtsVoiceLocal.onchange = () => { set('ttsVoiceLocal', setTtsVoiceLocal.value); };
    populateLocalVoices();
    if (typeof speechSynthesis !== 'undefined') {
      speechSynthesis.onvoiceschanged = () => populateLocalVoices();
    }
  }
  applyTtsEngineVisibility();

  function applyTtsEngineVisibility() {
    const isLocal = current.ttsEngine === 'local';
    const rowL = document.getElementById('row-tts-voice-local');
    const rowS = document.getElementById('row-tts-voice-server');
    if (rowL) rowL.style.display = isLocal ? '' : 'none';
    if (rowS) rowS.style.display = isLocal ? 'none' : '';
  }

  function populateLocalVoices() {
    if (typeof speechSynthesis === 'undefined' || !setTtsVoiceLocal) return;
    const voices = speechSynthesis.getVoices();
    if (!voices.length) return;  // wait for voiceschanged
    setTtsVoiceLocal.innerHTML = '';
    const defaultOpt = document.createElement('option');
    defaultOpt.value = ''; defaultOpt.textContent = 'System default';
    setTtsVoiceLocal.appendChild(defaultOpt);
    // Filter to the browser's primary language (usually English for our users).
    // Fall back to showing all if the filter would leave zero voices.
    const primaryLang = (navigator.language || 'en').split('-')[0].toLowerCase();
    let filtered = voices.filter(v => (v.lang || '').toLowerCase().startsWith(primaryLang));
    if (filtered.length === 0) filtered = voices;
    // Prefer localService voices (on-device, higher quality) at top.
    const local = filtered.filter(v => (v as any).localService);
    const remote = filtered.filter(v => !(v as any).localService);
    for (const v of [...local, ...remote]) {
      const opt = document.createElement('option');
      opt.value = v.name;
      opt.textContent = `${v.name} (${v.lang})`;
      setTtsVoiceLocal.appendChild(opt);
    }
    if (current.ttsVoiceLocal) setTtsVoiceLocal.value = current.ttsVoiceLocal;
  }
  if (setMic) setMic.onchange = () => {
    set('micDevice', setMic.value);
    if (handlers.onMicChange) handlers.onMicChange();
  };
  if (setVoice) setVoice.onchange = () => {
    // Stored for the provider whose voices are listed (speechCapabilities.ts):
    // Deepgram Aura keeps `voice`; any other provider gets its own entry.
    speechSettingsUi.storePickedVoice(setVoice.value);
    if (handlers.onVoiceChange) handlers.onVoiceChange();
  };
  // Which speech rows apply follows the voice service the server runs.
  speechSettingsUi.init({
    get: () => current,
    set,
    openVoiceServices: () => { void import('./setupWizard.ts').then((m) => m.openFromSettings('speech')); },
  });
  if (setWake) setWake.onchange = () => {
    set('wakeLock', setWake.checked);
    if (handlers.onWakeLockChange) handlers.onWakeLockChange();
  };
  // Push notifications — toggle is NOT a localStorage-backed setting;
  // PushManager is the source of truth (a subscription survives across
  // localStorage clears, doesn't survive a permission revoke). We
  // re-derive the toggle state from getActiveSubscription() on every
  // panel render + after each on-change action.
  async function refreshPushUi(): Promise<void> {
    if (!setPush) return;
    if (!isPushSupported()) {
      setPush.disabled = true;
      setPush.checked = false;
      if (setPushHint) setPushHint.textContent =
        'not available — install as a PWA to enable';
      return;
    }
    const perm = getPushPermission();
    if (perm === 'denied') {
      setPush.disabled = true;
      setPush.checked = false;
      if (setPushHint) setPushHint.textContent =
        'blocked at OS level — re-enable in browser / device settings';
      return;
    }
    setPush.disabled = false;
    const sub = await getActiveSubscription();
    setPush.checked = !!sub;
    if (setPushHint) setPushHint.textContent = sub
      ? 'on — replies will arrive as OS notifications'
      : 'deliver replies via OS notifications when the app is closed';
  }
  // Run once on hydrate; the panel-open paths re-run via the
  // settings-changed event below (since it re-applies DOM).
  void refreshPushUi();
  if (setPush) setPush.onchange = async () => {
    // Disable during the async dance to prevent a double-click from
    // spawning two subscribe calls. The PushManager handles concurrent
    // calls safely, but the UX is cleaner.
    setPush.disabled = true;
    const targetOn = setPush.checked;
    try {
      if (targetOn) await pushSubscribe();
      else await pushUnsubscribe();
    } catch (e: any) {
      log('[notifications] toggle failed:', e?.message ?? e);
      if (setPushHint) setPushHint.textContent = `failed: ${e?.message ?? e}`;
    }
    await refreshPushUi();
  };
  // Cross-tab sync — refresh whenever any settings change fires.
  // Cheap: getActiveSubscription is a single SW lookup. Without this,
  // a subscribe done in tab A wouldn't surface in tab B's toggle until
  // the user re-opened the panel.
  window.addEventListener('parley:settings-changed', () => { void refreshPushUi(); });

  // ── Quiet hours — server-side prefs at /api/parley/notifications/preferences.
  // The UI is GLOBAL (matches Option A: applies to all subscriptions).
  // Initial hydrate fetches current state; toggle/time edits POST the
  // partial update.
  // Single hydrate for the prefs blob — covers quiet hours + per-kind
  // toggles. Pushes for each control go through pushPrefs which posts
  // the whole snapshot (partial-update semantics on the server side
  // make this safe).
  async function loadPrefsUi(): Promise<void> {
    try {
      const r = await fetch(apiUrl('/api/parley/notifications/preferences'));
      if (!r.ok) return;
      const prefs = await r.json();
      const kinds = prefs?.kinds || {};
      // Default unset = enabled (matches plugin's _is_kind_enabled).
      for (const cb of pushKindInputs) {
        const kind = cb.dataset.pushKind || '';
        cb.checked = kinds[kind] !== false;
      }
      refreshPushCategoriesSummary();
    } catch (e: any) {
      log('[notifications] prefs load failed:', e?.message ?? e);
    }
  }
  void loadPrefsUi();
  async function pushPrefs(update: any): Promise<void> {
    try {
      const r = await fetch(apiUrl('/api/parley/notifications/preferences'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(update),
      });
      if (!r.ok) {
        log(`[notifications] prefs save failed: HTTP ${r.status}`);
      }
    } catch (e: any) {
      log('[notifications] prefs save failed:', e?.message ?? e);
    }
  }
  // Per-kind toggles — partial-update POST per checkbox click. The
  // proxy's preferences endpoint merges into the kinds blob, so we
  // only need to ship the single delta. Summary label refreshes
  // each click so the user can read state without reopening the grid.
  for (const cb of pushKindInputs) {
    cb.onchange = () => {
      const kind = cb.dataset.pushKind || '';
      if (!kind) return;
      void pushPrefs({ kinds: { [kind]: cb.checked } });
      refreshPushCategoriesSummary();
    };
  }
  // Disclosure: button toggles aria-expanded + the grid's [hidden]
  // attribute. CSS chevron rotation listens for aria-expanded="true".
  if (pushCategoriesToggle && pushCategoriesGrid) {
    pushCategoriesToggle.onclick = () => {
      const expanded = pushCategoriesToggle.getAttribute('aria-expanded') === 'true';
      const next = !expanded;
      pushCategoriesToggle.setAttribute('aria-expanded', String(next));
      if (next) pushCategoriesGrid.removeAttribute('hidden');
      else pushCategoriesGrid.setAttribute('hidden', '');
    };
  }



  // ── Mark all read — escape hatch for a stuck badge. Clears the
  // in-memory unread map, fires syncBadge → clears the app icon
  // dot, and triggers a parley:unread-changed event so the drawer
  // strips per-row indicators. Hint shows current total so the
  // user knows what they're clearing.
  function refreshMarkAllReadHint(): void {
    if (!setMarkAllReadHint) return;
    const n = totalUnreadCount();
    setMarkAllReadHint.textContent = n > 0
      ? `${n} unread across all chats`
      : 'no unread events tracked';
  }
  refreshMarkAllReadHint();
  if (typeof window !== 'undefined') {
    window.addEventListener('parley:unread-changed', refreshMarkAllReadHint);
  }
  if (setMarkAllRead) setMarkAllRead.onclick = () => {
    clearAllUnread();
    activityStore.markAllRead();
    refreshMarkAllReadHint();
  };

  if (setCommitPhrase) setCommitPhrase.onchange = () => {
    // Empty string = commit-word disabled. Non-empty = that phrase.
    set('commitPhrase', setCommitPhrase.value.trim().toLowerCase());
  };
  if (setCommitDelay) setCommitDelay.oninput = () => {
    set('commitDelaySec', parseFloat(setCommitDelay.value));
    if (setCommitDelayVal) setCommitDelayVal.textContent = `${current.commitDelaySec}s`;
  };
  if (setSilence) setSilence.oninput = () => {
    const val = parseInt(setSilence.value, 10);
    set('silenceSec', val);
    if (setSilenceVal) setSilenceVal.textContent = val === 0 ? 'Off' : `${val}s`;
    if (handlers.onAutoSendChange) handlers.onAutoSendChange();
  };
  // Nav keyword strings — persisted on blur (text input is awkward
  // for per-keystroke saves). Empty = that command disabled; aliases
  // separated with "|" (e.g. "previous chat|back chat").
  // Listen-mode setting — STT engine local|silence-only (server reserved
  // for v1). Sendword + silence-cutoff for both modes live in the
  // Streaming group above (commitPhrase, silenceSec); they used to be
  // duplicated here but are now shared via shared/handsfree.ts.
  if (setListenStt) setListenStt.onchange = () => {
    set('listenSttEngine' as any, setListenStt.value);
  };
  if (setBarge) setBarge.onchange = () => { set('bargeIn', setBarge.checked); };
  if (setAudioFeedback) setAudioFeedback.oninput = () => {
    const pct = parseInt(setAudioFeedback.value, 10);
    set('audioFeedbackVolume', pct / 100);
    if (setAudioFeedbackVal) setAudioFeedbackVal.textContent = audioFeedbackLabel(pct / 100);
  };
  if (setBargeSens) setBargeSens.oninput = () => {
    const sensitivity = parseInt(setBargeSens.value, 10);
    set('bargeVadThreshold' as any, sensitivityToVadThreshold(sensitivity));
    if (setBargeSensVal) setBargeSensVal.textContent = `${sensitivity}%`;
  };
  if (setFontSize) setFontSize.oninput = () => {
    set('contentSize', parseInt(setFontSize.value, 10));
    if (setFontSizeVal) setFontSizeVal.textContent = `${current.contentSize}px`;
    applyVisuals();
  };
  if (setGutter) setGutter.oninput = () => {
    set('transcriptGutter', parseInt(setGutter.value, 10));
    if (setGutterVal) setGutterVal.textContent = `${current.transcriptGutter}%`;
    applyVisuals();
  };
  if (setReaderWidth) setReaderWidth.oninput = () => {
    set('readerWidthPct', parseInt(setReaderWidth.value, 10));
    if (setReaderWidthVal) setReaderWidthVal.textContent = `${current.readerWidthPct}%`;
    applyVisuals();   // live: the open full-screen column follows the slider
  };
  if (setPanelWidth) setPanelWidth.oninput = () => {
    set('panelMaxWidthPct', parseInt(setPanelWidth.value, 10));
    if (setPanelWidthVal) setPanelWidthVal.textContent = `${current.panelMaxWidthPct}%`;
    // The drag-resizer reads this value live (via a getter) on the next
    // drag, so raising the ceiling takes effect immediately with no reload.
    // Broadcast so any open drawer wider than a freshly-LOWERED ceiling can
    // re-clamp itself now rather than waiting for the next drag.
    window.dispatchEvent(new CustomEvent('parley:panel-max-width-changed'));
  };
  // Hotkey inputs — click-to-capture. Focus the field, press a key
  // combination, and we format it as a string and save. Cmd is used as
  // the conventional Mac modifier name; the matcher accepts either Cmd
  // (metaKey) or Ctrl (ctrlKey) at runtime.
  function attachHotkeyCapture(el: HTMLInputElement | null, settingsKey: 'hotkeyToggleCall' | 'hotkeyToggleMic' | 'hotkeyToggleMeeting' | 'hotkeyDocTabs' | 'hotkeyFocusComposer' | 'hotkeyFocusSessions' | 'hotkeyToggleArtifacts' | 'hotkeyToggleActivity' | 'hotkeyTogglePins') {
    if (!el) return;
    el.addEventListener('keydown', (e: KeyboardEvent) => {
      // Don't capture lone modifier keypresses; wait until a "real" key
      // is also pressed so the combo means something.
      if (e.key === 'Meta' || e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt') return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        // Cancel: restore prior value, blur.
        el.value = (current as any)[settingsKey] || '';
        el.blur();
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        // Clear the binding entirely (user wants no hotkey for this action).
        el.value = '';
        set(settingsKey as any, '');
        broadcastHotkeyChange();
        el.blur();
        return;
      }
      const parts: string[] = [];
      if (e.metaKey) parts.push('Cmd');
      if (e.ctrlKey) parts.push('Ctrl');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      // Normalize the key part: single chars uppercased; named keys
      // passed through. Digits come from e.code, not e.key — with Shift
      // held, e.key is the layout's shifted symbol ('@' for Shift+2 on
      // US), which would poison the stored combo for the doc-tabs field
      // where the digit is what gets generalized.
      const codeDigit = /^Digit(\d)$/.exec(e.code)?.[1];
      const key = codeDigit ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key);
      parts.push(key);
      const combo = parts.join('+');
      el.value = combo;
      set(settingsKey as any, combo);
      broadcastHotkeyChange();
      el.blur();
    });
  }

  // Tooltips on hotkey-bound buttons (btn-call, btn-mic) cache the
  // formatted hotkey at render time. When a rebind happens, broadcast
  // so the tooltip-rendering code in main.ts can re-run. Cheap event;
  // single subscriber today (applyMicModeUi).
  function broadcastHotkeyChange(): void {
    try {
      window.dispatchEvent(new CustomEvent('parley:hotkeys-changed'));
    } catch { /* SSR / event-disallowed env */ }
  }
  attachHotkeyCapture(setHotkeyCall, 'hotkeyToggleCall');
  attachHotkeyCapture(setHotkeyMic, 'hotkeyToggleMic');
  attachHotkeyCapture(setHotkeyMeeting, 'hotkeyToggleMeeting');
  attachHotkeyCapture(setHotkeyDocTabs, 'hotkeyDocTabs');
  attachHotkeyCapture(setHotkeyFocusComposer, 'hotkeyFocusComposer');
  attachHotkeyCapture(setHotkeyFocusSessions, 'hotkeyFocusSessions');
  attachHotkeyCapture(setHotkeyToggleArtifacts, 'hotkeyToggleArtifacts');
  attachHotkeyCapture(setHotkeyToggleActivity, 'hotkeyToggleActivity');
  attachHotkeyCapture(setHotkeyTogglePins, 'hotkeyTogglePins');

  if (setTheme) setTheme.onchange = () => {
    set('theme', setTheme.value);
    if (handlers.onThemeChange) handlers.onThemeChange();
  };
  if (setAgentActivity) setAgentActivity.onchange = () => {
    // No handler callback — activityRow.ts reads settings.get() per call,
    // so the next tool event picks up the new mode automatically.
    set('agentActivity', setAgentActivity.value as any);
  };

  // Cap-only "Reset Server URL" — the row is removed in PWA by
  // applyPlatformGates() (data-platform="cap" attribute), so the
  // getElementById here returns null in PWA and the handler isn't
  // attached.
  //
  // Action: post a webkit.messageHandlers.parleyReset message to
  // the native side, which loads the bundled bootstrap with
  // ?config=1 in the WebView. We can't navigate JS-side to
  // capacitor://localhost from an HTTPS origin (Cap WebView blocks
  // that scheme transition for security). The native bridge does
  // it via webView.load(URLRequest(bundleURL)).
  //
  // The bootstrap reads ?config=1 to suppress auto-redirect and
  // pre-fill with the current saved URL.
  const setResetServer = document.getElementById('set-reset-server') as HTMLButtonElement | null;
  if (setResetServer) {
    setResetServer.addEventListener('click', () => {
      // No confirm() — WKWebView silently suppresses JS dialogs
      // without a custom UIDelegate handler, AND the action itself
      // is benign (saved URL is preserved as the default in the
      // bootstrap form). One tap = reset.
      // The native handler is parleyReset (renamed 2026-08-20; the
      // rebuilt app has been installed since, so no legacy fallback).
      const handlers = (window as any).webkit?.messageHandlers;
      const handler = handlers?.parleyReset;
      log(`[settings] reset-server tap (handler=${!!handler})`);
      if (handler && typeof handler.postMessage === 'function') {
        try { handler.postMessage({}); }
        catch (e: any) { console.warn('[settings] parleyReset postMessage failed:', e?.message || e); }
      } else {
        // No bridge — likely a misconfigured Cap build (or developer
        // pointed Cap at a URL that bypasses the bundled bootstrap).
        // Fall back to the JS-side navigation (works in Capacitor's
        // own dev mode and is harmless in real builds).
        try { window.location.href = 'capacitor://localhost/?config=1'; }
        catch (_) { /* noop */ }
      }
    });
  }

  // Settings panel toggle — #sb-settings, an item of the sidebar footer menu
  // (src/sidebarMenu.ts; it was a footer button until 2026-12-14).
  // Panel is a modal overlay (same shape as #info-panel); close via X button,
  // Esc key, or backdrop click.
  const btnSet = $any('sb-settings');
  const panel = $any('settings');
  const openPanel = () => {
    if (!panel) return;
    // A phone opens on the root list (a deep link drills right after).
    resetDrillFn?.();
    panel.classList.add('on');
    // Suppress accidental clicks on the header buttons while settings is
    // open. The settings backdrop already intercepts taps there because
    // it's a fullscreen overlay, BUT the X button at the top of the
    // bottom-sheet is vertically aligned with a header button on a
    // typical phone — finger motion after the X tap-up was landing on it.
    // Disabling pointer-events on
    // .toolbar while .settings.on is active makes the toolbar unable to
    // receive the synthetic-click that iOS fires post-touchend.
    document.body.classList.add('settings-modal-open');
    // Schema-driven agent settings (model picker, future persona/temp/...).
    // Replaces the legacy refreshModelState path; the agent now declares
    // what's user-tunable via /v1/settings/schema.
    agentSettings.load().catch(() => {});
    speechSettingsUi.onSettingsOpen();
    tasksSettings.load().catch(() => {});
    statusSettings.load().catch(() => {});
    storageSettings.load().catch(() => {});
    modelHandlers.reloadKeyterms?.();
  };
  const closePanel = () => {
    for (const guard of closeGuards) if (!guard()) return;
    window.dispatchEvent(new CustomEvent('parley:settings-closed'));
    // Re-fetch the schema on close so changes made by parallel clients
    // (CLI, sibling tab) surface the next time the panel opens. Cheap:
    // one HTTP roundtrip; runs after the close animation starts so it
    // doesn't block the dismiss.
    agentSettings.load().catch(() => {});
    speechSettingsUi.onSettingsOpen();
    tasksSettings.load().catch(() => {});
    statusSettings.load().catch(() => {});
    storageSettings.load().catch(() => {});
    // Suppress toolbar clicks for a brief delay AFTER close to cover the
    // remainder of the iOS touch sequence (touchend → click). 350ms is
    // long enough for the synthetic click to fire and be ignored, short
    // enough that the user doesn't notice the toolbar is dead.
    document.body.classList.add('settings-just-closed');
    setTimeout(() => document.body.classList.remove('settings-just-closed'), 350);
    document.body.classList.remove('settings-modal-open');
    // Force-hide via inline style as a belt-and-braces against any
    // stylesheet override that might survive the class removal.
    if (panel) {
      panel.classList.remove('on');
      panel.style.display = 'none';
      // Restore stylesheet authority on next open: the .on class adds
      // display:flex; without clearing the inline style, openPanel's
      // class-add would race the inline 'none'. Defer the cleanup so
      // it doesn't fire mid-close-animation.
      setTimeout(() => { if (panel) panel.style.display = ''; }, 50);
    }
  };
  if (btnSet) btnSet.onclick = openPanel;
  let resetDrillFn: (() => void) | null = null;

  openPanelFn = openPanel;
  closePanelFn = closePanel;
  usageSettings.init();
  skillsSettings.init();
  memorySettings.init();
  // Wire the section-nav buttons (desktop two-column shell). Click swaps
  // which `.settings-group[data-section]` is visible; mobile breakpoint
  // CSS overrides this and shows them all stacked. See index.html
  // `.settings-shell` and styles/app.css `.settings-nav-btn`.
  const navBtns = panel ? Array.from(panel.querySelectorAll<HTMLButtonElement>('.settings-nav-btn')) : [];
  // A nav button can own several groups: `data-nav-target` on a group names the
  // button that reveals it (the three voice groups share the "Voice" tab); groups
  // without it are shown by the button whose target equals their data-section.
  const groups = panel ? Array.from(panel.querySelectorAll<HTMLElement>('.settings-group[data-section]')) : [];
  const navTargetOf = (g: HTMLElement) => g.dataset.navTarget || g.dataset.section!;
  // Phone layout (≤699px, spec G1 2026-12-16 — the iPhone's settings):
  // the root screen is the nav itself, one icon row per section (same
  // names and order as the desktop nav) opening a nested screen with a
  // back button. `.settings-drilled` on #settings marks a nested screen;
  // the title bar names the section. Desktop never sets it.
  const isPhone = () => typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 699px)').matches;
  const titleEl = panel?.querySelector<HTMLElement>('#settings-title') ?? null;
  const backBtn = panel?.querySelector<HTMLButtonElement>('#settings-back') ?? null;
  const sheet = panel?.querySelector<HTMLElement>('.settings-inner') ?? null;
  // Each nav row gets the shared chevron (hidden on desktop by CSS).
  for (const btn of navBtns) {
    if (btn.querySelector('.settings-nav-chev')) continue;
    const chev = document.createElement('span');
    chev.className = 'settings-nav-chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.innerHTML = icon('chevronRight', { size: 16 });
    btn.appendChild(chev);
  }
  let drilled: string | null = null;
  const links = Array.from(panel?.querySelectorAll<HTMLButtonElement>('button.settings-link') ?? []);
  const pane = panel?.querySelector<HTMLElement>('.settings-content');
  let detailLink: HTMLButtonElement | undefined;
  let returnScroll = 0;
  const setDrilled = (target: string | null, link?: HTMLButtonElement) => {
    detailLink = link;
    for (const button of links) {
      const detail = document.getElementById(button.getAttribute('aria-controls')!);
      if (detail) detail.hidden = button !== link;
    }
    panel?.classList.toggle('settings-detail-open', !!link);
    drilled = isPhone() ? target : null;
    panel?.classList.toggle('settings-drilled', !!drilled);
    const label = drilled ? (navBtns.find((b) => b.dataset.target === drilled)?.querySelector('span:not(.settings-nav-chev)')?.textContent || '') : '';
    if (titleEl) titleEl.textContent = link?.querySelector('.row-text')?.textContent || label || 'Settings';
    if (backBtn) {
      backBtn.hidden = !drilled && !link;
      backBtn.title = link ? 'Back to Voice' : 'Back to Settings';
      backBtn.setAttribute('aria-label', backBtn.title);
    }
    // A heading that only repeats the screen's title goes; the sub-headings
    // of a section with several groups (Voice input / output / phrases,
    // System checks under Integrations) stay.
    for (const g of groups) {
      const l = g.querySelector<HTMLElement>(':scope > .group-label');
      l?.classList.toggle('dup-title', !!drilled && (l.textContent || '').trim() === label);
    }
    if (sheet) sheet.scrollTop = 0;
  };
  const goBack = () => {
    for (const guard of closeGuards) if (!guard()) return;
    if (detailLink) {
      const link = detailLink;
      setDrilled('voice');
      const scroll = isPhone() ? sheet : pane;
      if (scroll) scroll.scrollTop = returnScroll;
      link.focus({ preventScroll: true });
      link.scrollIntoView({ block: 'nearest' });
      return;
    }
    const was = drilled;
    setDrilled(null);
    navBtns.find((b) => b.dataset.target === was)?.focus({ preventScroll: true });
  };
  backBtn?.addEventListener('click', goBack);
  window.matchMedia?.('(max-width: 699px)').addEventListener?.('change', () => setDrilled(null));
  // ── Advanced mode (show advanced controls on demand).
  // Three sources of "advanced": whole sections / nav buttons marked
  // `data-advanced` in index.html, Parley-native rows marked the same,
  // and agent-declared rows whose schema says `advanced: true`
  // (agentSettings.ts stamps `data-advanced` on those). Basic mode hides
  // them all (class, not [hidden] — the phone layout forces [hidden]
  // groups visible) and leaves a one-line hint per section so nothing
  // feels lost. Per device, remembered.
  //
  // The tier of a section is DERIVED, not listed (2026-12-14): a group
  // with nothing basic left in it hides in basic mode, and so does a nav
  // button all of whose groups are hidden. So the flag on each row is the
  // only thing that decides — a fork whose agent publishes one basic row
  // into "Voice phrases" or "Interaction" gets that section, with that
  // row, in basic mode, without touching this file.
  const ADV_KEY = 'parley.settings.advanced';
  const advToggle = panel?.querySelector<HTMLInputElement>('#settings-advanced-toggle') ?? null;
  const readAdvanced = (): boolean => { try { return localStorage.getItem(ADV_KEY) === '1'; } catch { return false; } };
  /** Nothing in the group survives basic mode: it is marked advanced as a
   *  whole, or every child besides its label and the hint is. */
  const advancedOnly = (group: HTMLElement): boolean => {
    if (group.hasAttribute('data-advanced')) return true;
    let marked = 0;
    for (const el of Array.from(group.children)) {
      if (el.classList.contains('group-label') || el.classList.contains('settings-advanced-hint')) continue;
      if (!el.hasAttribute('data-advanced')) return false;
      marked += 1;
    }
    return marked > 0;
  };
  const advancedOnlyTarget = (target: string, btn?: HTMLElement): boolean => {
    if (btn?.hasAttribute('data-advanced')) return true;
    const owned = groups.filter((g) => navTargetOf(g) === target);
    return owned.length > 0 && owned.every(advancedOnly);
  };
  const applyAdvanced = () => {
    const on = readAdvanced();
    const was = document.body.classList.contains('settings-advanced');
    document.body.classList.toggle('settings-advanced', on);
    // The call options menu shows its advanced rows by this too (main.ts).
    if (was !== on) { try { window.dispatchEvent(new CustomEvent(ADVANCED_CHANGED_EVENT)); } catch { /* non-browser */ } }
    if (advToggle) advToggle.checked = on;
    const phone = isPhone();
    for (const group of groups) {
      const wholeGroup = advancedOnly(group);
      // Rows a phone never shows (hotkeys) are not "more" there.
      const rows = Array.from(group.querySelectorAll<HTMLElement>('.row[data-advanced]'))
        .filter((r) => !(phone && r.hasAttribute('data-desktop-only')));
      group.classList.toggle('adv-hidden', !on && wholeGroup);
      let hint = group.querySelector<HTMLElement>(':scope > .settings-advanced-hint');
      const n = rows.length;
      if (!on && !wholeGroup && n > 0) {
        if (!hint) {
          hint = document.createElement('div');
          hint.className = 'settings-advanced-hint hint';
          group.appendChild(hint);
        }
        hint.textContent = `${n} more in Advanced mode`;
        hint.hidden = false;
      } else if (hint) {
        hint.hidden = true;
      }
    }
    for (const btn of navBtns) {
      btn.classList.toggle('adv-hidden', !on && advancedOnlyTarget(btn.dataset.target || '', btn));
    }
    // The section on screen may have just vanished: fall back to the first.
    const active = navBtns.find((b) => b.classList.contains('active'));
    if (active && active.classList.contains('adv-hidden')) showSectionFn?.(navBtns[0]?.dataset.target || 'notifications', { drill: false });
  };
  advToggle?.addEventListener('change', () => {
    try { localStorage.setItem(ADV_KEY, advToggle.checked ? '1' : '0'); } catch { /* private mode */ }
    applyAdvanced();
  });
  // Agent rows render asynchronously; re-apply when they land.
  window.addEventListener('agent-schema-loaded', applyAdvanced);
  // ── Search (src/settings/search.ts): a client-side filter over the
  // rendered rows. Re-applied when rows change under it (agent schema
  // landing, Advanced mode flipping); cleared by picking a section.
  const searchInput = panel?.querySelector<HTMLInputElement>('#settings-search') ?? null;
  const searchEmpty = panel?.querySelector<HTMLElement>('#settings-search-empty') ?? null;
  const runSearch = () => {
    if (!panel || !searchInput) return;
    const q = searchInput.value;
    const shown = applySearch(panel, q, readAdvanced());
    if (searchEmpty) searchEmpty.hidden = !(q.trim() && shown === 0);
  };
  const clearSearch = () => {
    if (!searchInput || !searchInput.value) return;
    searchInput.value = '';
    runSearch();
  };
  searchInput?.addEventListener('input', () => {
    if (detailLink) setDrilled(null);
    runSearch();
  });
  // Integrations / system-check rows are rebuilt on every load (open, Test,
  // a finished flow): keep an active query applied to the fresh rows.
  window.addEventListener('health-checks-loaded', runSearch);
  // Esc in a non-empty search clears it instead of closing the panel.
  searchInput?.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape' && searchInput.value) { e.stopPropagation(); clearSearch(); }
  });
  window.addEventListener('agent-schema-loaded', runSearch);
  advToggle?.addEventListener('change', runSearch);
  // Section ids that moved under another nav button keep working as deep
  // links: Health became the "System checks" group of Integrations (2026-10-26).
  // Cron became Tasks (2026-12-14); `/cron` and old deep links still land there.
  const SECTION_ALIASES: Record<string, string> = { health: 'integrations', cron: 'tasks' };
  const showSection = (rawTarget: string, opts: { drill?: boolean } = {}) => {
    const control = document.getElementById(rawTarget);
    const detail = control?.closest('.settings-detail');
    const link = links.find(b => b.getAttribute('aria-controls') === detail?.id || b === control);
    const target = link ? 'voice' : SECTION_ALIASES[rawTarget] || rawTarget;
    const scroll = (isPhone() ? sheet : pane)?.scrollTop ?? 0;
    // A deep link into an advanced section (/cron, Settings › Storage from a
    // digest) is intent: turn Advanced mode on rather than show nothing.
    const targetBtn = navBtns.find((b) => b.dataset.target === target);
    if ((advancedOnlyTarget(target, targetBtn) || (link && control?.closest('[data-advanced]'))) && !readAdvanced()) {
      try { localStorage.setItem(ADV_KEY, '1'); } catch { /* private mode */ }
      applyAdvanced();
    }
    clearSearch();
    for (const btn of navBtns) {
      const on = btn.dataset.target === target;
      btn.classList.toggle('active', on);
      if (on) btn.setAttribute('aria-current', 'page'); else btn.removeAttribute('aria-current');
    }
    for (const group of groups) {
      group.hidden = navTargetOf(group) !== target;
    }
    // Desktop: the content pane scrolls on its own; a new section starts at its top.
    if (pane) pane.scrollTop = 0;
    // Phone: "go to section" opens its nested screen (a nav tap, /cron →
    // Settings › Tasks). The Advanced-mode fallback below does not drill.
    if (opts.drill !== false || detailLink) setDrilled(target, link);
    if (link) {
      returnScroll = scroll;
      backBtn?.focus({ preventScroll: true });
    }
  };
  for (const link of links) link.onclick = () => showSection(link.id);
  for (const btn of navBtns) {
    btn.onclick = () => {
      const t = btn.dataset.target;
      if (t) showSection(t);
    };
  }
  showSectionFn = showSection;
  resetDrillFn = () => setDrilled(null);
  applyAdvanced();

  const closeBtn = $any('settings-close');
  if (closeBtn) {
    // Multiple event paths so iOS Safari's occasional click-event drop
    // (when the button is positioned absolutely inside an overflow:auto
    // container) can't strand the user with no exit. pointerup fires
    // before click and is more robust on iOS PWA. preventDefault stops
    // the synthetic click from firing afterwards (avoids double-close).
    const handle = (e: Event) => { e.preventDefault(); e.stopPropagation(); closePanel(); };
    closeBtn.addEventListener('pointerup', handle);
    closeBtn.addEventListener('click', handle);
  }
  if (panel) {
    // Clicking the backdrop (outside .settings-inner) closes.
    panel.addEventListener('click', (e: MouseEvent) => {
      if (e.target === panel) closePanel();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !panel?.classList.contains('on')) return;
    if (detailLink || drilled) goBack();
    else closePanel();
  });

  // Swipe-down to dismiss on mobile — bottom-sheet shape only. Viewport
  // guard kept here at the call-site so the desktop path doesn't even
  // import the gesture module. See ./settings/mobile-bottomsheet.ts for
  // the gesture impl and the rationale on why this is mobile-only.
  if (window.innerWidth <= 699) {
    const handle = $any('settings-handle');
    const inner = panel ? (panel.querySelector('.settings-inner') as HTMLElement | null) : null;
    if (handle && inner) {
      // Dynamic import: keeps the gesture code out of the desktop bundle's
      // hot path (the viewport check above already gates execution; this
      // additionally defers the network fetch).
      import('./settings/mobile-bottomsheet.ts').then(({ attachMobileBottomsheetDismiss }) => {
        attachMobileBottomsheetDismiss(handle, inner, closePanel);
      });
    }
  }

  // (Legacy set-model dropdown handler removed — agentSettings.ts now
  // owns the model picker via the /v1/settings/* schema contract.)

  // Expand checkbox hit area to the entire row — clicking the label (handled
  // natively via `for=`) or the hint/padding (handled here) toggles the
  // checkbox. Skip when the click target is itself an interactive element
  // so the native label + inline inputs keep their own semantics.
  if (panel) {
    panel.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest('.row') as HTMLElement | null;
      if (!row) return;
      const cb = row.querySelector('input[type=checkbox]') as HTMLInputElement | null;
      if (!cb) return;
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'LABEL') return;
      cb.click();
    });
  }

  // Settings-panel open / close drive the agent-settings refresh now;
  // see openPanel/closePanel above. The legacy refreshModelState + 30s
  // poll talked to per-backend listModels/setModel/getCurrentModel
  // methods the proxy-client adapter doesn't implement — kept here as
  // dead code only because main.ts still references the modelHandlers
  // surface for attachment-button gating.
}
