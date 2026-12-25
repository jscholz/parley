/**
 * @fileoverview Parley — main entry point. Wires all modules together.
 * No logic lives here — just imports + initialization + cross-module callbacks.
 */

import { choiceRow, callOptions, menuRow } from './ui/menuRows.ts';
import { voiceType } from './audio/realtime/voiceProtocol.ts';
import { delegationsOpen, handoverCue, newHandoverCueState } from './audio/realtime/handoverCues.ts';
import { loadConfig, getConfig, gwWsUrl, getAppName, applyAgentLabel, applySkinning, onConfigUnreachable, onConfigChanged } from './config.ts';
import { applyCapabilitiesAtBoot } from './capabilities.ts';
import { log, diag, setDebugElement } from './util/log.ts';
import { apiUrl, isLocalShell } from './apiBase.ts';
import { showReconnectModal } from './reconnectModal.ts';
import { mountDevPill, isDevMode } from './util/devMode.ts';
import {
  waitForSwActivation,
  initPassiveUpdateDetector,
  initBuildStampWatch,
  installForceUpdateConsoleHook,
} from './swLifecycle.ts';
import { handleNotification, handleUserMessage } from './backendEvents.ts';
import { initAppTooltip } from './util/tooltip.ts';
import { shouldDropAbandonedChat } from './util/abandonedChat.ts';
import { initScrollDiag } from './scrollDiag.ts';
import {
  initModelCapabilities,
  canAttachFiles,
  fetchModelCaps,
  getVisionFallbackModel,
} from './modelCapabilities.ts';
// streamingIndicator.ts removed — Crack A: rendering is projection-driven.
import {
  initSessionResume,
  replaySessionMessages,
  loadEarlierHistory,
  loadLaterHistory,
  loadGapHistory,
  jumpToLatest,
  drillToMessageInViewedSession,
  prewarmPinnedWindows,
  prewarmActivityWindows,
} from './sessionResume.ts';
import { initNotifications } from './notifications/index.ts';
import * as badge from './notifications/badge.ts';
import { loadMutes } from './notifications/mutes.ts';
import { initVisibilityReporting } from './notifications/visibility.ts';
import * as status from './status.ts';
import { toast } from './toast.ts';
import * as settings from './settings.ts';
import * as setupWizard from './setupWizard.ts';
import * as sessionPins from './sessionPins.ts';
import * as sessionIdentity from './sessionIdentity.ts';
import * as headphones from './audio/shared/headphones.ts';
import * as vadRouting from './audio/shared/vadRouting.ts';
import * as theme from './theme.ts';
import * as wakeLock from './wakeLock.ts';
import * as chat from './chat.ts';
import * as backend from './backend.ts';
import * as conversations from './conversations.ts';
import * as sessionDrawer from './sessionDrawer.ts';
import * as switchCtl from './switchController.ts';
import * as cmdkPalette from './cmdkPalette.ts';
import * as reachability from './net/reachability.ts';
import * as hotkeysHelp from './hotkeysHelp.ts';
import * as sidebarMenu from './sidebarMenu.ts';
import { initPinDrawer, openAllDocs, toggleRightDrawer, goToRightDrawerTab } from './pins/drawer.ts';
import { initCapturePill, hotkeyToggleMeetingCapture } from './capture/pill.ts';
import { initMeetingsIndex } from './capture/meetingsIndex.ts';
import { initTranscriptHighlight } from './transcriptHighlight.ts';
import { installUnreadDividerRetire } from './markUnreadFrom.ts';
import { installImageViewer } from './imageViewer.ts';
import { installPhoneLinks } from './phoneLinks.ts';
import * as inAppBanner from './notifications/inAppBanner.ts';
import * as approvalActions from './notifications/approvalActions.ts';
import { installExternalLinkHandler } from './native/externalLinks.ts';
import { installExternalLinkGuard } from './externalLinkGuard.ts';
import { installJitterWatch } from './util/jitterWatch.ts';
import { installPerfWatch } from './perfWatch.ts';
import { mountSummary } from './transcript/index.ts';
import { initMessageActions } from './messageActions.ts';
import { startRelativeStampTicker } from './util/relativeTime.ts';
import { installHoverAfterScroll } from './util/hoverAfterScroll.ts';
import { parseChatDeepLink } from './util/chatDeepLink.ts';
import * as activityStore from './notifications/activityStore.ts';
import { attachSliderTouchAll } from './sliderTouch.ts';
import { createDrawer } from './Drawer.ts';
import * as clickFreezeDiag from './clickFreezeDiag.ts';
import { installComposerLatencyDiag } from './composerLatencyDiag.ts';
import * as remoteControl from './remoteControl.ts';
import * as multiSelect from './multiSelect.ts';
import * as agentSettingsMod from './agentSettings.ts';
import { primeAudio, getSharedAudioCtx, getMicAnalyser } from './audio/shared/platform.ts';
import { cancelReplyTts } from './audio/turn-based/tts.ts';
import * as ttsModule from './audio/turn-based/tts.ts';
import * as replyNavigator from './audio/turn-based/replyNavigator.ts';
import * as replyPlayer from './audio/turn-based/replyPlayer.ts';
import * as audioSession from './audio/shared/session.ts';
import * as capture from './audio/shared/capture.ts';
import { setMicPeakListener } from './audio/shared/micMeter.ts';
import { attachCard } from './cards/attach.ts';
import { registerCard } from './cards/registry.ts';
import * as ambient from './ambient.ts';
import { playFeedback, warmFeedback, primeFeedback } from './audio/shared/feedback.ts';
import * as memo from './audio/shared/memo.ts';
import * as recorderBar from './audio/shared/recorderBar.ts';
import * as turnbased from './audio/turn-based/turnbased.ts';
import * as handsfree from './audio/shared/handsfree.ts';
import * as queue from './queue.ts';
import * as voiceMemos from './voiceMemos.ts';
import * as memoCard from './memoCard.ts';
import * as attachments from './attachments.ts';
import * as photoCapture from './photoCapture.ts';
import * as draft from './draft.ts';
import * as composer from './composer.ts';
import * as composerDrafts from './composerDrafts.ts';
import { initDraftSync } from './draftSync.ts';
import * as dictationBinding from './dictationBinding.ts';
import * as questionPopup from './questionPopup.ts';
import * as selectToQuote from './selectToQuote.ts';
import * as docStore from './rightDrawer/docStore.ts';
import { selectDocTab, docPrefixIsBareCmd, DRAWER_TAB_DIGITS } from './rightDrawer/docTabs.ts';
import * as slashCommands from './slashCommands.ts';
import * as webrtcControls from './audio/realtime/controls.ts';
import * as webrtcConnection from './audio/realtime/realtime.ts';
import * as webrtcDictation from './audio/realtime/dictation.ts';
import * as webrtcDictate from './audio/realtime/dictate.ts';
import * as browserDictate from './audio/streaming/browserDictate.ts';
import { defaultLocalFirstProvider as localDictation, TAIL_OVERLAP_FRAMES } from './audio/realtime/localFirstDictation.ts';
import { replaceDictated } from './dictationSplice.ts';
import * as webrtcSuppress from './audio/realtime/suppress.ts';
import * as callStyle from './audio/realtime/callStyle.ts';
import { initCallSettings } from './settings/callSettings.ts';
import * as liveCamera from './audio/realtime/liveCamera.ts';
import * as liveCallPanel from './audio/realtime/liveCallPanel.ts';
import * as speechCaps from './speechCapabilities.ts';
import * as bgTrace from './bgTrace.ts';
import * as transcriptStore from './transcript/store.ts';
import { bindTranscriptPipeline } from './transcript/index.ts';
import { flushScrollPosition } from './chatScrollPositions.ts';
import { setStayAliveHint as setProxyStayAliveHint } from './proxyClient.ts';
import * as listenReply from './listenReplyState.ts';
import * as handlers from './backendEventHandlers.ts';
import * as memoOutbox from './memoOutbox.ts';
import { createVoiceController } from './voiceController.ts';

// Card kind modules
import imageCard from './cards/kinds/image.ts';
import videoCard from './cards/kinds/video.ts';
import audioCard from './cards/kinds/audio.ts';
import attachmentCard from './cards/kinds/attachment.ts';
import youtubeCard from './cards/kinds/youtube.ts';
import spotifyCard from './cards/kinds/spotify.ts';
import linksCard from './cards/kinds/links.ts';
import markdownCard from './cards/kinds/markdown.ts';
import loadingCard from './cards/kinds/loading.ts';
import { formatHotkey } from './util/hotkeyNotation.ts';
import { mountGlyphs } from './ui/icons.ts';
import { initPlusMenu } from './composerPlusMenu.ts';
import * as emptyChat from './emptyChat.ts';
// Hand-overs out on the live call, for the status line (counted only: liveVoice.ts plays the cues).
let liveHandovers = newHandoverCueState();

// ─── State ──────────────────────────────────────────────────────────────────

/** Restore pending memo cards from IndexedDB through the transcript
 *  MODEL (writer migration 2026-07-13): register each record in the
 *  memoCard registry and upsert its decoration into the chat it was
 *  RECORDED in (rec.chatId). Legacy records without a chatId land in
 *  the currently-focused chat, matching the old float-to-current
 *  behavior. Idempotent — addDecoration upserts by key. */
async function restoreMemoCards() {
  try {
    const memos = await voiceMemos.getAll();
    for (const rec of memos) {
      const chatId = rec.chatId ?? switchCtl.focusedId() ?? backend.getCurrentSessionId?.() ?? null;
      memoCard.registerRec(rec, rec.chatId ?? null);
      if (chatId) {
        transcriptStore.addDecoration(chatId, {
          key: `memo:${rec.id}`, kind: 'memo', memoId: rec.id, timestamp: rec.timestamp || Date.now(),
        });
      }
    }
    if (memos.length) {
      log('restored', memos.length, 'memo card(s) from IndexedDB');
      chat.forceScrollToBottom();
    }
  } catch (e) { log('memo restore failed:', e.message); }
}

let memoActive = false;  // true while voice-memo recording bar is shown
/** The chat an IN-FLIGHT batch dictation (mic tap with dictateRealtime
 *  off — recording bar + checkmark) was started in, or null when the
 *  recording isn't a dictation. Module-scoped rather than local to
 *  startMemo because the view-commit listener has to know, while the
 *  recording is still running, whether the checkmark now points at a
 *  chat the user has left. Cleared by exitMemoMode. */
let batchDictateOrigin: string | null = null;

// releaseCaptureIfActive is defined as a closure inside boot() so it can
// close the WebRTC peer connection cleanly when slash-commands or other
// reset paths fire.
let releaseCaptureIfActive: () => void = () => {};

/** Remove DOM elements whose `data-platform` attribute doesn't
 *  match the current runtime. Single source of truth for platform-
 *  specific UI gating. Replaces ad-hoc CSS class gates that
 *  specificity wars could leak through.
 *
 *  Supported values (single-value only for now — multi-value
 *  semantics deferred until a real second case justifies the
 *  parser; see the design discussion 2026-05-10 for context):
 *    - 'cap'      → only when running inside Cap WKWebView
 *    - 'pwa'      → only when NOT in Cap (Safari standalone, Chrome, …)
 *    - 'desktop'  → hover + fine pointer (mouse-having devices)
 *    - 'mobile'   → not-desktop
 *
 *  Removed via el.remove() rather than display:none so they can't
 *  tab-focus, fire events, or be announced by AT. Platform is
 *  fixed at boot — no toggle needed. */
function applyPlatformGates(): void {
  const isCap = document.documentElement.classList.contains('capacitor-app');
  const isDesktop = typeof window !== 'undefined'
    && window.matchMedia?.('(hover: hover) and (pointer: fine)').matches === true;
  document.querySelectorAll<HTMLElement>('[data-platform]').forEach(el => {
    const want = el.dataset.platform || '';
    let visible = true;
    if (want === 'cap')          visible = isCap;
    else if (want === 'pwa')     visible = !isCap;
    else if (want === 'desktop') visible = isDesktop;
    else if (want === 'mobile')  visible = !isDesktop;
    if (!visible) el.remove();
  });
}

/** True when any call mode is active. Wake-lock + a few other
 *  decisions key off this. Predicate centralised so adding new call
 *  modes (e.g. handsfree) doesn't require auditing every site that
 *  asks "are we in a call?" */
function isInCall(): boolean {
  return turnbased.getState() !== 'idle' || webrtcControls.isOpen() || webrtcControls.isReconnecting();
}

/** Acquire/release the 'setting'-keyed wake-lock based on whether a
 *  call is active AND the user's wakeLock toggle. Idempotent: the
 *  ref-counted holders set in wakeLock.ts no-ops when state matches.
 *
 *  Pre-fix: the lock was acquired on boot if settings.wakeLock=true,
 *  then never released — the phone stayed awake outside calls, draining
 *  battery. Now the lock is gated on isInCall(), so toggling the setting
 *  outside a call is a no-op until the next call starts.
 *
 *  Called from:
 *    - boot (settings.wakeLock=true + already in call after reload)
 *    - settings onWakeLockChange (user toggles)
 *    - webrtcControls onCallStateChange (open/close, mode change)
 *    - turnbased onState (idle ↔ armed/committing/playing/cooldown)
 *
 *  The 'memo' / 'streaming' keys are managed independently in capture.ts. */
function evaluateWakeLock(): void {
  if (settings.get().wakeLock && isInCall()) {
    void wakeLock.acquire('setting');
  } else {
    void wakeLock.release('setting');
  }
}

/** Toggle the composer send button between idle (grey) and active (green).
 *  Sendable = memo recording in progress, typed text, draft content, or
 *  a pending voice transcript ready to send. */
/** Put the caret in the reply box, cursor at the end of whatever draft
 *  is already there (focus() alone can land it at position 0 in some
 *  browsers, which makes Enter-then-type silently prepend). Returns
 *  false when the composer is absent or read-only — the caller then
 *  leaves the keystroke alone rather than claiming it for a no-op. */
function focusComposer(): boolean {
  const input = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  if (!input || readOnlyComposer || input.disabled) return false;
  input.focus();
  const end = input.value.length;
  try { input.setSelectionRange(end, end); } catch { /* not all inputs support it */ }
  return true;
}

function updateSendButtonState() {
  const send = document.getElementById('composer-send') as HTMLButtonElement | null;
  const input = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  if (!send) return;
  const sendable = !readOnlyComposer
    && (memoActive
      || (input?.value?.trim().length ?? 0) > 0
      || draft.hasContent()
      || attachments.hasPending());
  send.classList.toggle('active', sendable);
  send.disabled = !sendable;
  // One primary slot (spec C2): the live-call button while there is
  // nothing to send, the send arrow once there is (or while a memo /
  // batch dictation owns the send button as its finish control).
  send.closest('.composer-primary')?.classList.toggle('shows-send', sendable || send.classList.contains('accept-mode'));
  // Same choke point, same question ("what's in the box?"): the clear ✕
  // is gated on composer content, so every path that re-evaluates the
  // send button must re-evaluate it too. Programmatic writes to
  // composerInput.value (slash commands, dictation, rescue) don't fire
  // an `input` event, and this is the one call they all already make.
  syncComposerEditButtons();
}

/** Gate the composer's clear (✕) and restore (↩) controls on the state
 *  that makes each meaningful — content in the box, and an un-spent undo
 *  buffer for the bound chat respectively. Neither adds chrome at rest
 * . Module-level so updateSendButtonState can
 *  reach it; queries the DOM per call, like its neighbour. */
function syncComposerEditButtons(): void {
  const input = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  const clearBtn = document.getElementById('composer-clear') as HTMLButtonElement | null;
  const restoreBtn = document.getElementById('composer-restore') as HTMLButtonElement | null;
  if (clearBtn) clearBtn.hidden = !input?.value && !attachments.hasPending();
  if (restoreBtn) restoreBtn.hidden = !composerDrafts.hasClearedText(composerDrafts.boundTo());
  // The pair overlays the composer's top-right corner, and a <textarea>
  // cannot reflow around a child — so the field reserves right-hand room
  // ONLY while one of them is actually showing. Padding permanently would
  // cost ~9% of line width on a phone for a rarely-used control.
  try {
    const occupied = !!((clearBtn && !clearBtn.hidden) || (restoreBtn && !restoreBtn.hidden));
    document.body.classList.toggle('has-composer-edit', occupied);
  } catch { /* non-browser */ }
}

/** Whether the composer is currently in read-only mode — set true
 *  when the user is viewing a non-parley chat (telegram/slack/etc).
 *  Cross-platform send isn't supported (the gateway's parley adapter
 *  always builds SessionSource(platform=PARLEY), so a send to a
 *  telegram chat_id would create a duplicate parley session rather
 *  than reaching telegram). Disabling input + send button is the
 *  honest affordance. */
let readOnlyComposer = false;

function setComposerReadOnly(readOnly: boolean, source: string = 'parley') {
  readOnlyComposer = readOnly;
  const input = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  if (input) {
    input.disabled = readOnly;
    if (readOnly) {
      input.placeholder = `View only — sent via ${source}`;
      input.classList.add('readonly');
    } else {
      // Must match the index.html placeholder. setComposerReadOnly(false)
      // is called whenever switching to a parley chat, so this is the
      // source of truth at runtime (not the HTML attribute, which gets
      // overwritten on first call). Stay in sync if you change one.
      input.placeholder = 'Type / for commands';
      input.classList.remove('readonly');
    }
  }
  updateSendButtonState();
}

// ─── Mic device picker ─────────────────────────────────────────────────────

/** Populate the mic <select> with available audio input devices.
 *  Must be called after getUserMedia grants permission (labels are hidden until then). */
async function populateMicPicker() {
  const select = document.getElementById('set-mic') as HTMLSelectElement | null;
  if (!select) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter(d => d.kind === 'audioinput');
    select.innerHTML = '<option value="">Same as system</option>';
    for (const d of inputs) {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Mic ${d.deviceId.slice(0, 8)}…`;
      select.appendChild(opt);
    }
    select.value = settings.get().micDevice;
    if (select.selectedIndex < 0) select.value = '';
  } catch (e) {
    log('enumerateDevices error:', e.message);
  }
}

// ─── Offline-first send queue (Regression) ────────────────────────────
// Sends are never GATED on backend.isConnected(): it mirrors the SSE
// EventSource state, which flaps constantly on spotty mobile links even
// while a plain POST would succeed (the walking-with-phone case). Every
// composer/draft send is attempted immediately; a CONNECTIVITY-class
// failure (fetch network error — the gateway never answered) keeps the
// optimistic bubble `.pending` and parks the send here until the stream
// channel reconnects (onStatus(true) → flushQueuedSends). An ANSWERED
// rejection (`Parley HTTP <status>` from the proxy) is a real refusal
// → the existing `.failed` Retry affordance, exactly as before.
// In-memory by design: it rides the same lifetime as the pendingSends
// store the bubbles live in — a reload drops both together, so a queued
// send can never outlive (and double-post behind) its visible bubble.
type QueuedSend = {
  chatId: string | null;
  messageId: string;
  text: string;
  sendOpts: Record<string, any>;
  flushes: number;
};
const queuedSends: QueuedSend[] = [];
/** A flush re-attempts a queued send at most this many times before
 *  giving up and surfacing the `.failed` Retry affordance — a
 *  genuinely-unreachable send must not sit silently `.pending` forever. */
const QUEUED_SEND_MAX_FLUSHES = 3;
let queuedSendFlushInFlight = false;

// Backoff timer for queued sends. The reconnect handler (onStatus(true)
// → flushQueuedSends) only covers failures where the SSE channel ALSO
// dropped; a POST can network-fail while the stream stays up (server
// blip, half-open link — the retry-keeps-attachments shape), and with
// no reconnect transition ever firing, the queued send would sit
// `.pending` forever. The timer retries with backoff (1s→2s→4s→8s)
// while the channel is CONNECTED — three misses exhaust the flush budget
// and surface the `.failed` Retry affordance.
//
// While DISCONNECTED it still ATTEMPTS (2026-09-12: one bar of 5G could
// carry a POST but never open the stream, and queued sends waited on a
// reconnect that never came), on the reachability model's backoff
// (10s→120s). Those misses do NOT burn the budget — see
// reachability.countsAgainstBudget — so a dead link cannot strand a
// message as "failed" the moment signal returns.
let queuedSendRetryTimer: ReturnType<typeof setTimeout> | null = null;
let queuedSendRetryDelayMs = 1000;
const QUEUED_SEND_RETRY_MAX_DELAY_MS = 8000;

function scheduleQueuedSendRetry(): void {
  if (queuedSendRetryTimer != null || queuedSends.length === 0) return;
  const delay = backend.isConnected()
    ? queuedSendRetryDelayMs
    : Math.max(queuedSendRetryDelayMs, reachability.attemptDelayMs({ streamConnected: false }));
  queuedSendRetryTimer = setTimeout(() => {
    queuedSendRetryTimer = null;
    if (!reachability.shouldAttempt({ onLine: navigator.onLine })) {
      scheduleQueuedSendRetry();   // OS says no network — re-arm only
      return;
    }
    queuedSendRetryDelayMs = Math.min(queuedSendRetryDelayMs * 2, QUEUED_SEND_RETRY_MAX_DELAY_MS);
    void flushQueuedSends().then(() => {
      if (queuedSends.length === 0) queuedSendRetryDelayMs = 1000;
      else scheduleQueuedSendRetry();
    });
  }, delay);
}

/** Shared send-failure surface: status line + flip the optimistic bubble
 *  to `.failed` (renders the Retry button that restores the composer). */
function failSendBubble(chatId: string | null, messageId: string, msg: string): void {
  diag(`sendMessage failed: ${msg}`);
  status.setStatus(`Send failed: ${msg}`, 'err');
  if (chatId) transcriptStore.markPendingSendFailed(chatId, messageId);
}

/** Connectivity-class = the request never got an answer (fetch network
 *  error/abort). proxyClient prefixes ANSWERED rejections with
 *  "Parley HTTP <status>" — those mean the gateway is reachable and
 *  refused the send; retrying on reconnect can't fix them. */
function isConnectivitySendError(e: unknown): boolean {
  return !/^Parley HTTP \d/.test(String((e as Error)?.message ?? e ?? ''));
}

/** Has the server's user_message echo for this send already landed?
 *  The flush uses this to skip re-POSTing a send whose ORIGINAL POST
 *  actually reached the gateway but whose 202 was lost to the dying
 *  link — the echo arrives with the reconnect ring replay, before the
 *  flush runs. Checked via the echo record (inflight/durable), not the
 *  pendingSend's absence: a session switch/new-chat clearAll() also
 *  drops pendingSends, and that must NOT silently discard a queued
 *  message that never reached the server. */
function sendEchoSeen(chatId: string | null, messageId: string): boolean {
  if (!chatId) return false;
  const s = transcriptStore.peekState(chatId);
  if (!s) return false;
  return s.inflight.some((e: any) => e.type === 'user_message' && e.message_id === messageId)
    || s.durable.some((d: any) => d.parley_id === messageId);
}

/** Offline-first send dispatch. Fire the POST now; classify a failure as
 *  connectivity (→ queue for reconnect, bubble stays `.pending`) or an
 *  answered refusal (→ `.failed` Retry affordance). Never throws.
 *
 *  `chatId` is the chat the message was COMPOSED in, and it is stamped
 *  into `sendOpts` here so the address survives into `queuedSends`. That
 *  matters because the retry can fire minutes later, after the user has
 *  moved on: a queued send re-POSTs to the chat it was written in, never
 *  to wherever focus happens to be when the link comes back
 *  (UX_DETERMINISM_PLAN §6 rule 3). Callers that already set
 *  sendOpts.chatId are left alone — this only closes the gap where a
 *  caller passed the id for the optimistic bubble but not for the POST,
 *  which proxyClient.sendMessage now treats as a programming error. */
function sendOrQueueMessage(
  chatId: string | null,
  messageId: string,
  text: string,
  sendOpts: Record<string, any>,
  onSettled?: (accepted: boolean) => void,
): void {
  if (chatId && !sendOpts.chatId) sendOpts.chatId = chatId;
  Promise.resolve()
    .then(() => backend.sendMessage(text, sendOpts))
    .then(() => { onSettled?.(true); if (chatId) transcriptStore.markPendingSendAccepted(chatId, messageId); })
    .catch((e: unknown) => {
      const msg = (e as Error)?.message || String(e);
      if (!isConnectivitySendError(e)) {
        onSettled?.(false);
        failSendBubble(chatId, messageId, msg);
        return;
      }
      diag(`send queued (offline): chat=${chatId} msg=${messageId} — ${msg}`);
      queuedSends.push({ chatId, messageId, text, sendOpts, flushes: 0 });
      onSettled?.(true);
      scheduleQueuedSendRetry();
      // Passive signal only — the interaction already committed (bubble
      // is on screen `.pending`, composer cleared). Never gates anything.
      status.setStatus('Offline — message queued', 'err');
    });
}

/** Re-POST queued sends. Fired on every disconnected→connected
 *  transition (onStatus in boot()). Sequential + single-flight so two
 *  rapid status flips can't double-send the same message. */
async function flushQueuedSends(): Promise<void> {
  if (queuedSendFlushInFlight || queuedSends.length === 0) return;
  queuedSendFlushInFlight = true;
  try {
    const batch = queuedSends.splice(0);
    for (const q of batch) {
      if (sendEchoSeen(q.chatId, q.messageId)) continue;   // original POST landed
      try {
        // q.sendOpts.chatId was stamped at COMPOSE time by
        // sendOrQueueMessage — deliberately not re-resolved here. The
        // user may be in a different chat by now; the message is not.
        await backend.sendMessage(q.text, q.sendOpts);
        if (q.chatId) transcriptStore.markPendingSendAccepted(q.chatId, q.messageId);
      } catch (e: unknown) {
        const msg = (e as Error)?.message || String(e);
        // A miss against a server we believed reachable spends budget;
        // a miss on a dead link does not (it would strand the message).
        if (reachability.countsAgainstBudget({ streamConnected: backend.isConnected() })) q.flushes += 1;
        if (isConnectivitySendError(e) && q.flushes < QUEUED_SEND_MAX_FLUSHES) {
          queuedSends.push(q);   // still unreachable — hold for the next attempt
        } else {
          failSendBubble(q.chatId, q.messageId, msg);
        }
      }
    }
  } finally {
    queuedSendFlushInFlight = false;
    // Items can remain after a flush (requeued connectivity misses or
    // pushes that raced the batch splice) — keep the backoff loop alive
    // so they can't strand `.pending` when no reconnect ever fires.
    scheduleQueuedSendRetry();
  }
}

// ─── Boot ───────────────────────────────────────────────────────────────────

async function boot() {
  // ── Boot-phase timing (temporary instrumentation, #171 follow-up) ──
  // Pinpoints which boot phase eats wall-clock on a cold CAP relaunch.
  // Surfaces via log() → disk relay (/tmp/parley-debug/latest.log) when
  // dev mode / ?debug-relay=1 is on. perfNow() is relative to navigation
  // start, so the first mark also shows pre-boot bundle parse/eval time.
  const perfNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const __bootT0 = perfNow();
  const bootMark = (label: string) => {
    log(`[boot-timing] ${label} +${Math.round(perfNow() - __bootT0)}ms (since-nav ${Math.round(perfNow())}ms)`);
  };
  bootMark('start');

  // Platform gating runs FIRST so settings.load() and downstream
  // wiring see the post-gate DOM. Otherwise settings.ts's
  // `document.getElementById('set-reset-server')` returns the
  // about-to-be-removed button and attaches a click handler to a
  // dead reference — works (because removal detaches listeners
  // automatically) but the order is confusing to read.
  applyPlatformGates();
  // Header / composer glyphs come from the one icon module (spec glyph
  // table): fill the data-glyph placeholders before anything queries them.
  mountGlyphs();

  // Hydrate settings BEFORE any UI wiring reads them. Earlier
  // settings.load() lived ~300 lines down in boot, after toolbar wiring,
  // which made btn-transport's sync() read DEFAULTS instead of the stored
  // value — the toggle would flip in storage but the highlight wouldn't
  // reflect it. Generally: any boot code that calls settings.get() before
  // this line was reading uninitialised defaults.
  // Async now: yaml-backed settings come from /api/parley/config; the
  // remaining per-device keys are read from localStorage in the same
  // call. Built-in DEFAULTS are the offline / proxy-down fallback.
  await settings.load();
  bootMark('settings.load done');
  // First-run model gate — fire-and-forget probe; on a fresh trial
  // install (stub echo LLM) it opens the setup wizard. Fail-open:
  // errors mean no gate, never a locked UI.
  void setupWizard.init();
  // Pinned-session order rides the synced `pinnedSessions` setting, so
  // hydrate it from the snapshot settings.load() just pulled — before
  // the drawer's first render reads sessionPins.isPinned()/topPinned().
  sessionPins.hydrate();
  // Per-session identity (nickname + voice) rides the synced
  // `sessionIdentities` setting — hydrate from the same snapshot before
  // the drawer's first render reads nicknameFor()/voiceFor().
  sessionIdentity.hydrate();

  // Load config from server (keys, gateway info). In the CAP local-asset
  // shell the app boots from bundled assets and only reaches the backend
  // over the network — so if the saved host is down, surface a dismissible
  // reconnect prompt instead of stranding the user. loadConfig() falls back
  // to the last-good cached snapshot when present (boot continues); it only
  // throws on a truly cold first-launch-offline, where we show the prompt
  // over a bare shell.
  if (isLocalShell()) onConfigUnreachable(() => showReconnectModal());
  // loadConfig() boots from the cached snapshot and refreshes in the
  // background; if the fresh one differs (renamed app, new agent
  // capabilities), re-run the two things boot applies once.
  for (const event of ['parley:agent-profile', 'parley:settings-changed']) {
    window.addEventListener(event, () => { applyAgentLabel(); sidebarMenu.applyIdentity(); });
  }
  onConfigChanged(() => { applyCapabilitiesAtBoot(); applySkinning(); sidebarMenu.applyIdentity(); });
  try {
    await loadConfig();
  } catch (e: any) {
    if (isLocalShell()) {
      log(`boot: config unreachable and no cache (${e?.message || e}); awaiting reconnect`);
      showReconnectModal();
      return;
    }
    throw e;
  }
  bootMark('loadConfig done');
  const cfg = getConfig();
  // What the agent declares it implements (audit phase 2): turn
  // lifecycle etc. apply now; feature modules consult supports() later.
  applyCapabilitiesAtBoot();
  // Apply per-install skinning (app name, subtitle, theme color) before the
  // rest of the UI renders so branding is consistent from boot.
  applySkinning();

  // Debug panel — Ctrl+Shift+D on desktop, triple-tap header on mobile
  setDebugElement(document.getElementById('debug'));
  // Dev-mode pill + long-press toggle on the version label. Renders
  // a "DEV" badge next to "v0.473" when localStorage.dev_mode='1'.
  // See src/util/devMode.ts for the rationale (unmissable transparency).
  mountDevPill();
  // Fallback version label for runtimes where the service worker
  // can't deliver a version string — Capacitor's WKWebView blocks SW
  // registration, so #app-version stays at the "—" default forever
  // and the long-press surface is a tiny invisible target. Also a
  // back-stop for browsers where SW takes a long time to respond.
  // Wait briefly, then if still empty, write a generic label so the
  // long-press hit area is visibly a real button.
  setTimeout(() => {
    const vEl = document.getElementById('app-version');
    if (vEl && (vEl.textContent === '—' || vEl.textContent?.trim() === '')) {
      vEl.textContent = (window as any).Capacitor ? 'cap' : 'live';
    }
  }, 2500);
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.key === 'D') {
      document.getElementById('debug').classList.toggle('on');
    }
  });
  // Triple-tap on header toggles debug (mobile)
  let headerTaps = 0, headerTapTimer = null;
  document.querySelector('.header').addEventListener('click', (e) => {
    // Only taps on the header's empty space count — the row now holds
    // real buttons (new chat, shelf) that people tap in quick succession.
    if ((e.target as Element | null)?.closest('button, [role="button"]')) return;
    headerTaps++;
    clearTimeout(headerTapTimer);
    if (headerTaps >= 3) {
      document.getElementById('debug').classList.toggle('on');
      headerTaps = 0;
    } else {
      headerTapTimer = setTimeout(() => { headerTaps = 0; }, 500);
    }
  });

  // Status indicator
  status.init({
    status: document.getElementById('status'),
    statusText: document.getElementById('status-text'),
  });

  // Background-lifecycle diagnostic tracer — opt-in via ?bg_trace=1 or
  // localStorage.parley_bg_trace=1. Noop when not enabled. Install
  // before audioSession/capture touch anything so we catch the first
  // transitions. Getters are lazy — each poll reads live state, no
  // eager construction.
  bgTrace.install({
    getStream: () => capture.getActiveStream(),
    getAudioCtx: () => getSharedAudioCtx(),
    getKeepaliveEl: () => audioSession.getKeepaliveEl(),
  });
  // Expose dump() globally when tracing is enabled so the bench-test
  // protocol can grab the buffer from devtools with `parleyBgTrace()`
  // and paste it into a bug report.
  if (bgTrace.isEnabled()) {
    (window as any).parleyBgTrace = () => bgTrace.dump();
  }

  // Background audio session — Media Session (lock-screen + BT headset tap)
  // + silent keepalive. BT taps map to play/pause handlers; in WebRTC mode
  // these toggle the active call (mic stream / talk) on or off.
  audioSession.init({
    onPlay: () => {
      // Media Session 'play' is NOT reliably a person pressing play: iOS
      // fires it on AirPods connect, interruption end, CarPlay, Control
      // Center resume — and routes it to the last now-playing app, which
      // is us after any reply. So (2026-10-08, third "it started talking
      // by itself" report): resume only a reply the user paused recently
      // (tts.remoteResumeDecision), never a barge pause, never from
      // idle/ended — and never open a call from here. The old "idle play
      // → tap the mic button" branch opened a LIVE CALL (mic + agent
      // audio) on a headset connect; a call starts from the mic button
      // or the hotkey, both deliberate.
      const d = ttsModule.remoteResumeDecision();
      if (d.ok) {
        void ttsModule.resumeReplyTts();
      } else {
        diag(`[media-session] play ignored — ${d.why}`);
      }
    },
    onPause: () => {
      // BT pause priority order:
      //   1. If a TTS reply is currently playing, pause it (per-reply
      //      replay nav — "truck driving by, lemme pause" UX).
      //   2. Otherwise close any open WebRTC call.
      if (ttsModule.getActiveReplyId() && !ttsModule.isPaused()) {
        ttsModule.pauseReplyTts('remote');
        return;
      }
      if (webrtcControls.isOpen()) {
        void webrtcControls.closeIfOpen('mediasession-pause');
      }
    },
    onStop: () => {
      // BT explicit stop: same as pause for now — close the call.
      if (webrtcControls.isOpen()) {
        void webrtcControls.closeIfOpen('mediasession-stop');
      }
    },
    onForeground: () => {
      // No-op: WebRTC peer connection auto-recovers via ICE; classic-mode's
      // SR-recovery hop isn't needed.
    },
    // BT track-skip / lock-screen skip → per-reply replay within the
    // current chat. Skip-forward = next agent reply (re-synth via /tts
    // if not cached); skip-back = previous agent reply (cache hit on
    // anything already played this session). Replaces the earlier
    // chat-navigation wiring: move a pointer back and forward over
    // agent replies, generating them if needed.
    onNextTrack: () => { void replyNavigator.playNext(); },
    onPrevTrack: () => { void replyNavigator.playPrev(); },
    // seekto: reserved for a future "seek inside the current TTS reply"
    // feature (skip 30s into a long answer). Not wired today.
    onSeekTo: (_seconds: number) => { /* reserved */ },
  });
  if (!audioSession.supportsBackgroundAudio()) {
    log('NOTE: not running as installed PWA or native shell — background audio will be limited');
  }

  const defaultDrawerWidthPx = () => Math.max(320, Math.min(Math.round(window.innerWidth * 0.24), 420));
  // Drag ceiling = a user-tunable % of the window (settings → Display → Panel
  // max width, default 60%). No absolute px cap: on a wide external monitor the
  // old min(60vw, 900px) capped panels at ~900px (~35% of a 2560px display), so
  // they never read as a main column. Floor at 320px so a tiny window still
  // permits a usable panel.
  const maxDrawerWidthPx = () =>
    Math.max(320, Math.round(window.innerWidth * (settings.get().panelMaxWidthPct / 100)));

  // Sidebar — always visible (48px rail), expands on hamburger. Holds
  // new-chat, sessions list (if backend supports it), and info/settings
  // at the bottom. Desktop: expand state persists across reload and shifts
  // body content right (Gemini-style). Mobile: overlay-style, never
  // persisted (taps outside collapse it so the chat reclaims focus).
  // Sidebar (left drawer) — open/close/swipe/resizer/click-outside/
  // Escape/persistence all wired through the unified Drawer module.
  // Same chrome the pin drawer uses; only the side + body class +
  // resizer CSS-var differ.
  const sidebarHandle = createDrawer({
    id: 'sidebar',
    side: 'left',
    bodyClass: 'sidebar-expanded',
    deferBodyShiftMs: 0,
    glideSelector: '.header > *, .main > .chat-column',
    prefKey: 'parley.sidebar.expanded',
    toggleIds: ['sb-toggle', 'sb-toggle-mobile'],
    excludeSwipeWhenTargetIn: ['#pin-drawer'],
    resizer: {
      handleId: 'sidebar-resizer',
      cssVar: '--sidebar-width',
      widthPrefKey: 'parley.sidebarWidth.v3',
      defaultWidthPx: defaultDrawerWidthPx(),
      minWidthPx: 260,
      maxWidthPx: maxDrawerWidthPx,  // getter: tracks the setting live
    },
    // Fresh data on open, and the viewed chat's row is brought into view
    // (2026-10-20). Reveal from the painted list at once (after layout),
    // and again once the refresh lands in case the row only arrived then.
    onOpen: () => {
      // After the slide + content glide (~180 ms each, overlapping): scrolling the active
      // row into view forces a layout of the list, and the refresh re-renders
      // it — in the first frames they delayed the panel's motion (2026-10-28).
      window.setTimeout(() => {
        sessionDrawer.revealActiveRow();
        void sessionDrawer.refresh().then(() => sessionDrawer.revealActiveRow()).catch(() => {});
      }, 360);
    },
  });
  // Header new chat (spec A1) = the sidebar's New chat, one code path.
  document.getElementById('btn-new-chat-header')?.addEventListener('click', (e) => {
    e.preventDefault();
    document.getElementById('sb-new-chat')?.click();
  });
  // Header chat title → show this chat in the sidebar: open it, scroll to
  // the row, flash it (2026-10-20). Discoverable via hover underline +
  // "Show in sidebar" tooltip.
  {
    const titleEl = document.getElementById('header-title');
    if (titleEl && sidebarHandle) {
      titleEl.setAttribute('role', 'button');
      titleEl.tabIndex = 0;
      titleEl.title = 'Show in sidebar';
      const reveal = () => {
        const wasOpen = sidebarHandle.isOpen();
        if (!wasOpen) sidebarHandle.open();
        requestAnimationFrame(() => sessionDrawer.revealActiveRow({ flash: true, force: true }));
        if (!wasOpen) setTimeout(() => sessionDrawer.revealActiveRow({ force: true }), 400);
      };
      titleEl.addEventListener('click', reveal);
      titleEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); reveal(); }
      });
    }
  }

  // Capture-phase pointerdown logger for click-freeze diagnosis. Pure
  // observation, but it installs timers/listeners, so keep it strictly
  // behind explicit diagnostics instead of taxing phone PWAs in normal use.
  if (new URLSearchParams(location.search).get('click_diag') === '1'
      // legacy name, predates Parley rename — dev toggle, not worth migrating
      || localStorage.getItem('parley_click_diag') === '1') {
    clickFreezeDiag.init();
  }

  // Mobile: strip native `title` attributes from all buttons so taps
  // don't surface the system tooltip popup (iOS especially). aria-label
  // covers accessibility. No-op on desktop. Idempotent.
  void (async () => {
    const { installMobileTooltipSuppression } = await import('./util/mobileTooltips.ts');
    installMobileTooltipSuppression();
  })();

  // Lockscreen + BT-headset remote-control receiver. Cap forwards
  // MPRemoteCommandCenter callbacks via custom events; PWA uses the
  // Media Session API. Both feed the same dispatcher (stop = end call,
  // play/pause = TTS reply pause/resume).
  remoteControl.init();

  // Drop a chat we're navigating AWAY from if it's an empty placeholder
  // — 0 messages on the backend AND no unsent draft text AND no
  // pending attachments. Mirrors the new-chat rotation cleanup below
  // (search "Background cleanup: drop any OTHER stale 0-msg") but
  // triggered on navigation rather than rotation. Fire-and-forget so
  // the chat-switch UX doesn't wait on the IDB write or the proxy
  // round-trip; refresh paints the drawer once the deletes settle.
  // Drafts + attachments are intentional user investment — those rows
  // survive even with 0 backend messages.
  function cleanupAbandonedChat(leavingId: string | null): void {
    if (!leavingId) return;
    if (draft.hasContent() || attachments.hasPending()) return;
    // In-flight skip: if the user just sent a message and the gateway hasn't
    // yet persisted (post-turn append_to_transcript), `cached.messageCount`
    // is still 0 — the cleanup heuristic below would treat this as an
    // unsent orphan and wipe the local IDB row. On switch-back,
    // resumeSession.hydrate(id) recreates the row with default 'New chat',
    // erasing the snippet we stamped on send AND (post-reply, after
    // inflight cache drops) leaving the transcript empty. Field bug
    // 2026-05-11 — TEST #1 + TEST #4 in /tmp/real-timer-flow.mjs.
    //
    // Signal: proxyClient.sendMessage stamps the IDB title with the
    // user's first message snippet. If the title is anything other than
    // the 'New chat' placeholder, the user sent SOMETHING — never
    // auto-clean. Async IDB read, fire-and-forget the rest of the work
    // so the switch UI isn't blocked.
    void (async () => {
      const local = await conversations.get(leavingId).catch(() => null);
      if (local && local.title && local.title !== 'New chat') {
        diag(`navigate-away: skipping cleanup of ${leavingId} — IDB title=${JSON.stringify(local.title)} indicates user content`);
        return;
      }
      cleanupAbandonedChatInner(leavingId);
    })();
  }

  function cleanupAbandonedChatInner(leavingId: string): void {
    // CONTRACT (post-v0.383 unification, 2026-05-03):
    // Auto-cleanup is LOCAL-IDB-ONLY. backend.deleteSession is reserved
    // for explicit user actions (menu delete, multi-select bulk).
    //
    // Replaces the pre-unification rule "refuse if id contains ':'":
    // post-IDB-schema-v2 EVERY id is prefixed (mintChatId stamps
    // `parley:`; cross-device hydrate carries the gateway prefix),
    // so the old gate would refuse every cleanup. The new rule keys
    // off whether the SERVER knows about the row, not the id shape:
    //   - cached row not in sessions list  → server never registered;
    //                                        local-only orphan, drop it.
    //   - cached row found, messageCount=0 → real-but-empty (e.g. a
    //                                        send aborted before any
    //                                        message landed); also a
    //                                        local-only orphan from
    //                                        the user's perspective.
    //   - otherwise                        → server owns the lifecycle,
    //                                        refuse to auto-clean.
    //
    // Pre-fix this called backend.deleteSession on bare ids; the
    // plugin's un-prefixed DELETE fallback wiped real sessions whose
    // chat_id matched a bare local-IDB orphan and accidentally deleted
    // it. This path now NEVER touches the backend.
    const cached = sessionDrawer.getCachedSessions().find(s => s.id === leavingId);
    const serverKnowsRow = !!cached && cached.messageCount > 0;
    if (serverKnowsRow) return;
    // An unstarted chat holding a DRAFT is not abandoned — it is work in
    // progress (Regression: a user started typing in a new chat, an
    // approval changed focus, and the draft was gone). The
    // text itself lives in IDB keyed by chat id, so what this cleanup took
    // was the conversation the draft belonged to, leaving it unreachable.
    // Keep the chat; the drawer paints it a placeholder row (renderList's
    // placeholderIds) so it is one click away, and the ordinary cleanups
    // still apply: sending spends the draft, emptying the box removes it,
    // and an explicit delete clears it.
    const draft = composerDrafts.draftSnippet(leavingId);
    if (!shouldDropAbandonedChat({ serverKnowsRow, draftText: draft })) {
      diag(`navigate-away: keeping ${leavingId} — holds an unsent draft (${draft.trim().length} chars)`);
      return;
    }
    diag(`navigate-away: dropping local-only orphan ${leavingId}`);
    void conversations.remove(leavingId)
      .catch((e: any) => diag(`navigate-away cleanup failed: ${e?.message}`))
      .then(() => sessionDrawer.scheduleRefresh());
  }

  // (Sidebar resizer is now handled inside the createDrawer call
  // above — single chrome module for both drawers.)

  // Bulk-select panel — appears when the user shift-clicks 2+ drawer
  // rows. Reads stats from the cached session list (no extra fetch);
  // delete fires the same `backend.deleteSession` cascade individual
  // row deletes do.
  multiSelect.init({
    getSessions: () => sessionDrawer.getCachedSessions() as any,
    // Route bulk delete through sessionDrawer's atomic path so it picks
    // up recentlyDeleted, the switchController epoch bump, optimistic/
    // viewed clears, and IDB cache patch — same race protections as the
    // row-menu delete.
    // Pre-refactor this called backend.deleteSession directly and missed
    // every one of those surfaces (latent bug; tests didn't exercise the
    // race for bulk).
    deleteOne: (id: string) => sessionDrawer.deleteSessionFromUI(id),
    onClear: () => sessionDrawer.clearMultiSelect(),
  });

  // Session list inside the sidebar — renders when backend supports browsing.
  sessionDrawer.init({
    // sessionDrawer's onResumeCb passes inflight as the 4th arg and (for
    // drill navigations) targetMessageId as the 5th; replaySessionMessages
    // orders targetMessageId before inflight, so adapt the slots here.
    // The switch token rides through — replaySessionMessages refuses to
    // paint if it has been superseded (invariant #1).
    onResume: (tok: switchCtl.SwitchToken, messages: any[], pagination?: any, inflight?: any[], targetMessageId?: string) =>
      replaySessionMessages(tok, messages, pagination, targetMessageId, inflight),
    onBeforeSwitch: cleanupAbandonedChat,
    onMultiSelectChange: (ids: string[]) => multiSelect.update(ids),
    // Stale-foreground recovery: if the session the user is currently
    // viewing gets deleted out from under them (menu delete, bulk wipe,
    // backend nuke), drop the ghost transcript and rotate to a fresh
    // chat surface so they can keep going.
    onSessionGone: () => {
      diag('reset history: viewed session disappeared from server');
      const viewed = switchCtl.viewedId();
      if (viewed) transcriptStore.clearAll(viewed);
      draft.dismiss();
      voiceMemos.clearAll().catch(() => {});
      historyLoaded = false;
      backend.newSession?.();
      chat.addSystemLine('The session you were viewing was deleted. Started a fresh chat.');
    },
  });
  // Cache-first sidebar paint (Path B). loadAdapter() is a local dynamic
  // import (no network) — once it resolves, capabilities() reports
  // sessionBrowsing and refresh() renders the IDB session-list cache
  // immediately, then revalidates from the server in the background.
  // Without this, the first sidebar paint waited on backend.connect()'s
  // SSE handshake — the bulk of the ~10s relaunch stall.
  void backend.loadAdapter().then(() => sessionDrawer.refresh());
  // A cache-first boot may paint synced-pref-backed drawer state (pin
  // order, per-session nicknames) from a slightly stale snapshot. When the
  // background settings revalidation lands, re-hydrate those stores and
  // repaint so a change made on another device catches up without a reload.
  window.addEventListener('parley:settings-changed', () => {
    sessionPins.hydrate();
    sessionIdentity.hydrate();
    sessionDrawer.scheduleRefresh();
  });
  // Cmd+K palette — instant session filter + debounced messages_fts
  // search. Resume hits funnel through replaySessionMessages so behavior
  // matches a normal drawer tap.
  cmdkPalette.init({
    onResume: replaySessionMessages,
    onBeforeSwitch: cleanupAbandonedChat,
    // Wrapped so the const drillToChatMessage (declared further down)
    // is resolved at call time, not at init time — avoids TDZ. cmd+K
    // message hits ROUTE through drillToChatMessage so they get the
    // around-window fetch when the target is below the initial tail.
    // Without this wiring the cmd+K bug 2026-06-23 surfaces: search
    // matches an old message ("pareto" months ago); clicking the hit
    // calls resumeSession (tail only); target isn't in the loaded
    // page; scrollIntoView silently no-ops and the user sees "click
    // did nothing." Routed through drillToChatMessage, the same path
    // pin clicks + activity opens use, click-jump is reliable.
    onDrillToMessage: (chatId, msgId) => drillToChatMessage(chatId, msgId),
  });
  // Cmd+/ (mac) / Ctrl+/ (other) → keyboard-shortcut reference modal.
  // Pure UI; binds a document-level keydown listener and renders a
  // lazy <dialog> on first open. No deps on backend/proxy state.
  hotkeysHelp.init();
  // Sidebar footer: one identity row → menu (Settings, shortcuts, About, Refresh).
  sidebarMenu.init({
    onHotkeys: () => hotkeysHelp.open(),
    hotkeysShortcut: formatHotkey('Cmd+/'),
    settingsShortcut: formatHotkey('Shift+Cmd+,'),
  });
  // (The composer's keyboard-shortcuts hint is gone — spec C1. The
  // footer menu item and Ctrl+/ / ⌘/ remain.)
  // Pin drawer — right-side surface aggregating pinned messages across
  // every chat. Click handler reuses the cmdk drill-to-message path:
  // resumeSession to fetch + render, then targetMessageId so the
  // replaySessionMessages scrolls + flashes the pinned bubble.
  //
  // Shared by pin drawer + in-app notification banner — both drill
  // into a chat from an out-of-chat surface and want the same
  // resume + replay + scroll-to behavior.
  const canonicalChatId = (id: string): string => {
    if (!id || id.includes(':')) return id;
    const known = sessionDrawer.getCachedSessions().find((s: any) => String(s.id || '').replace(/^[a-z]+:/, '') === id);
    return known?.id || `parley:${id}`;
  };
  const drillToChatMessage = async (
    chatId: string, msgId: string | null,
    opts: { validateExists?: boolean } = {},
  ): Promise<boolean> => {
    // Every surface must open the chat under the id the drawer knows it by.
    // A bare `<uuid>` (the agent store's shape — docs' artifact_chat_id did
    // this until 2026-12-18) renders the same history, because reads strip
    // the prefix, but the next send goes to the bare id and starts a stray
    // agent session: the message shows twice and a "0 messages" row appears.
    chatId = canonicalChatId(chatId);
    // #241 instrumentation: capture the chatId/msgId the surface (pin /
    // activity / banner) actually handed in, alongside the live view state,
    // so a field repro of "pin opens the WRONG session" tells us whether the
    // pin carried a stale chatId (data-model bug) or the render diverged from
    // a correct chatId (server/race). Pair with the [chat-resume] enter and
    // `sessionDrawer: resumed` render-side logs.
    diag(`[drill #241] invoked chatId=${chatId} msgId=${msgId ?? '∅'} `
      + `viewed=${switchCtl.viewedId() ?? '∅'} optimistic=${switchCtl.optimisticId() ?? '∅'}`);
    if (opts.validateExists) {
      // Stale-link guard for activity items. The cheap path: the session
      // is in the drawer's already-loaded list — then it exists, skip the
      // server probe entirely so the drill stays instant (drillTo blanks
      // the transcript + spins synchronously). Only when the chat is NOT
      // in the cached list (rare — stale link to a deleted session, or a
      // brand-new chat the list hasn't picked up yet) do we pay a server
      // round-trip to distinguish "deleted" from "not-yet-listed". This
      // removes the ~1MB blocking fetchSessionMessages that used to gate
      // EVERY activity jump with no feedback.
      const bare = (x: string) => String(x || '').replace(/^parley:/, '');
      const known = sessionDrawer.getCachedSessions()
        .some((s: any) => bare(s.id) === bare(chatId));
      if (!known) {
        try {
          const probe: any = await backend.fetchSessionMessages(chatId);
          const hasContent = (probe.messages || []).length > 0 || (probe.inflight || []).length > 0;
          if (!hasContent) {
            diag(`drill: ${chatId} has no durable/inflight messages; dropping stale activity link`);
            status.setStatus('That activity item no longer has a session.', 'err');
            return false;
          }
        } catch (e: any) {
          diag(`drill: validation fetch ${chatId} failed: ${e?.message ?? e}`);
          status.setStatus('Could not open that activity item.', 'err');
          return false;
        }
      }
    }
    // Route through the drawer's cache-first resume() — same path a
    // sidebar row click uses — so the drill is atomic + cacheable: the
    // target row highlights synchronously, the transcript paints from IDB
    // cache first, and the server reconcile follows. drillTo also fires
    // onBeforeSwitch (cleanupAbandonedChat) internally, so we don't call
    // it here. Replaces the old fully-server-gated resumeSession + replay
    // that left the highlight flickering for 3-13s over a high-latency
    // link over high-latency connections.
    // Same-session jump (the chat is ALREADY on screen): do NOT re-resume.
    // resume() double-renders + its in-flight dedup keys only on chat id,
    // so a rapid second jump to a different target in the same session was
    // dropped (bubble never appeared) and deep jumps fired redundant
    // concurrent ~1MB fetches. Route straight to a single bounded around
    // fetch (or an in-DOM scroll when the bubble is already rendered).
    const bare = (x: string) => String(x || '').replace(/^parley:/, '');
    if (msgId && bare(switchCtl.viewedId() || '') === bare(chatId)) {
      try {
        await drillToMessageInViewedSession(chatId, msgId);
        return true;
      } catch (e: any) {
        diag(`drill: same-session drill ${chatId} failed: ${e?.message ?? e}`);
        return false;
      }
    }
    try {
      await sessionDrawer.drillTo(chatId, msgId ?? undefined);
      return true;
    } catch (e: any) {
      diag(`drill: drillTo ${chatId} failed: ${e?.message ?? e}`);
      return false;
    }
  };
  // In-app notification banner — when a notification envelope arrives
  // for a chat OTHER than the currently-viewed one, show a top-of-
  // viewport toast. Tap → same drill path as the pin drawer (resume +
  // replay + scroll to data-message-id = parley_id).
  const approvalCommandForAction = (action: inAppBanner.ApprovalAction): string => {
    if (action === 'approve_session') return '/approve session';
    if (action === 'deny') return '/deny';
    return '/approve';
  };
  const sendApprovalAction = async (
    chatId: string,
    action: inAppBanner.ApprovalAction,
    msgId: string | null,
  ): Promise<void> => {
    const cmd = approvalCommandForAction(action);
    // Deliberately does NOT navigate (Regression: approvals should preserve the current session). Approving from a banner while composing elsewhere used to
    // yank the view — and worse, if the chat you were in was an unstarted
    // new conversation, the switch made it unreachable and the draft went
    // with it. Routing is already chat-pinned: addPendingSend and
    // sendMessage below both take `chatId` captured at tap time, so the
    // command lands in the right conversation with the view untouched, and
    // the pending bubble is waiting there when you next open it. Tapping
    // the banner BODY still navigates — that path is inAppBanner's onOpen.
    const userMessageId = `umsg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    transcriptStore.addPendingSend(chatId, {
      messageId: userMessageId,
      text: cmd,
      source: 'text',
      sentAt: Date.now(),
    });
    const failBubble = (msg: string) => {
      diag(`approval action failed: ${msg}`);
      status.setStatus(`Approval action failed: ${msg}`, 'err');
      transcriptStore.markPendingSendFailed(chatId, userMessageId);
    };
    try {
      // chatId pinned at tap time: without it sendMessage targets the
      // module-level active chat, so switching sessions while the
      // drill above is in flight routed /approve into the wrong chat
      // (Regression, CAP).
      const p = backend.sendMessage(cmd, { userMessageId, chatId });
      if (p && typeof (p as any).catch === 'function') {
        (p as Promise<unknown>).then(() => transcriptStore.markPendingSendAccepted(chatId, userMessageId))
          .catch((e) => failBubble((e as Error)?.message || String(e)));
      }
    } catch (e: any) {
      failBubble(e?.message || String(e));
    }
  };
  initPinDrawer({
    onPinClick: (chatId, msgId) => { void drillToChatMessage(chatId, msgId); },
    onActivityOpen: (chatId, msgId) => drillToChatMessage(chatId, msgId, { validateExists: true }),
    onApprovalAction: (chatId, action, msgId) => { void sendApprovalAction(chatId, action, msgId); },
    // Doc reader "Open chat" (link the recording to its companion session) — same drill path as a pin jump, no target
    // message: land on the session's tail.
    // … or, when the document has a transcript card there, on the card.
    onOpenChat: (chatId, artifactId) => { void drillToChatMessage(chatId, artifactId ?? null); },
    getViewedChatId: () => switchCtl.viewedId(),
  });
  // Meeting-capture pill + entry points (mic menu item, ?capture=start,
  // capture_control envelopes) — app-global chrome, survives session
  // switches by construction (capture plan §3.4/§3.6).
  //
  // openChat is a purpose-built OPTIMISTIC landing (walking-test spec
  // 2026-07-10): the minted meeting session is EMPTY by construction,
  // so fetch-first paths (drill/resume spinners) are pure friction.
  // Paint the clean shell instantly — status line, focused composer,
  // zero spinners — and let the start-message arrive via SSE like any
  // live envelope. backend.resumeSession is fired in the BACKGROUND
  // purely to persist the IDB active row (so a reload lands back on the
  // meeting) and to reconcile anything that raced ahead. It is NOT how
  // sends find this chat — sessionDrawer.setViewed below is, and sends
  // are addressed from that.
  const openMeetingSession = (chatId: string) => {
    // Supersede any in-flight switch/resume so its continuation can't
    // repaint the prior chat over the fresh shell (same discipline as
    // the new-chat handler above)...
    switchCtl.invalidate();
    switchCtl.setOptimistic(null);
    // ...and CLAIM AUTHORITY for it. invalidate() only bumps the epoch;
    // it says nothing about who navigated, so before this line a meeting
    // landing left hasUserNavigated() false and a boot restore arriving
    // moments later was still free to begin() and paint its chat over
    // the recording shell. Same bug class as the 2026-09-06 tap, a
    // different door (UX_DETERMINISM_PLAN §5 Phase 1). See
    // switchController's 'capture-landing' origin for why this counts as
    // user authority even on the capture_control (agent-triggered) path.
    switchCtl.noteUserNavigation(chatId, 'capture-landing');
    const prev = switchCtl.viewedId();
    if (prev && prev !== chatId) {
      chat.saveCurrentScrollPosition();
      flushScrollPosition(prev);
      chat.trackViewedSession(null);
    }
    // Pointer flip + background reconcile (no await — see above).
    void backend.resumeSession?.(chatId).catch(() => { /* SSE covers the rows */ });
    const transcriptEl = document.getElementById('transcript');
    if (transcriptEl) {
      transcriptEl.querySelectorAll('.line.system').forEach((el) => el.remove());
      transcriptEl.classList.remove('transcript-loading');
      chat.clearEdgeLoader();
    }
    sessionDrawer.setViewed(chatId);
    chat.trackViewedSession(chatId);
    // Same pagination-leak fix as new-chat: the minted meeting session
    // has no history — stale hasMore/cursors from the previous chat
    // would arm a bogus top edge loader on the fresh shell.
    chat.setPaginationState(null, false, null, false);
    chat.addSystemLine('Recording started — the live transcript lands in Documents; ask anything here.');
    composerInput.focus();
  };
  let callOpening = false;
  let dictateActive = false;
  initCapturePill({
    openChat: openMeetingSession,
    inCall: () => callOpening || memoActive || dictateActive || isInCall() || !!webrtcConnection.currentMode(),
  });

  function refuseDuringMeeting() {
    const reason = capture.meetingBlocks();
    if (reason) toast(reason, 'err');
    return !!reason;
  }
  // Empty-chat screen (spec "Empty chat"): logo, prompt, Record a meeting.
  emptyChat.init({ hasViewedChat: () => !!(switchCtl.viewedId() || switchCtl.optimisticId()) });
  initMeetingsIndex();
  // #243 — warm each pinned message's deep around-window into
  // drillWindowCache in the background so the FIRST click on a pin is a
  // cache hit instead of paying the cold ?around= round trip (the
  // "ages"-long spinner on a slow link). `parley:pins-changed` fires on
  // boot hydrate, pin-add, and cross-device sync, so one listener covers
  // every trigger; prewarmPinnedWindows dedups already-warm windows so the
  // repeat fires are cheap. initPinDrawer's synchronous localStorage
  // hydrate already dispatched the boot event before this listener
  // attached, so kick once directly to cover pins restored from cache.
  window.addEventListener('parley:pins-changed', () => { void prewarmPinnedWindows(); });
  // A microphone that delivers pure silence (asleep, muted at the device):
  // tell the user rather than recording nothing.
  window.addEventListener('parley:mic-silent', (e) => {
    const label = (e as CustomEvent).detail?.label || 'The microphone';
    toast(`${label} isn't delivering any sound. Check it is awake and selected in your system's sound settings.`, 'err', 8000);
  });
  // Cold CAP boot: localStorage is empty, so the boot kick below sees
  // listAllPins()==[] and warms nothing; pins then arrive FROM THE SERVER.
  // On a fresh install the server snapshot lands via either the boot
  // refreshFromServer (fires `parley:pins-changed` only when the diff
  // actually applies) or the cross-device `pins_changed` stream envelope
  // (proxyClient → `parley:server-pins-changed`, which the store turns
  // into a DEBOUNCED refresh). Listening on the raw server event too gives
  // prewarm an independent, earlier trigger that doesn't depend on the
  // store's diff/debounce timing landing a `pins-changed` we don't miss —
  // so pins warm in the background instead of staying cold until the first
  // manual drill (regression: CAP fresh install, all 4 pins loaded only
  // on the first click). Redundant fires are cheap: prewarmedPinKeys skips
  // already-warm windows and prewarmRunning/prewarmDirty single-flights the
  // run, so an extra kick that sees no new pins is a no-op.
  window.addEventListener('parley:server-pins-changed', () => { void prewarmPinnedWindows(); });
  void prewarmPinnedWindows();
  // Same fix for the activity tray: a cron/agent_reply row click drills via
  // the bounded ?around= window centered on the item's (often DEEP)
  // messageId, so the FIRST click pays the cold round trip and the message
  // appears ~20s late (regression). Warm each activity
  // item's around-window in the background so the click is a cache hit. The
  // (chatId, messageId) is known at ingest, well before the click.
  // `parley:activity-changed` fires on boot hydrate + every local mutation;
  // `parley:server-activity-changed` is the cross-device reconcile (mirror
  // of the pins pattern). prewarmActivityWindows shares fetchAroundWindowOnce
  // + drillWindowCache with the pin prewarm and the live drill, so redundant
  // fires + pin/activity overlap are deduped and never double-fetch.
  window.addEventListener('parley:activity-changed', () => { void prewarmActivityWindows(); });
  window.addEventListener('parley:server-activity-changed', () => { void prewarmActivityWindows(); });
  void prewarmActivityWindows();
  // Notification taps (native push via notifications/native.ts, and the
  // service worker's notificationclick for the installed PWA) funnel here
  // instead of navigating the document. Regression: a tap called
  // location.assign / client.navigate, which reloaded an already-running
  // app — the CAP shell came back with an unpopulated session list and
  // every tap in a run of notifications paid a full boot. Same drill the
  // in-app banner uses, so a cached chat opens instantly.
  const openChatFromNotification = (chatId: string, msgId: string | null): void => {
    if (!chatId) return;
    diag(`[notify-open] in-place chat=${chatId} msg=${msgId ?? '∅'}`);
    void drillToChatMessage(chatId, msgId);
  };
  window.addEventListener('parley:open-chat', (ev: Event) => {
    const d = (ev as CustomEvent<{ chatId?: string; msgId?: string | null }>).detail || {};
    openChatFromNotification(String(d.chatId || ''), d.msgId ?? null);
  });
  try {
    navigator.serviceWorker?.addEventListener('message', (ev: MessageEvent) => {
      const d: any = ev?.data;
      if (!d || d.type !== 'parley:open-chat') return;
      openChatFromNotification(String(d.chatId || ''), d.msgId ?? null);
    });
  } catch { /* no service worker in this context */ }

  inAppBanner.init({
    onOpen: (chatId, msgId) => { void drillToChatMessage(chatId, msgId); },
    onAction: (chatId, action, msgId) => { void sendApprovalAction(chatId, action, msgId); },
  });
  // Capacitor shell: target=_blank anchors are dead in WKWebView — hand
  // off-origin links to the native Browser sheet. No-op in the PWA.
  installExternalLinkHandler();
  installExternalLinkGuard();
  installJitterWatch();
  // Responsiveness watch (perfWatch.ts): slow frames / slow keystrokes /
  // scroll yanks on the real machine, with their cause, to the debug relay.
  installPerfWatch({
    context: () => {
      const tr = document.getElementById('transcript');
      const composerEl = document.getElementById('composer-input') as HTMLTextAreaElement | null;
      return {
        chat: (switchCtl.viewedId() || '').slice(-12),
        rows: tr ? tr.querySelectorAll('.line').length : 0,
        fromBottom: tr ? Math.round(tr.scrollHeight - tr.scrollTop - tr.clientHeight) : null,
        following: chat.isPinnedToBottom(),
        composerLen: composerEl ? composerEl.value.length : 0,
        composerFocused: document.activeElement === composerEl,
        build: (document.getElementById('app-version')?.textContent || '').trim().slice(0, 40),
        mount: mountSummary(),
      };
    },
  });
  // Rewind / fork from a message (messageActions.ts). Commands they send
  // go through the slash dispatcher like a typed one; a command aimed at
  // another chat waits until that chat is on screen.
  initMessageActions({ viewedTitle: () => (document.getElementById('header-title')?.textContent || document.title || 'Chat').trim() });
  startRelativeStampTicker(() => document.getElementById('transcript'));
  installHoverAfterScroll(() => document.getElementById('transcript'));
  window.addEventListener('parley:send-command', (ev) => {
    const d = (ev as CustomEvent<{ text: string; chatId?: string }>).detail;
    if (!d?.text) return;
    const fire = () => {
      diag(`[send-command] ${d.text}`);
      // The typed-command path empties the composer (the command sat in
      // it); a programmatic command must leave the user's draft alone —
      // a rewind has just put the rewound text there to edit.
      const keep = composerInput.value;
      slashCommands.dispatch(d.text);
      if (keep && composerInput.value !== keep) {
        composerInput.value = keep;
        composerInput.dispatchEvent(new Event('input'));
      }
    };
    if (!d.chatId || switchCtl.viewedId() === d.chatId) { fire(); return; }
    const t0 = Date.now();
    const wait = () => {
      if (switchCtl.viewedId() === d.chatId) { fire(); return; }
      if (Date.now() - t0 > 15_000) { diag(`[send-command] gave up waiting for ${d.chatId}`); return; }
      window.setTimeout(wait, 150);
    };
    wait();
  });
  // In-app chat links (`/?chat=<id>[&msg=<id>]` — the grammar the agent's
  // /branch reply uses to point at the new chat) switch in place through
  // the notification-tap path instead of reloading the app. Capture phase
  // so bubble-level click handlers (message menus, selection) never see
  // it as a plain click; anything the parser rejects falls through.
  document.addEventListener('click', (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a) return;
    const link = parseChatDeepLink(a.getAttribute('href'), window.location.origin);
    if (!link) return;
    e.preventDefault();
    e.stopPropagation();
    openChatFromNotification(link.chatId, link.msgId);
  }, true);
  // Transcript approval cards fire through the registry (the reconciler
  // can't import the shell). A card whose tray record lost its chat id
  // falls back to the chat on screen — the card is rendered inside it.
  approvalActions.setApprovalActionHandler((chatId, action, msgId) => {
    const cid = chatId || switchCtl.focusedId() || null;
    if (!cid) { status.setStatus('No chat to send the approval to', 'err'); return; }
    void sendApprovalAction(cid, action, msgId);
  });
  // The drawer's search field IS the ⌘K palette (spec B2, 2026-12-16, one
  // search as on the iPhone): a click or Enter opens it, and a character
  // typed while the field has focus opens it with that character already
  // in the query.
  const sbSearch = document.getElementById('sb-search');
  if (sbSearch) {
    sbSearch.onclick = (e) => { e.preventDefault(); cmdkPalette.open(); };
    sbSearch.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey || e.key === ' ') return;
      e.preventDefault();
      cmdkPalette.open(e.key);
    });
  }

  // Range-slider drag-from-track behavior (iOS thumb hit-test fix).
  // Wires every <input type=range> currently in the DOM. Settings panel
  // sliders are static; the call-mode menu's barge slider is also static
  // by build time. Re-call after dynamic DOM additions if any new
  // sliders show up later.
  attachSliderTouchAll(document);
  // Re-wire after agent-declared rows render (model picker, future
  // schema-driven sliders). attachSliderTouchAll is idempotent.
  window.addEventListener('agent-schema-loaded', () => attachSliderTouchAll(document));

  // Info popup — triggered from the sidebar-bottom button.
  const btnInfo = document.getElementById('sb-info');
  const infoPanel = document.getElementById('info-panel');
  const infoClose = document.getElementById('info-close');
  if (btnInfo && infoPanel) {
    btnInfo.onclick = () => {
      infoPanel.classList.remove('hidden'); infoPanel.setAttribute('aria-hidden', 'false');
      // Build stamp (2026-10-24): fetched lazily on open; relative URL so
      // the CAP shell reads ITS bundled copy, not the server's.
      const stamp = document.getElementById('info-build');
      if (stamp && !stamp.dataset.loaded) {
        fetch('build/version.json', { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).then((v) => {
          stamp.dataset.loaded = '1';
          stamp.textContent = v?.sha ? `build: ${v.sha} · ${new Date(v.builtAt).toLocaleString()}` : 'build: unknown';
        }).catch(() => { stamp.textContent = 'build: unknown'; });
      }
    };
    const closeInfo = (e?: Event) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      infoPanel.classList.add('hidden');
      infoPanel.setAttribute('aria-hidden', 'true');
    };
    if (infoClose) {
      // pointerup + click for iOS-quirky cases — same pattern as
      // settings-close. Without pointerup, the close on iPhone could
      // register :active but fail to fire click (observed in BUG 5).
      infoClose.addEventListener('pointerup', closeInfo);
      infoClose.addEventListener('click', closeInfo);
    }
    infoPanel.addEventListener('click', (e) => {
      if (e.target === infoPanel) closeInfo();
    });
  }

  // Settings — first load() ran above in boot(); this is a redundant
  // resync left for safety in case anything mutated `current` between
  // boot's load and now (e.g. a backend.connect() that called
  // settings.set()).
  await settings.load();
  bootMark('settings.load #2 done');
  settings.applyVisuals();
  settings.hydrate({
    onThemeChange: () => theme.applyTheme(settings.get().theme),
    onVoiceChange: () => {
      // Voice change: takes effect on the next WebRTC talk-mode call
      // (server-side TTS provider reads its config). No client-side cache
      // to invalidate now that per-turn replay is gone.
    },
    onMicChange: () => {
      // If a WebRTC call is open, close it so the new device picks up on
      // the next open. (Live device-swap on a peer connection is finicky;
      // simpler to bounce.)
      if (webrtcControls.isOpen()) void webrtcControls.closeIfOpen('mic-change');
    },
    onStreamingEngineChange: () => {
      // Engine flip — re-evaluate UI affordances. Local engine hides
      // btn-call (realtime+speak mode disappears); server restores it.
      // The actual engine selection happens at dictate.start() time
      // via browserDictate.pickStreamingProvider() — no in-flight state
      // to migrate here, just the UI. The applyMicModeUi function is
      // declared inside setupComposerActions further below; defer the
      // call to the rebroadcast event so wiring order doesn't matter.
      window.dispatchEvent(new CustomEvent('parley:engine-changed'));
    },
    onWakeLockChange: () => {
      // Wake-lock is scoped to active calls — see evaluateWakeLock()
      // for the model. Toggling the setting outside a call is a no-op
      // (stays released); inside a call the toggle takes effect
      // immediately. Pre-fix: the lock was engaged on boot regardless of
      // call state, draining battery outside calls.
      evaluateWakeLock();
    },
    onAutoSendChange: () => {},
    onModelChange: (ref: string, catalog: any[], opts: { silent?: boolean } = {}) => {
      const entry = catalog.find((e: any) => e.id === ref);
      const label = entry ? (entry.name || entry.id).replace(/^openrouter\//, '') : ref;
      if (!opts.silent) chat.addSystemLine(`Model: ${label}`);
      attachments.updateModelGate();
    },
  });
  // Settings › Voice › Calls: call style + the advanced call switches.
  initCallSettings();

  // Theme
  theme.applyTheme(settings.get().theme);
  theme.watchSystem(() => settings.get().theme);

  // Wake lock — the ref-counted holders set in wakeLock.ts is authoritative;
  // watchVisibility re-acquires the OS sentinel on visibility→visible / focus
  // / resume whenever any key is held. The 'setting' key is acquired only
  // during active calls (see evaluateWakeLock); on boot we evaluate once
  // so a call-in-progress reload re-acquires correctly. The 'memo' and
  // 'streaming' keys are owned by capture.ts and acquire/release per
  // capture session independently.
  wakeLock.watchVisibility();
  evaluateWakeLock();

  // Chat
  const transcriptEl = document.getElementById('transcript');
  const chatRestored = await chat.init(transcriptEl);
  bootMark('chat.init done');
  chat.onLoadEarlier(loadEarlierHistory);
  chat.onLoadLater(loadLaterHistory);
  chat.onJumpToLatest(jumpToLatest);
  // Inline gap placeholder (#227): the reconciler renders a tappable `…`
  // row at a spliced-window discontinuity and dispatches parley:load-gap
  // with the numeric fill cursor (afterId). Fetch the page after it and
  // hand it to fillGap, which closes the gap once the runs connect.
  document.addEventListener('parley:load-gap', (ev) => {
    const detail = (ev as CustomEvent).detail || {};
    const afterId = typeof detail.afterId === 'number' ? detail.afterId : null;
    if (afterId == null) return;
    loadGapHistory(afterId).catch(() => {});
  });
  // Backfill ALWAYS runs on connect — dedup by text handles duplicates.
  // The snapshot lives in IndexedDB (survives tab close, PWA kills, and
  // cross-SW-version reloads); backfill plugs any residual gap on connect.
  if (chatRestored) log('chat: restored from snapshot');

  // Attachments + draft — composer wiring that isn't tied to a specific button
  attachments.init({
    onChange: updateSendButtonState,
    ensureChat: () => {
      // A fresh install normally mints on first send. A file needs its
      // address earlier, and the first bind must preserve unbound typing.
      const input = document.getElementById('composer-input') as HTMLTextAreaElement;
      const text = input.value;
      const id = resolveOrMintSendChatId();
      if (id && !composerDrafts.boundTo()) composerDrafts.switchTo(id);
      if (text && !input.value) {
        input.value = text;
        input.dispatchEvent(new Event('input'));
      }
    },
  });

  // Global hotkeys. Alt+M toggles the WebRTC stream call; Alt+T toggles
  // talk mode. Esc closes an open settings or info panel.
  document.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement;
    const tag = t?.tagName;
    const inText = tag === 'INPUT' || tag === 'TEXTAREA' || t?.isContentEditable;

    // Esc: close whichever overlay panel is open (settings panel is
    // always eligible; info panel only when not hidden).
    if (e.key === 'Escape') {
      const settingsPanel = document.getElementById('settings');
      if (settingsPanel?.classList.contains('on')) {
        // settings.ts closes its own panel on Esc (and may decline: an
        // unsaved edit asks first). Taking the class off here went around that.
        e.preventDefault();
        return;
      }
      const infoPanel = document.getElementById('info-panel');
      if (infoPanel && !infoPanel.classList.contains('hidden')) {
        infoPanel.classList.add('hidden');
        infoPanel.setAttribute('aria-hidden', 'true');
        e.preventDefault();
        return;
      }
    }

    // Enter (no modifiers, not already typing): jump into the composer
    // for the session you're on. Completes the keyboard loop — ↑/↓ pick
    // a session (sessionDrawer's document listener, which is live
    // precisely when focus is OUTSIDE a text field), Enter drops into
    // the reply box, Esc comes back out.
    //
    // Enter is a heavily-overloaded key, so this yields rather than
    // competes: anything focusable that DOES something with Enter keeps
    // it (buttons, links, summary/details, menu items), and any open
    // overlay keeps it too — a dialog's default action must not be
    // hijacked into "go type a message". We also only claim when the
    // composer actually took focus.
    if (e.key === 'Enter' && !inText
        && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const interactive = t?.closest?.('button, a[href], summary, [role="button"], [role="menuitem"], [role="option"], select');
      // Selectors verified against the real markup — my first pass
      // guessed `.cmdk-overlay` / `.confirm-dialog`, neither of which
      // exists, which would have silently let Enter jump to the composer
      // out from under the search palette and the delete confirmation.
      const overlayOpen = !!document.querySelector(
        '#settings.on, #info-panel:not(.hidden), .hotkeys-help-dialog,'
        + ' dialog[open], .cmdk-dialog, .sk-confirm-overlay',
      );
      if (!interactive && !overlayOpen && focusComposer()) {
        e.preventDefault();
        return;
      }
    }

    // Esc from the composer: step back out to the session list, so ↑/↓
    // resume moving between sessions. The inverse of Enter above; keeps
    // the loop closed without needing a modifier in either direction.
    // Only fires for the composer itself — Esc inside the session
    // filter, a hotkey-capture field or a dialog input belongs to those.
    // Transcript-highlight mode keeps focus ON the composer while ↑/↓
    // walk the bubbles, and its own Esc means "exit highlight" (which
    // re-focuses the composer). Stepping out to the sidebar here would
    // fight that handler — it runs after this one and would pull focus
    // straight back, having flashed the sidebar open on the way. In
    // highlight mode Esc stays theirs; a second Esc then lands here.
    if (e.key === 'Escape' && t?.id === 'composer-input'
        && !document.querySelector('.transcript-highlight')
        && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (sessionDrawer.focusList()) {
        e.preventDefault();
        return;
      }
    }

    // `/`: search — the drawer's field and ⌘K are one palette (spec B2).
    // Skip when an input/textarea is already focused so it doesn't hijack
    // a literal slash typed into the composer or the palette.
    if (e.key === '/' && !inText && !e.metaKey && !e.ctrlKey && !e.altKey) {
      cmdkPalette.open();
      e.preventDefault();
      return;
    }

    // Alt+M: toggle the unified composer mic. `e.code` survives Mac's
    // Alt+key → µ remapping. Fires even from within text inputs — the
    // intent to start voice input is explicit enough that composer
    // focus shouldn't eat it.
    if (e.altKey && e.code === 'KeyM') {
      e.preventDefault();
      document.getElementById('btn-mic')?.click();
      return;
    }

    // Alt+T: toggle TTS-replies preference (talk vs stream mode). Routes
    // through flipMicSetting so the menu UI + connection-cycling logic
    // stays the single source of truth (see flipMicSetting in this file).
    if (e.altKey && e.code === 'KeyT') {
      e.preventDefault();
      flipMicSetting('tts');
      return;
    }
  });
  // Per-bubble TTS playback UX (loading bar, played-ratio bar,
  // play/pause/replay button, scrub). Subscribes to tts.ts events
  // and updates DOM by replyId. Delegated click + pointerdown live
  // here too — chat.ts:addLine just emits the DOM, replyPlayer owns
  // all interaction.
  if (transcriptEl) {
    replyPlayer.init({
      transcriptEl,
      // Per-session voice: per-bubble replay/play acts on the viewed
      // session's bubbles, so prefer that session's assigned voice.
      resolveVoice: () =>
        sessionIdentity.voiceFor(switchCtl.viewedId() || '') ?? settings.get().voice,
    });
  }

  // Bridge TTS state → Listen state only for auto-playbacks that Listen
  // explicitly owns. Manual per-bubble replay and unrelated incoming
  // replies must not transition Listen out of an active capture state.
  // Each handler is scoped to the owned replyId — a stale event for a
  // superseded reply (different replyId) is ignored so it can't steal or
  // drop ownership of the reply Listen actually owns.
  const ownsReply = (p: any): boolean => listenReply.ownsReply(p);
  ttsModule.on('play-start', (p: any) => { if (ownsReply(p)) { try { turnbased.notifyReplyPlayback(true);  } catch {} } });
  ttsModule.on('resumed',    (p: any) => { if (ownsReply(p)) { try { turnbased.notifyReplyPlayback(true);  } catch {} } });
  ttsModule.on('paused',     (p: any) => {
    if (ownsReply(p)) {
      try { turnbased.notifyReplyPlayback(false); } catch {}
      listenReply.releaseOwnership();
    }
  });
  ttsModule.on('ended',      (p: any) => {
    if (ownsReply(p)) {
      try { turnbased.notifyReplyPlayback(false); } catch {}
      listenReply.releaseOwnership();
    }
  });
  ttsModule.on('stopped',    (p: any) => {
    if (ownsReply(p)) {
      try { turnbased.notifyReplyPlayback(false); } catch {}
      listenReply.releaseOwnership();
    }
  });

  // Local/turn-based playback as suppression EVIDENCE. Unscoped by
  // replyId on purpose — this is "is the speaker producing agent audio
  // right now", which is true regardless of which surface owns the
  // reply. It is the only playback signal that exists in stream mode:
  // the bridge has no TTS track there, so suppress's arming policy is
  // 'playback-only' and a manual per-bubble play tap during a stream
  // call is the one thing that can legitimately shut the mic gate.
  // Start/end are authoritative here (the client owns the player), so
  // these bound themselves without a heartbeat.
  const playbackEvidence = (active: boolean) => {
    try { webrtcSuppress.onPlaybackState(active, 'local'); } catch { /* noop */ }
  };
  ttsModule.on('play-start', () => playbackEvidence(true));
  ttsModule.on('resumed',    () => playbackEvidence(true));
  ttsModule.on('paused',     () => playbackEvidence(false));
  ttsModule.on('ended',      () => playbackEvidence(false));
  ttsModule.on('stopped',    () => playbackEvidence(false));

  draft.init({
    transcriptEl,
    onChange: updateSendButtonState,
    onScroll: chat.autoScroll,
    onFlush: (text) => {
      // Pre-mint a user_message_id and surface the bubble optimistically
      // via the store. The server's user_message envelope echo dedups
      // by the same id; once it arrives, the pendingSend clears and
      // the bubble's .pending class flips off via projection.
      const userMessageId = `umsg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const chatId = resolveOrMintSendChatId();
      if (chatId) {
        transcriptStore.addPendingSend(chatId, {
          messageId: userMessageId, text, source: 'voice', sentAt: Date.now(),
        });
      }
      // Offline-first: same queued dispatch as the composer path — a
      // draft flushed while the link is down stays `.pending` and POSTs
      // on reconnect. Previously this was a bare
      // sendMessage whose offline rejection went unhandled.
      // Addressed at flush time (the moment the user committed the
      // dictated text); sendOrQueueMessage carries it into the retry
      // queue. A null chatId here means resolveOrMintSendChatId found no
      // view AND could not mint — a backend without session support.
      sendOrQueueMessage(chatId, userMessageId, text, { voice: true, userMessageId });
      playFeedback('send');
    },
  });
  // composer.init is called later (after sendTypedMessage is defined)
  // so onSubmit can be wired — see the call next to composerSend.onclick.

  // Clear previously-sent memos (reload = clean slate). Pending/queued
  // memos are preserved so the offline outbox survives phone lock/reboot.
  // Defensive: clearSent was added after voiceMemos shipped — if a stale
  // cached voiceMemos.ts is paired with a fresh main.ts (SW cache race),
  // skip rather than crash boot.
  if (typeof voiceMemos.clearSent === 'function') {
    await voiceMemos.clearSent().catch(() => {});
  }
  // Restore memo cards from IndexedDB (only pending now)
  await restoreMemoCards();

  // The legacy <audio id="player"> element survives in the DOM as a
  // generic media-source anchor for the audio session; classic-mode TTS
  // playback was wired into it but is gone now. WebRTC creates its own
  // <audio> element on pc.ontrack inside connection.ts.
  const player = document.getElementById('player') as HTMLAudioElement;

  // Register card kinds — inline attachments on agent bubbles.
  [imageCard, videoCard, audioCard, attachmentCard, youtubeCard, spotifyCard, linksCard, markdownCard, loadingCard]
    .forEach(registerCard);

  // Ambient clock — mounted in the right-drawer rail. Renders in compact
  // mode (time above, timezone below) so it fits the 48px rail column. When the user clicks the
  // widget, the drawer expands (drawer.toggle); CSS adapts the
  // widget's layout to the wider content area. Hidden via @media
  // on mobile (rail itself is hidden there).
  const ambientMount = document.getElementById('ambient-mount');
  if (ambientMount) {
    ambient.init({
      mount: ambientMount,
      isExpanded: () => document.body.classList.contains('pin-drawer-open'),
      onClick: () => {
        // The clock sits in the open drawer's foot: a click toggles it.
        toggleRightDrawer();
      },
    });
  } else {
    ambient.init();  // fallback to legacy floating pill
  }

  // Fast tooltips: native HTML `title` triggers a slow ~1.5-3s browser
  // tooltip. We render our own tooltip element directly under <body>
  // (NOT as a pseudo-element of the target) so it can't be clipped by
  // any ancestor stacking-context, transform, overflow:hidden, or
  // z-index ceiling. Position is computed from getBoundingClientRect
  // each time, with auto-flip above/below based on viewport edges.
  //
  // closest('[title]') matters: hovering over an SVG / path child of
  // a button lands the event on the child, which has no `title`.
  // Without the walk-up, those buttons fall back to the native
  // ~1.5s tooltip. closest() finds the button up the tree.
  // Custom tooltip — replaces the native ~1.5s tooltip with a styled,
  // viewport-aware bubble that hides on iOS tap. See util/tooltip.ts.
  initAppTooltip();

  // TEMPORARY: scroll-jump diagnostic. Inert
  // unless localStorage 'sk-scroll-diag' === '1'. Remove once diagnosed.
  initScrollDiag();

  // Crack A: transcript pipeline. Wires store mutations → projection
  // → reconciler for the active chat. From here on, every SSE
  // envelope / send / resume goes through `transcriptStore.*` and the
  // DOM follows automatically. Has to fire BEFORE the SSE wiring
  // below (or events would land on a no-op subscriber).
  bindTranscriptPipeline({
    transcriptEl: () => document.getElementById('transcript'),
    getFocusedChatId: () => switchCtl.focusedId(),
  });

  // Session-resume rendering — drives the transcript on chat switch /
  // resume / load-earlier. Needs composer-ro callback + a hook to flip
  // the historyLoaded flag in main.ts.
  initSessionResume({
    setComposerReadOnly,
    setHistoryLoaded: () => { historyLoaded = true; },
  });

  // Web Push (Phase 3a) — currently a no-op init seam; subscribe is
  // user-gesture driven from the settings panel (lands in 3b). Wired
  // here so the import is established + 3b can rely on a single
  // boot-time hook.
  initNotifications().catch((e) => log('[notifications] init failed:', e?.message ?? e));
  // Pre-load the per-chat mute set so the sidebar 3-dots menu shows
  // the right label ("Mute notifications" vs "Unmute notifications")
  // on first open. Soft-fails on 503 / network — mutes module returns
  // false from isMuted() until next successful load.
  loadMutes().catch((e) => log('[mutes] load failed:', e?.message ?? e));
  // Visibility reporting — the proxy's push-dispatch gate uses this
  // to distinguish "user is foregrounded + viewing chat X" from "SSE
  // attached but tab is backgrounded." Wire to the sessionDrawer's
  // getFocused accessor so the reported chat_id follows the
  // clicked row immediately, even while its transcript fetch is pending.
  initVisibilityReporting(() => switchCtl.focusedId());

  // Drive the mic-button peak indicator on the composer mic (the
  // toolbar #btn-mic is gone; the composer mic is now the single
  // voice-input affordance). Smooth raw worklet peaks with a light
  // exponential filter so the CSS var eases between frames.
  const btnMicForPulse = document.getElementById('btn-mic');
  if (btnMicForPulse) {
    let smoothed = 0;
    setMicPeakListener((peak) => {
      // Attack fast, decay slow — matches perception of volume meters.
      smoothed = peak > smoothed
        ? peak
        : smoothed * 0.7 + peak * 0.3;
      btnMicForPulse.style.setProperty('--mic-peak', smoothed.toFixed(3));
    });
  }

  // ── Backend ────────────────────────────────────────────────────────────
  // Whichever adapter is configured (openclaw by default, openai-compat
  // for a minimal cloud-LLM deploy, future: geminilive) — same interface.
  // Tool events including canvas.show flow through the regular SSE
  // stream; the shell subscribes via onToolEvent below.
  bootMark('pre backend.connect');
  // The session-landing block below (deliberate-target resolve → boot
  // resume → most-recent fallback) is a BOOT concern: it decides where a
  // fresh page load lands. onStatus(true) fires on EVERY disconnected→
  // connected transition, and re-running the landing on a reconnect could
  // yank the view — worst case, a freshly-minted (still server-unknown)
  // new chat resumes empty and the most-recent fallback repaints the
  // PREVIOUS session over it (the exact "new chat fell back" class,
  // Regression). Reconnect reconciliation of the active chat is
  // the adapter's job (ring replay + epoch-guarded onResume), so the
  // landing runs exactly once.
  let sessionLandingRan = false;
  await backend.connect({
    onStatus: async (connected) => {
      if (connected) {
        bootMark('onStatus connected');
        status.setStatus('Gateway: connected', 'ok');
        status.setConnectionLost(false);
        // For backends that browse sessions, resume the adapter's
        // default conversation on boot. If it's empty (fresh install),
        // replaySessionMessages is a no-op and the user gets the blank
        // welcome. For backends without session browsing (openclaw),
        // fall back to the existing history backfill path.
        // First-connect only — see sessionLandingRan above.
        if (backend.capabilities().sessionBrowsing && !sessionLandingRan) {
          sessionLandingRan = true;
          // URL-driven chat selection: `?chat=X` (or `?chat=X&msg=Y`)
          // overrides whatever was last viewed. Used by the iOS push
          // notification click path — service-worker navigates the
          // window to `/?chat=X&msg=Y` and we hydrate that chat + scroll
          // to that message. Previously, the notification content could
          // be unreachable after navigating to a chat from a banner. The companion fix is the gateway
          // plugin persisting notifications to a parley-owned sibling
          // table so the msg is in the transcript by the time we land.
          let urlChatId: string | null = null;
          let urlMsgId: string | null = null;
          try {
            const qs = new URLSearchParams(location.search);
            const c = qs.get('chat');
            if (c) urlChatId = c;
            const m = qs.get('msg');
            if (m) urlMsgId = m;
          } catch { /* malformed URL — fall through to default */ }

          // Prefer the session id persisted alongside the restored chat
          // snapshot — that's the session whose transcript is ACTUALLY on
          // screen after reload. Falls back to the adapter's
          // conversationName ('parley-main' default) for the fresh
          // install path where no snapshot existed.
          const restoredSid = chat.getRestoredViewedSessionId();
          // Landing priority (no deep-link target):
          //   urlChatId  — a ?chat= deep link / notification tap (highest)
          //   restoredSid — the session on screen at last reload, so a
          //                 plain reload keeps your place (continuity wins)
          //   pinnedTop  — the top pinned session as the "home base" on a
          //                truly fresh open (no snapshot to restore)
          //   getCurrentSessionId() — the adapter's IDB active-conversation
          //                 memo. Legitimate here precisely because
          //                 nothing has committed a view yet: this is the
          //                 pre-view landing case the memo exists for.
          // The user controls the home-base landing purely by which pin
          // sits at index 0 (drag-reorder); there's no separate default-
          // session state.
          const pinnedTop = sessionPins.topPinned();
          // A DELIBERATE landing target — one the user (or a deep link)
          // actually chose, as opposed to the adapter's bare default. When
          // such a target exists but still ON-DISK we must honor it even if
          // its boot resume comes back EMPTY (cold radio, a chat you just
          // opened that's still empty, a transient server hiccup). #239
          // residual #225: without this the empty-resume fall-through below
          // yanks you to sessions[0] — the most-recently-active (often the
          // busy agent) chat — instead of where you actually were.
          const deliberateSid = urlChatId || restoredSid || pinnedTop || null;
          const sid = deliberateSid || backend.getCurrentSessionId?.();
          let bootRendered = false;
          // ── Authority gate (UX_DETERMINISM_PLAN §5 Phase 1.1) ───────
          // This whole block is a PROGRAMMATIC navigation, and it runs
          // late by construction: sessionDrawer.init and its sessions
          // fetch happen before backend.connect, so on a slow radio the
          // drawer is painted and tappable for seconds before
          // onStatus(connected) gets us here. If the user has already
          // chosen a chat in that window, that choice is the newest
          // intent and boot has nothing left to decide — abandon the
          // restore AND the most-recent fallback rather than race them.
          // switchCtl.begin() would refuse a 'boot'/'fallback' origin
          // anyway (that is the safety net, and it also covers a tap
          // that lands mid-await); this check is the readable intent,
          // and it keeps us from firing the resume fetches at all.
          // Regression: without it, boot's begin() took the newer
          // generation 3s after his tap and repainted a different chat
          // under him.
          const userAlreadyNavigated = switchCtl.hasUserNavigated();
          if (userAlreadyNavigated) {
            diag('boot: user already navigated, restore abandoned');
          }
          // Consume the deep-link params on EVERY path that settles the
          // landing (including the abandoned one) so a later reload
          // doesn't re-drill and the address bar stays clean.
          const clearUrlParams = () => {
            if (!urlChatId && !urlMsgId) return;
            try {
              const cleaned = new URL(location.href);
              cleaned.searchParams.delete('chat');
              cleaned.searchParams.delete('msg');
              history.replaceState({}, '', cleaned.toString());
            } catch { /* noop */ }
          };
          // Hoisted out of the try below so the fallback can ask whether
          // boot's own switch is still the live one.
          let bootTok: switchCtl.SwitchToken | null = null;
          // #204 (Regression, CAP): resumeSession NEVER throws —
          // failures come back as `result.error` with an empty
          // transcript, so the try/catch around the boot resume was
          // dead code and an errored fetch (radio not up yet at cold
          // launch) silently left the cached snapshot on screen with
          // nothing retrying. Retry with backoff before giving up.
          const resumeWithRetry = async (sessionId: string): Promise<any> => {
            let result: any = await backend.resumeSession(sessionId);
            for (let attempt = 1; attempt <= 2 && result?.error; attempt++) {
              const delay = 1000 * 2 ** (attempt - 1);
              diag(`boot: resume ${sessionId} failed (${result.error}) — retry ${attempt}/2 in ${delay}ms`);
              await new Promise((r) => setTimeout(r, delay));
              result = await backend.resumeSession(sessionId);
            }
            if (result?.error) diag(`boot: resume ${sessionId} still failing after retries: ${result.error}`);
            return result;
          };
          if (sid && !userAlreadyNavigated) {
            // Seed the drawer highlight immediately — before
            // resumeSession's network fetch resolves — so it doesn't
            // briefly flash the placeholder row. ONLY when we're
            // resuming the same chat the snapshot was for; otherwise
            // we'd trick replaySessionMessages into the merge-existing
            // path (since switchCtl.viewedId() === id), which
            // would skip chat.clear() and leave the prior chat's
            // snapshot DOM merged on top of the URL-target chat's
            // fresh fetch. Without this, tapping a push notification
            // opened the right chat but the notification row wasn't
            // visible until a sidebar click forced a clear-and-repopulate. The fix: leave viewed
            // pointing at the snapshot's chat (or null) so
            // replaySessionMessages sees sameSession=false and runs
            // the clear+repopulate branch for URL-driven switches.
            if (!urlChatId && restoredSid) {
              sessionDrawer.setViewed(restoredSid);
            }
            try {
              // Boot restore is a switch (from nothing) — mint a real
              // switch token so a user click landing DURING the slow
              // boot fetch supersedes it and this paint refuses.
              //
              // A ?chat= landing is 'deep-link': the OS opened the URL,
              // but a human tapped the notification behind it, so it
              // carries user authority. Everything else here (last-viewed
              // snapshot, top pin, adapter default) is 'boot' — the app
              // guessing, and refusable.
              bootTok = switchCtl.begin(sid, urlChatId ? 'deep-link' : 'boot', urlMsgId ?? undefined);
              // Refused: a user navigation slipped in between the
              // synchronous guard above and here. Leave the pane exactly
              // as the user's switch left it — no paint, no resume, no
              // fetch. Falls through to the fallback block, which asks
              // the same question again and also declines.
              if (!bootTok) {
                diag(`boot: restore of ${sid} refused — user navigated first`);
              } else {
                const result: any = await resumeWithRetry(sid);
                const messages = result.messages || [];
                if (messages.length) {
                  // Pass urlMsgId as targetMessageId so the existing
                  // pin-drawer-jump scroll-to machinery kicks in: it
                  // walks the rendered transcript for a matching
                  // data-message-id and scrolls it to the viewport top.
                  // If the target isn't in the initial page,
                  // drillToOlderMessage paginates back until found.
                  replaySessionMessages(
                    bootTok, messages,
                    { firstId: result.firstId ?? null, hasMore: !!result.hasMore },
                    urlMsgId ?? undefined,
                    result.inflight,
                  );
                  bootRendered = true;
                }
                // Release the optimistic claim (mirrors resume()'s finally):
                // the paint committed viewed; leaving optimistic set would
                // just be a stale pointer for the next click to overwrite.
                switchCtl.clearOptimisticIfCurrent(bootTok);
              }
            } catch (e: any) {
              diag(`boot: resume ${sid} failed: ${e.message}`);
            }
          }
          clearUrlParams();
          // Boot-UX: if nothing got rendered above
          // (no snapshot, OR snapshot's session no longer exists, OR
          // the adapter's last-active memo points to an unsent stub), pick the
          // most recent existing session and show it. Avoids the
          // "selected stub but body shows another chat" divergence and
          // gives the user a sane landing state on fresh installs that
          // already have history (cross-device, cross-platform).
          if (!bootRendered && !userAlreadyNavigated) {
            try {
              const sessions = await backend.listSessions(50);
              // Re-ask AFTER the await, synchronously with the begin()
              // below: a tap that lands during the list fetch must win.
              // When boot minted a token, "still ours" is just "nothing
              // superseded it"; when it didn't (no sid, or the restore
              // was refused), fall back to the authority flag.
              const stillOurs = bootTok ? switchCtl.isCurrent(bootTok) : !switchCtl.hasUserNavigated();
              if (!stillOurs) {
                diag('boot: most-recent fallback abandoned — user navigated');
              } else if (sessions.length > 0) {
                // #239 residual #225: if the deliberate target (urlChatId /
                // restoredSid / pinnedTop) STILL EXISTS in the session list,
                // land on IT even though its resume came back empty — an
                // empty transcript is a valid state, not a reason to abandon
                // the chat the user was on. Only fall to most-recent when the
                // deliberate target is GONE (deleted) or there was none at
                // all (genuine fresh install with existing history).
                const chosen = deliberateSid
                  ? sessions.find((s: any) => String(s.id) === String(deliberateSid))
                  : undefined;
                const target = chosen || sessions[0];
                diag(chosen
                  ? `boot: empty resume, staying on deliberate target: ${target.id}`
                  : `boot: no rendered session, picking most recent: ${target.id}`);
                // The fallback INHERITS the authority of the landing it
                // is completing. Staying on a deliberate ?chat= target
                // whose resume came back empty is still the user's
                // deep-link intent (#239 residual #225) and must not be
                // refused by the deep-link's own begin() a few lines up;
                // a bare most-recent guess is the app guessing, i.e.
                // 'fallback'. Either way the stillOurs check above has
                // already established that no user navigation is pending.
                const fallbackOrigin: switchCtl.NavOrigin =
                  chosen && urlChatId ? 'deep-link' : 'fallback';
                const fallbackTok = switchCtl.begin(target.id, fallbackOrigin);
                if (!fallbackTok) {
                  diag(`boot: fallback to ${target.id} refused — user navigated first`);
                } else {
                  const result: any = await resumeWithRetry(target.id);
                  replaySessionMessages(
                    fallbackTok,
                    result.messages || [],
                    { firstId: result.firstId ?? null, hasMore: !!result.hasMore },
                    undefined,
                    result.inflight,
                  );
                  switchCtl.clearOptimisticIfCurrent(fallbackTok);
                }
              }
            } catch (e: any) {
              diag(`boot: most-recent fallback failed: ${e.message}`);
            }
          }
        } else if (!backend.capabilities().sessionBrowsing) {
          await backfillHistory();
        }
        bootMark('resume/replay done');
        await memoOutbox.flushOutbox();
        // Offline-first: re-POST sends queued while the link was down.
        // Fire-and-forget — the flush marks its own failures.
        void flushQueuedSends();
        if (settings.refreshModels) settings.refreshModels().catch(() => {});
        // Eager schema fetch so consumers depending on agent settings
        // (currently the composer attach-button vision-gate) have data
        // from page load — without this, agentSettings.getCurrentValue
        // ('model') returns undefined until the user opens the Settings
        // panel, leaving image-upload UI greyed even on vision-capable
        // models. Fires the agent-schema-loaded event the gate listens
        // for. Errors silently — the existing on-panel-open path still
        // re-tries.
        agentSettingsMod.load().catch(() => {});
        // Refresh the slash-command catalog from the agent. Cheap
        // (one ~50-row JSON), fires on every (re)connect so plugin-
        // installed commands and registry updates land without a page
        // reload. No-op silently if the agent doesn't implement
        // /v1/commands.
        slashCommands.refresh().catch(() => {});
      } else {
        // The banner's words (spec A2): say what is wrong and that it is
        // being handled, not which internal component dropped.
        status.setStatus('Connection lost — reconnecting…', 'live');
        status.setConnectionLost(true);
      }
    },
    onDelta: handlers.handleReplyDelta,
    // Each of these also stamps the chat's activity locally so its sidebar
    // row moves up at once (sessionDrawer "Local activity overlay") — live
    // events only: a replayed one is history, and an interim send is a
    // progress note, not the reply.
    onFinal: (e: any) => { if (!e?.isReplay && !e?.interim) sessionDrawer.noteLocalActivity(e?.conversation); return handlers.handleReplyFinal(e); },
    onToolEvent: handlers.handleToolEvent,
    onActivity: handlers.handleActivity,
    onNotification: (e: any) => { if (!e?.isReplay) sessionDrawer.noteLocalActivity(e?.chatId); return handleNotification(e); },
    onUserMessage: (e: any) => { if (!e?.isReplay) sessionDrawer.noteLocalActivity(e?.conversation); return handleUserMessage(e); },
    onSessionChanged: () => {
      // Adapter has already updated its local state (IDB title etc).
      // Re-render the drawer so the new title surfaces immediately
      // — without this the user only sees it on next list poll.
      // Coalesced: a turn can fire multiple session_changed envelopes
      // and each individually-rendered drawer is wasted work + flicker.
      sessionDrawer.scheduleRefresh();
    },
    // Crack A: tool envelopes go straight into the store. The
    // projection + reconciler decide where the activity row lands —
    // anchored to the in-flight turn's user_message id. Settings
    // (agentActivity off/summary/full) read by the reconciler at
    // each render.
    onToolCall: (e) => {
      if (!e?.conversation) return;
      transcriptStore.appendInflight(e.conversation, {
        type: 'tool_call', chat_id: e.conversation,
        call_id: e.callId, tool_name: e.toolName,
        args: e.args, started_at: e.startedAt,
      });
    },
    onToolResult: (e) => {
      if (!e?.conversation) return;
      transcriptStore.appendInflight(e.conversation, {
        type: 'tool_result', chat_id: e.conversation,
        call_id: e.callId, tool_name: e.toolName,
        result: e.result, duration_ms: e.durationMs,
      });
    },
    // Adapter-driven reconcile: proxy client fires this when its
    // persistent SSE channel has been down long enough that the
    // server's replay ring may have rolled over. Re-render the active
    // chat from the freshly-fetched transcript via the same path the
    // drawer-click resume uses (clear + replay) — clearing also
    // sidesteps live-vs-history dedupe, since any half-rendered bubble
    // is wiped before the new transcript paints.
    onResume: (e: any) => {
      if (!e?.conversation) return;
      // Epoch guard: this is a BACKGROUND reconcile of a chat whose SSE
      // channel was down. If focus has since moved to another chat (or a
      // switch is in flight), painting e.conversation's transcript would
      // clobber what's now on screen. replaySessionMessages would also
      // commit setViewed(e.conversation), hijacking the view. Only
      // reconcile while the user is still looking at this chat.
      if (switchCtl.focusedId() !== e.conversation) return;
      const messages = Array.isArray(e.messages) ? e.messages : [];
      const pagination = {
        firstId: e.firstId ?? null,
        hasMore: !!e.hasMore,
        // Authoritative live-turn flag from the reconcile fetch — this is
        // the path that runs after a reconnect, exactly when a dead
        // turn's dots need clearing (2026-09-15).
        ...(typeof e.turnActive === 'boolean' ? { turnActive: e.turnActive } : {}),
      };
      // View token, not a switch: this repaints the chat already on
      // screen and must lose to any user navigation that lands between
      // here and the paint (replaySessionMessages re-checks).
      replaySessionMessages(switchCtl.viewTokenFor(e.conversation), messages, pagination, undefined, undefined, { preserveScrollIfLive: true });
    },
    // Adapter-relayed new-session announcement. The legacy gateway adapter
    // surfaces these from the proxy's drawer-events SSE; other adapters
    // leave the callback unfired and the drawer waits for the next list
    // poll to pick up new sessions. The drawer paints a synthetic
    // "pending" row so the just-created chat is visible in the list
    // before listSessions catches up.
    onSessionStarted: (e: any) => sessionDrawer.handleSessionAnnounced(e),
  });
  // Show/hide the sessions section inside the sidebar based on the
  // active backend's capabilities (sidebar itself is always visible).
  sessionDrawer.applyCapabilities();

  // Crack A: no more showThinking() — the projection emits an
  // activity row the moment the first tool_call envelope lands, and
  // a streaming assistant bubble on the first reply_delta. The user
  // sees their pending bubble until the agent acks; the gap is small.
  // Turn boundaries are projection-driven (activity row key derives
  // from the user_message id), so no explicit freeze call either.

  // Any user-initiated send is also a signal that the network is
  // responsive — take that opportunity to retry queued audio blobs
  // stuck in the outbox. Triggered the right fix for the case where
  // /transcribe fails on mobile mid-memo, gateway stays connected, and
  // without this the queue just sits (reconnect-only retries don't
  // fire when the WS never dropped). Mutex in queue.flush keeps this
  // idempotent if two triggers overlap.
  backend.onSend(() => { memoOutbox.flushOutbox().catch(() => {}); });

  // Hide settings rows whose feature isn't supported by the active backend.
  // E.g. openai-compat doesn't expose a model catalog → hide the model row.
  const caps = backend.capabilities();
  if (!caps.models) {
    const rowModel = document.getElementById('row-model');
    if (rowModel) rowModel.style.display = 'none';
  }

  // ── WebRTC controls ───────────────────────────────────────────────────
  // The TTS-reply preference (settings.tts) lives as a toggle in the
  // mic-mode menu — see flipMicSetting('tts') below. The unified
  // composer mic owns the call open/close lifecycle; controls.ts
  // exports toggleCall / openCall / closeIfOpen for the dispatcher
  // to invoke.
  let liveCall = false;
  webrtcControls.init({
    getSessionId: () => {
      // #2/#3 diag: when this resolves null on a cold-boot-straight-to-call,
      // the offer ships conv_name=null → bridge mints its own id → reply
      // lands as a notification, not the transcript. Log which component
      // is missing so the device log shows whether viewedId() simply hadn't
      // committed yet. Correlate with [rtc-diag] + [reply-diag].
      const vid = switchCtl.viewedId();
      const cur = backend.getCurrentSessionId?.() || null;
      const resolved = vid || cur || null;
      diag('[rtc-diag] getSessionId resolved=', resolved ?? '∅',
        'viewedId=', vid ?? '∅', 'getCurrentSessionId=', cur ?? '∅',
        'focusedId=', switchCtl.focusedId() ?? '∅');
      return resolved;
    },
    onStatus: (msg, kind) => status.setStatus(msg, kind ?? null),
    // Wake-lock follows call lifecycle — connected/closing/failed/idle
    // transitions all need re-evaluation. evaluateWakeLock is idempotent.
    onCallStateChange: (state, mode) => {
      liveCall = mode === 'live' && !['closing', 'idle', 'failed'].includes(state);
      syncVoiceButtonVisuals();
      evaluateWakeLock();
      // A new call attempt supersedes a stale "Call dropped" banner.
      if (state === 'requesting-mic' || state === 'connecting' || state === 'connected') {
        hideCallDroppedBanner();
      }
    },
    // Network dropped a connected call (not a user hangup) — show a
    // distinct banner with one-tap reconnect. See showCallDroppedBanner.
    onCallDropped: (reason) => showCallDroppedBanner(reason),
    // Dictation opens the WebRTC peer from btn-mic; recovery visuals
    // (pulsing-amber reconnecting) belong on the mic then, not btn-call.
    // Same discriminator syncCallButtonVisual uses for .active.
    isMicOwnedCall: () => dictateActive,
    // Ending a call must never destroy buffered speech (field bug
    // 2026-08-30). Fires on every terminal state, before the dictation
    // machine is reset; drains anything un-sent into the composer draft
    // of the chat the utterance was spoken into. Lazy closure — same
    // pattern as isMicOwnedCall above, only ever invoked post-boot.
    onRescueBufferedSpeech: (reason) => rescueBufferedSpeech(reason),
  });

  // ── Call-dropped banner ───────────────────────────────────────────────
  // Raised by onCallDropped above when the network tears down a connected
  // call. Reconnect reopens a call on the current chat (toggleCall, since
  // the dropped call is already closed by the time we're here); dismiss
  // just hides it. The banner self-hides whenever a new call starts so a
  // stale "dropped" message can't linger over a live call.
  const callDroppedBanner = document.getElementById('call-dropped-banner');
  function showCallDroppedBanner(reason: string) {
    if (!callDroppedBanner) return;
    log('[call-dropped-banner] show, reason=', reason);
    callDroppedBanner.hidden = false;
  }
  function hideCallDroppedBanner() {
    if (callDroppedBanner) callDroppedBanner.hidden = true;
  }
  document.getElementById('call-dropped-reconnect')?.addEventListener('click', () => {
    if (refuseDuringMeeting()) return;
    hideCallDroppedBanner();
    void webrtcControls.toggleCall();
  });
  document.getElementById('call-dropped-dismiss')?.addEventListener('click', hideCallDroppedBanner);

  // Tell proxyClient to KEEP the SSE channel open while a WebRTC call
  // is active, even when the tab goes hidden. The long-lived SSE
  // connection is what tells iOS "this tab is doing real work, don't
  // suspend its JS" — without it, the WebRTC peer's ICE consent
  // freshness pings stop firing in background and the call drops after
  // ~5 minutes. Regression: locked-screen call survived
  // ~6 minutes, then died; relay log showed `visibilitychange hidden
  // → close stream channel` immediately after the lock, followed by
  // `[webrtc] data channel close` six minutes later. The keepalive
  // is bounded to call duration, so battery cost is limited to active
  // calls which are already power-on by nature.
  setProxyStayAliveHint(() => webrtcControls.isOpen() || webrtcControls.isReconnecting());

  // WebRTC data-channel events: parallel text path that surfaces
  // user-speech transcripts and assistant reply deltas as the call
  // proceeds.
  //
  // User finals are NOT immediately rendered as bubbles any more — the
  // bridge sends every is_final, but the PWA owns the dispatch trigger
  // (silence timer + commit-phrase) via webrtcDictation. The user
  // bubble renders once per dispatch (one utterance = one bubble), set
  // up below via setUserBubbleHandler.

  // Streaming user bubble for live dictation. Pending send is added
  // on first interim, text updated as interims/finals arrive, cleared
  // by the server's user_message echo (or the reset handler if the
  // call closes mid-utterance). Pre-minted userMessageId rides
  // through the dispatch envelope so the server's echo dedups against
  // the same key.
  let dcUserMessageId: string | null = null;
  let dcUserBufferedFinals = '';
  // The chat the CURRENT utterance is addressed to, captured when its
  // bubble id is minted. Everything about this utterance (its pending
  // bubble, and — since 2026-08-30 — its rescue into a composer draft)
  // must go here, not to whatever chat happens to be on screen when the
  // network finally gives up. Same "addressed, not pointed" rule as
  // sends (hardening invariant #3); the pre-existing reset handler read
  // currentChatId() and would have orphaned a bubble on a mid-call
  // chat switch.
  let dcUserChatId: string | null = null;
  // The trailing INTERIM (not yet is_final) segment the streaming user
  // bubble is showing. The dictation buffer only ever sees is_finals,
  // so without this the rescue loses the last half-sentence — which is
  // exactly the "dropped mid-sentence" half of the complaint. Cleared
  // when the segment's final lands (the final supersedes it) and on
  // dispatch.
  let dcUserLastInterim = '';
  // (messageId, chatId) of the LAST utterance handed to the bridge.
  // Only read by the dispatch-failed rescue, which runs after the bubble
  // handler has already cleared the live per-utterance state.
  let lastDispatchedBubble: { id: string; chatId: string | null } | null = null;
  // Per-window tally of what the half-duplex gate did to user
  // transcripts. Regression: without this, the client discarded delivered transcripts and "the bridge sent nothing"
  // produce byte-identical client logs. Flushed as ONE line when the
  // pipe reopens.
  //
  // Two windows, two OUTCOMES since 2026-08-28:
  //   window* — the reply window (agent genuinely speaking): DROPPED,
  //             same as ever.
  //   drain*  — the post-barge speaker-drain grace: DELIVERED. The
  //             bridge's own gate now covers the speaker tail
  //             (tts_bridge.HALT_TAIL_GRACE_S), so anything arriving
  //             here is real user speech. The counter stays because it
  //             is the line that caught the bug — a non-zero drain
  //             count used to mean "his words were eaten"; now it means
  //             "his words made it", and a REGRESSION would show up as
  //             the wording flipping back.
  const dcGateDrops = {
    windowInterims: 0, windowFinals: 0, drainInterims: 0, drainFinals: 0,
  };
  function logGateDropsIfAny(where: string): void {
    const { windowInterims, windowFinals, drainInterims, drainFinals } = dcGateDrops;
    if (windowInterims + windowFinals + drainInterims + drainFinals === 0) return;
    log(`[dictation] gate reopened (${where}) — dropped during TTS window: `
      + `${windowInterims} interim/${windowFinals} final; `
      + `delivered during barge drain: ${drainInterims} interim/${drainFinals} final`
      + (windowFinals > 0 ? ' — FINALS WERE DROPPED (real speech may be lost)' : ''));
    dcGateDrops.windowInterims = 0; dcGateDrops.windowFinals = 0;
    dcGateDrops.drainInterims = 0; dcGateDrops.drainFinals = 0;
  }
  function currentChatId(): string | null {
    // switchController is THE source of truth for "which conversation am
    // I in" (UX_DETERMINISM_PLAN §6 rule 2). focusedId() flips
    // synchronously at the row click, so even a send committed in the
    // click's own task reads the chat the user is looking at — the
    // same-tick variant of the /approve-into-wrong-session class, pinned
    // by send-during-switch variant 2.
    //
    // getCurrentSessionId() is no longer a competing pointer: as of the
    // pointer-retirement change it is a memo of the IDB active-
    // conversation row that resumeSession() cannot re-aim under the user
    // (proxyClient.ts). It answers only the pre-view cases — a fresh boot
    // before any switch commits, or a stub backend with no session
    // browsing at all.
    return switchCtl.focusedId() ?? backend.getCurrentSessionId?.() ?? null;
  }
  /** Resolve the chatId for a fresh send. On a fresh PWA the user's
   *  first action (typed send, voice send, slash command) lands BEFORE
   *  backend.newSession has been called — `currentChatId()` returns
   *  null and the optimistic-bubble path can't route. Pre-mint a chat
   *  via backend.newSession's synchronous prefix (it sets the adapter's
   *  lastActiveChatId memo via mintChatId before its first await), then
   *  read it straight back. This is the ONE getCurrentSessionId() call
   *  that is about the pointer rather than the view, and it is
   *  deliberate: the mint has no view yet, and reading it back is how we
   *  learn the id newSession() chose. Also pins sessionDrawer + chat to
   *  the new id so subsequent envelopes route correctly. */
  function resolveOrMintSendChatId(): string | null {
    const existing = currentChatId();
    if (existing) return existing;
    void backend.newSession?.();
    const fresh = backend.getCurrentSessionId?.() ?? null;
    if (fresh) {
      sessionDrawer.setViewed(fresh);
      chat.trackViewedSession(fresh);
    }
    return fresh;
  }

  function ensureUserBubble(initial: string): void {
    const chatId = currentChatId();
    if (!dcUserMessageId) {
      dcUserMessageId = `umsg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      dcUserChatId = chatId;
      if (chatId) {
        transcriptStore.addPendingSend(chatId, {
          messageId: dcUserMessageId, text: initial, source: 'voice', sentAt: Date.now(),
        });
      }
      return;
    }
    // Heal a swept pendingSend. handleReplyFinal defensively clears ALL
    // pendingSends for the chat on reply_final ("whole turn ack'd") —
    // but an utterance the user is STILL speaking when a reply lands
    // keeps its dcUserMessageId here while its pendingSend is gone, so
    // every subsequent interim updated a nonexistent row and the live
    // caption went invisible for the rest of the utterance (field
    // 2026-08-27: streaming captions never rendered all ride). Re-add
    // under the same id so the echo still dedups.
    if (chatId) {
      const st = transcriptStore.getState(chatId);
      if (!st.pendingSends.find(p => p.messageId === dcUserMessageId)) {
        transcriptStore.addPendingSend(chatId, {
          messageId: dcUserMessageId, text: initial, source: 'voice', sentAt: Date.now(),
        });
      }
    }
  }
  function setUserBubbleText(text: string): void {
    if (!dcUserMessageId) return;
    const chatId = currentChatId();
    if (chatId) transcriptStore.updatePendingSend(chatId, dcUserMessageId, text);
  }
  function getOrMintUserMessageId(): string {
    if (!dcUserMessageId) {
      dcUserMessageId = `umsg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      dcUserChatId = currentChatId();
    }
    return dcUserMessageId;
  }
  /** Tear down the streaming ("phantom") user bubble for the in-flight
   *  utterance and forget the per-utterance state. Addressed to
   *  dcUserChatId, so a mid-call chat switch can't leave the bubble
   *  stranded in a chat we no longer point at. */
  function clearStreamingUserBubble(): void {
    if (dcUserMessageId) {
      const chatId = dcUserChatId ?? currentChatId();
      if (chatId) transcriptStore.clearPendingSend(chatId, dcUserMessageId);
    }
    dcUserMessageId = null;
    dcUserChatId = null;
    dcUserBufferedFinals = '';
    dcUserLastInterim = '';
  }
  /** Everything the user has SPOKEN but the client has not SENT:
   *  the dictation machine's finalised segments plus the trailing
   *  interim. Draining is what keeps the rescue idempotent and
   *  double-send-proof — dispatchNow() empties the dictation buffer
   *  before it writes to the bridge, and the bubble handler below
   *  clears the interim on the same edge, so an utterance that went out
   *  normally leaves nothing here to rescue. */
  function drainUnsentSpeech(): string {
    const buffered = webrtcDictation.takeBufferedText();
    const interim = dcUserLastInterim.trim();
    dcUserLastInterim = '';
    if (!interim) return buffered;
    if (!buffered) return interim;
    // Interims are per-SEGMENT partials; earlier segments are already in
    // the buffer as finals, so this is an append. The endsWith guard is
    // defensive against an engine that re-sends a segment it already
    // finalised (would otherwise duplicate the tail).
    if (buffered.endsWith(interim)) return buffered;
    return `${buffered} ${interim}`;
  }
  /** Park rescued speech in the composer of the chat it was spoken
   *  into, durably (IDB-backed drafts), and tell the user it happened.
   *  Never sends: a rescue is text the user did NOT commit, so it lands
   *  for review — same rule the cross-chat listen-turn recovery
   *  already follows. */
  function rescueSpokenText(text: string, reason: string, addressedTo: string | null): void {
    const trimmed = (text || '').trim();
    if (!trimmed) return;
    const chatId = addressedTo ?? currentChatId();
    log(`[voice-rescue] reason=${reason} chars=${trimmed.length} chat=${chatId ?? '∅'}`);
    if (!chatId) {
      // No chat to address (shouldn't happen — a call always has one) —
      // still better to show the text than to eat it.
      const ta = document.getElementById('composer-input') as HTMLTextAreaElement | null;
      if (ta) {
        ta.value = ta.value.trim() ? `${ta.value.replace(/\s+$/, '')}\n\n${trimmed}` : trimmed;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
      // No toast when the text lands in the composer he is looking at:
      // the text appearing IS the notification, and the banner sat over
      // the composer it was pointing at.
      return;
    }
    const visible = composerDrafts.appendDraft(chatId, trimmed);
    // A toast survives ONLY for the invisible case: the rescue landed in
    // a DIFFERENT chat's draft, so there is nothing on screen to notice.
    // Silence there would be the old bug wearing a smile.
    if (!visible) {
      const lead = reason === 'dispatch-failed' ? "Couldn't send" : 'Call ended';
      toast(`${lead} — saved what you said as a draft in that chat`);
    }
  }
  /** Terminal-call rescue. Wired to webrtcControls.onRescueBufferedSpeech
   *  and run before dictation.reset() on every path that ends a call.
   *  Regression: reconnect gave up during signal loss and
   *  several minutes of dictation were deleted with no trace. */
  function rescueBufferedSpeech(reason: string): void {
    const text = drainUnsentSpeech();
    const addressedTo = dcUserChatId ?? currentChatId();
    // Always clear the phantom bubble, even with nothing to rescue — a
    // rescued utterance must not ALSO leave a dangling streaming bubble
    // in the transcript.
    clearStreamingUserBubble();
    if (!text) return;
    rescueSpokenText(text, reason, addressedTo);
  }
  webrtcDictation.setOnResetHandler(() => {
    // Call closed mid-utterance — drop the in-flight pending send if
    // it never made it through dispatch. The TEXT is not lost here:
    // controls.ts drains it into the composer (rescueBufferedSpeech)
    // immediately before invoking reset().
    clearStreamingUserBubble();
    dcGateDrops.windowInterims = 0; dcGateDrops.windowFinals = 0;
    dcGateDrops.drainInterims = 0; dcGateDrops.drainFinals = 0;
  });
  // A dispatch the bridge refused (dead channel) used to vanish: the
  // buffer was already empty and a pending bubble was already on
  // screen. Clean the bubble up and route the text to the composer.
  webrtcDictation.setDispatchFailedHandler((text) => {
    const chatId = lastDispatchedBubble?.chatId ?? null;
    if (chatId && lastDispatchedBubble?.id) {
      transcriptStore.clearPendingSend(chatId, lastDispatchedBubble.id);
    }
    lastDispatchedBubble = null;
    clearStreamingUserBubble();
    rescueSpokenText(text, 'dispatch-failed', chatId);
  });
  webrtcDictation.setUserBubbleHandler((text) => {
    // Dispatch fired — pendingSend gets the final text; the server's
    // user_message echo will clear it shortly. If we never rendered
    // an interim (e.g. silence-commit on empty utterance), mint a
    // pendingSend here so the bubble exists at all.
    const id = getOrMintUserMessageId();
    const chatId = currentChatId();
    if (chatId) {
      const state = transcriptStore.getState(chatId);
      if (state.pendingSends.find(p => p.messageId === id)) {
        transcriptStore.updatePendingSend(chatId, id, text);
      } else {
        transcriptStore.addPendingSend(chatId, {
          messageId: id, text, source: 'voice', sentAt: Date.now(),
        });
      }
    }
    // Remember what this dispatch claimed so the dispatch-FAILED hook
    // (fired microseconds later, after dcUserMessageId is nulled) can
    // still take the phantom bubble back down.
    lastDispatchedBubble = { id, chatId };
    dcUserMessageId = null;
    dcUserChatId = null;
    dcUserBufferedFinals = '';
    // The utterance left the client: its interim is spoken-for. Not
    // clearing this is how the same half-sentence would be both sent
    // AND rescued into the composer on the next call teardown.
    dcUserLastInterim = '';
  });
  webrtcDictation.setUserMessageIdProvider(getOrMintUserMessageId);
  webrtcConnection.setDataChannelListener((ev) => {
    if (ev.type === voiceType.listening) {
      // Bridge announced "STT pipe is hot" — fires at call-start AND
      // after every TTS-end transition (i.e. it's the user's turn
      // again in a multi-turn call). Plays the soft two-tone "your
      // turn" cue. Single source of truth: don't fire this anywhere
      // else on the client.
      log('[bubble-diag] listening envelope received from bridge');
      // The call is only USABLE at the first `listening` — that is the
      // moment he is waiting for, not connectionstate=connected. One
      // breakdown line per open; no-op on later rounds' listening.
      webrtcConnection.logOpenTiming('first-listening');
      try { playFeedback('listening'); } catch { /* ignore */ }
      // Authoritative "TTS audio done" signal — flips the realtime
      // BargeWindow's playback gate off. Without this the gate was
      // tied to suppress.isSuppressing() (a SHORT transcript-grace
      // window) and the detector stopped running while TTS was still
      // playing through the speaker — barge couldn't fire past the
      // first 1.2s of any reply (v0.381 field-test regression).
      webrtcSuppress.onListening();
      // Flush the gate-drop tally now if the gate actually opened (a
      // listening landing inside the barge-drain grace leaves it shut;
      // the tally then flushes on the first post-drain user event).
      if (!webrtcSuppress.isTtsPlaying()) logGateDropsIfAny('listening');
      // Field-bug 2026-08-26 diagnostics: snapshot pc/ICE/DC/sender-track
      // state and sample outbound RTP bytesSent over the next 5s, so a
      // "bridge says listening but my speech goes nowhere" report is
      // answerable from the client log alone (2 bounded lines per turn).
      try { webrtcConnection.logListeningTransport(); } catch { /* diag only */ }
      // Visual pulse — adds the .listening class to the mic button so
      // the user can distinguish "we got your touch" (red filled, no
      // pulse) from "actually listening" (red filled + pulse). The
      // class clears with .active on stopVoice.
      const btn = document.getElementById('btn-mic');
      if (btn) btn.classList.add('listening');
      return;
    }
    if (ev.type === voiceType.state) {
      // Live voice: where the session with the model server stands.
      // `ready` needs no words (the listening cue plays); the rest do.
      log('[live] state', ev.state, ev.detail || '');
      if (ev.state !== 'ready' && ev.state !== 'error') liveHandovers = newHandoverCueState();
      if (ev.state === 'reconnecting') status.setStatus('Reconnecting to the agent…', 'live');
      else if (ev.state === 'failed' || ev.state === 'ended') {
        // Terminal: the bridge will not reconnect (server gone or busy
        // for good, or it closed the session — idle, time limit). Hang
        // up so the mic and camera stop with it (duplex #10), THEN say
        // why: the close's own idle status would wipe the reason.
        const why = callStyle.liveEndMessage(ev.state, ev.detail);
        void webrtcControls.closeIfOpen(`live-${ev.state}`).finally(() => status.setStatus(why, ev.state === 'ended' ? null : 'err'));
      }
      else if (ev.state === 'error') status.setStatus(`Live voice: ${ev.detail || 'error'}`, 'err');
      else if (ev.state === 'ready') status.setStatus('On call · realtime', 'ok');
      return;
    }
    if (ev.type === voiceType.delegation) {
      handoverCue(ev, liveHandovers, true);
      if (ev.state === 'answering') return;   // the answer is about to be heard: a cue, not a status
      if (ev.state === 'failed') status.setStatus(`The agent did not answer: ${ev.detail || 'unknown reason'}`, 'err');
      // Still asking while another hand-over is out (a steer restart starts before the old one is cancelled).
      else if (delegationsOpen(liveHandovers) > 0) status.setStatus('Asking the agent…', 'live');
      else status.setStatus('On call · realtime', 'ok');
      return;
    }
    if (ev.type !== 'transcript' || typeof ev.text !== 'string') return;
    if (ev.role === 'assistant') {
      // Talk-mode suppression arming rides the DATA CHANNEL, not the SSE
      // reply stream. The bridge forwards every
      // assistant delta it TTSes over this ordered channel, and its
      // `listening` envelope is guaranteed to arrive AFTER the last
      // delta of the last TTS round — so a ttsPlaying armed here always
      // has its clear coming. SSE deltas, by contrast, can land after
      // `listening` (stall-flush on wake, ring replay on reconnect) and
      // used to re-arm ttsPlaying forever, silently dropping every
      // subsequent user transcript below. Rendering still ignores these
      // envelopes — the SSE handleReplyDelta/Final path stays the single
      // render origin.
      if (ev.is_final) webrtcSuppress.onAssistantFinal({ viaDataChannel: true });
      else webrtcSuppress.onAssistantDelta({ viaDataChannel: true });
      return;
    }
    if (ev.role === 'user') {
      // Half-duplex: while the agent is speaking, the speaker-to-mic
      // path re-captures TTS output as STT input. Drop user transcripts
      // for the entire TTS audio playback window — `isTtsPlaying()`
      // is the authoritative "TTS audio not yet done" signal (set on
      // assistant_delta, cleared on bridge `listening` envelope).
      // `isSuppressing()` was the old gate but only covered the
      // text-final + 1.2s grace window — TTS audio plays for many
      // more seconds, so the post-grace window leaked TTS bleed-through
      // back as fake user transcripts (the "1 2 3 4 5 6 7 8 9 zero"
      // feedback loop on slow-terminating TTS). Use ttsPlaying
      // for full playback coverage; client-side BargeWindow handles
      // the legitimate barge case independently.
      //
      // Diagnostics: these drops were INVISIBLE — a
      // reply window that eats a final of real pre-reply speech and a
      // wedged round that receives nothing look identical in the log.
      // Count what the gate drops, attributed to the reply window vs
      // the post-barge drain, and emit ONE line when the pipe reopens.
      //
      // 2026-08-28: the post-barge DRAIN no longer drops anything. Echo
      // suppression moved to where the audio is — the bridge now holds
      // its own mic→Deepgram gate shut for the post-halt speaker tail
      // (tts_bridge.HALT_TAIL_GRACE_S), so the drained TTS never reaches
      // STT and cannot become a transcript in the first place. Any user
      // transcript that arrives after a barge is therefore genuine
      // speech BY CONSTRUCTION, and dropping it only loses the user's
      // words. A previous version dropped the first post-barge
      // interim AND final ("during barge drain: 1 interim/1 final")
      // while the bridge journal showed it had delivered them
      // (`first post-TTS transcript (round=2 final=False len=11)`).
      // The REPLY-window gate below is untouched — while the agent is
      // actually speaking the bridge's gate and this one agree, and
      // this one still catches anything that slips the seam.
      if (webrtcSuppress.isTtsPlaying()) {
        if (!webrtcSuppress.isBargeDrainActive()) {
          if (ev.is_final) dcGateDrops.windowFinals++; else dcGateDrops.windowInterims++;
          return;
        }
        // Post-barge drain: count what we let through (so the tally
        // line still says what happened in the window that used to eat
        // it) and fall through to normal handling.
        if (ev.is_final) dcGateDrops.drainFinals++; else dcGateDrops.drainInterims++;
      } else {
        logGateDropsIfAny('gate-open');
      }
      // Deepgram's UtteranceEnd arrives as an EMPTY final (the bridge
      // forwards empty finals since 9eb5a88 for dictate.ts's caret
      // re-anchor; the dictate listener is a different consumer). In
      // talk mode it carries nothing: pre-fix the final branch below
      // minted a pendingSend for it via ensureUserBubble(''), leaving
      // an EMPTY user bubble after every dispatch — which in turn
      // baited the projection's thinking placeholder into rendering an
      // empty ATLAS bubble under it (the two ghost bubbles of the
      // regression). It has no dictation effect either
      // (handleUserFinal no-ops on empty). Ignore it entirely.
      if (typeof ev.text !== 'string' || !ev.text.trim()) return;
      if (!ev.is_final) {
        // Interim: upsert the streaming user bubble. Display = previously
        // is_finalized segments for this utterance + current interim.
        const display = (dcUserBufferedFinals + ' ' + ev.text).trim();
        if (!display) return;
        // Keep the raw partial so a call that dies before this segment
        // is finalised can still rescue the half-sentence (2026-08-30).
        dcUserLastInterim = ev.text;
        ensureUserBubble(display);
        setUserBubbleText(display);
        // Speech continuing inside a sendword candidate's confirm window
        // cancels it (mid-sentence "over", Regression).
        webrtcDictation.handleUserInterim(ev.text);
        return;
      }
      // Final segment: append to our buffered-finals copy, update the
      // bubble to reflect the locked-in text, then feed the dictation
      // state machine so it can buffer for dispatch (silence/commit).
      dcUserBufferedFinals = (dcUserBufferedFinals + ' ' + ev.text).trim();
      // The final SUPERSEDES the segment's interim (and is what goes
      // into the dictation buffer), so the rescue must not also carry
      // the partial or the tail would be duplicated.
      dcUserLastInterim = '';
      ensureUserBubble(dcUserBufferedFinals);
      setUserBubbleText(dcUserBufferedFinals);
      webrtcDictation.handleUserFinal(ev.text);
      return;
    }
    // Assistant transcript RENDERING happens on the SSE handleReplyDelta /
    // handleReplyFinal path (single render origin); the bridge's
    // ev.role === 'assistant' duplicates only drive suppression arming
    // (handled above) and are otherwise ignored.
  });

  // Populate the mic picker once on boot. It needs prior getUserMedia
  // permission for labels to surface — until permission is granted, the
  // dropdown shows generic "Mic <id>" entries. Subsequent WebRTC calls
  // will get full labels on the next render.
  populateMicPicker().catch(() => {});

  // releaseCaptureIfActive (release-all coordinator) is now provided by the
  // voice controller, created below once composerSend + the mode start/stop
  // fns exist; it's assigned to the module-level handle there.

  // ── Composer ────────────────────────────────────────────────────────────
  const composerInput = document.getElementById('composer-input') as HTMLTextAreaElement;
  const composerSend = document.getElementById('composer-send') as HTMLButtonElement;

  // Per-chat drafts: keystrokes save to the chat the text is BOUND to;
  // the view-commit seam (sessionDrawer.applyViewChangedEffects) swaps
  // drafts on switch. onRestored re-runs the chrome a real keystroke
  // would have (autoResize/updateSendButtonState are hoisted function
  // declarations — defined below, callable from this callback).
  // (init call is below the clear/restore wiring, so those buttons are
  // already looked up when the first onComposerState fires.)

  // ── Composer clear (✕) + restore (↩) ────────────────────────────────
  // Regression: a discreet close control that shows only when the
  // composer has content and clears it, plus a restore icon that shows
  // only while the cleared text can be put back. This is the discard
  // gesture for dictation the call-end rescue parks here — the reason
  // it is safe next to the call button is that the undo is real
  // (per-chat, persisted next to the draft, no expiry — see the
  // lifetime note in composerDrafts.ts), not a countdown toast.
  const composerClearBtn = document.getElementById('composer-clear') as HTMLButtonElement | null;
  const composerRestoreBtn = document.getElementById('composer-restore') as HTMLButtonElement | null;
  composerClearBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    if (composerDrafts.clearWithUndo()) log('[composer] cleared (undoable)');
  });
  composerRestoreBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    if (composerDrafts.restoreCleared()) log('[composer] restored cleared text');
  });

  composerDrafts.init({
    textarea: composerInput,
    onTray: attachments.restore,
    onRestored: () => { autoResize(); updateSendButtonState(); },
    onComposerState: () => syncComposerEditButtons(),
  });
  // The dictation binding needs two things this app knows and it
  // shouldn't: the pre-view chat-id fallback (so capture and routing
  // agree about "the current chat" even before a view has committed) and
  // a chat title for the "landed out of sight" toast. Injected rather
  // than imported so dictationBinding stays a leaf the audio modules can
  // pull in without dragging the adapter and the sidebar behind it.
  dictationBinding.init({
    fallbackChatId: () => backend.getCurrentSessionId?.() ?? null,
    titleFor: (id) => sessionDrawer.getTitleForChat?.(id) ?? null,
  });
  void composerDrafts.hydrateDrafts();
  // Cross-device drafts (2026-11-03): pulls after the IDB hydrate, pushes
  // on local edits, follows drafts_changed envelopes.
  initDraftSync();
  syncComposerEditButtons();

  // Agent-question pop-up (unified elicitation): approval answers ride
  // the normal ADDRESSED send path — same invariant-#3 plumbing as any
  // composer send, into the question's own chat.
  questionPopup.init({
    sendCommand: (text: string, chatId: string) => {
      const userMessageId = `umsg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      try { backend.sendMessage(text, { userMessageId, chatId }); }
      catch (e: any) { diag(`question-popup send failed: ${e?.message || e}`); }
    },
  });

  // Keyboard-driven transcript highlight mode (Slack-style):
  //   Empty composer + ↑ → highlight most recent bubble; ↑/↓
  //   navigates; ↓ past most recent returns to composer; p pins;
  //   c copies; Esc exits. See transcriptHighlight.ts header.
  initTranscriptHighlight({
    composer: composerInput,
    transcript: document.getElementById('transcript'),
  });
  // A tap/click in the transcript retires the "New" divider.
  {
    const tEl = document.getElementById('transcript');
    if (tEl) installUnreadDividerRetire(tEl, () => backend.getCurrentSessionId?.() || null);
    // Images and image links open in the in-app viewer, not a new window.
    if (tEl) installImageViewer(tEl);
    installPhoneLinks(document);   // transcript + docs pane
  }

  /** Shared mount-site for the recorder bar (memo + turn-based both
   *  hide the composer-actions row and drop a recorder bar into the
   *  same physical spot). Returns the args every recorderBar.mount
   *  caller needs, plus a `restore()` that the caller invokes from
   *  every teardown path so the actions row reappears.
   *
   *  Returns null if the composer DOM isn't present (defensive — the
   *  caller can fall back to no-bar mode). */
  function enterComposerBarMount(): {
    container: HTMLElement;
    insertBefore: HTMLElement | null;
    hide: () => void;
    restore: () => void;
  } | null {
    const composerEl = composerInput?.closest('.composer') as HTMLElement | null;
    if (!composerEl) return null;
    const actionsEl = composerEl.querySelector('.composer-actions') as HTMLElement | null;
    // 2026-05-05: actions row no longer hidden synchronously here.
    // Caller invokes hide() AFTER the audio path has actually opened
    // (turnbased.start / memo.start succeeded). Reason: cold-start
    // capture.acquire awaits the iOS audio-session prime which can take
    // ~2s on first call. Hiding actions before the recorder bar mounts
    // left an empty composer for the duration — app looked stuck. Now
    // the actions row stays visible during the wait; the recorder bar
    // takes over once it mounts (briefly both are visible, acceptable).
    return {
      container: composerEl,
      insertBefore: actionsEl || composerSend,
      hide: () => { if (actionsEl) actionsEl.style.display = 'none'; },
      restore: () => { if (actionsEl) actionsEl.style.display = ''; },
    };
  }

  /** Auto-grow the composer textarea with content, capped at the CSS
   *  max-height (currently 40vh desktop / 30vh mobile — see app.css).
   *  Past the cap the textarea scrolls internally.
   *
   *  We read max-height from getComputedStyle each call so the JS cap
   *  stays in sync with CSS (no duplication of the 40vh/30vh constants).
   *  If max-height is `none` or unparseable we fall back to 40% of
   *  innerHeight, matching the desktop default.
   *
   *  Resize side-effect: growing the textarea shrinks transcript
   *  clientHeight. If the user was pinned to the live edge before the
   *  resize, re-pin afterwards so streaming content doesn't slide out of
   *  view as they type. */
  /** Hidden twin of the textarea for height measurement: same width, font
   *  and box metrics, absolutely positioned so its layout touches nothing
   *  on the page. Style copied once (and again when the composer's font or
   *  padding could have changed: settings re-apply). */
  let composerMirror: HTMLTextAreaElement | null = null;
  const MIRROR_PROPS = ['font', 'fontSize', 'fontFamily', 'fontWeight', 'lineHeight', 'letterSpacing', 'wordSpacing',
    'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight', 'borderTopWidth', 'borderBottomWidth',
    'borderLeftWidth', 'borderRightWidth', 'boxSizing', 'whiteSpace', 'wordBreak', 'overflowWrap', 'tabSize', 'textIndent'] as const;
  function syncComposerMirrorStyle(): void {
    if (!composerMirror) return;
    const cs = window.getComputedStyle(composerInput);
    for (const prop of MIRROR_PROPS) (composerMirror.style as any)[prop] = (cs as any)[prop];
  }
  function measureComposerContentHeight(): number {
    if (!composerMirror) {
      composerMirror = document.createElement('textarea');
      composerMirror.setAttribute('aria-hidden', 'true');
      composerMirror.tabIndex = -1;
      composerMirror.rows = 1;
      Object.assign(composerMirror.style, {
        position: 'absolute', top: '0', left: '-100000px', height: 'auto', minHeight: '0', maxHeight: 'none',
        overflow: 'hidden', resize: 'none', visibility: 'hidden', pointerEvents: 'none',
      } as Partial<CSSStyleDeclaration>);
      syncComposerMirrorStyle();
      document.body.appendChild(composerMirror);
      window.addEventListener('resize', syncComposerMirrorStyle);
    }
    composerMirror.style.width = `${composerInput.clientWidth}px`;
    composerMirror.value = composerInput.value;
    return composerMirror.scrollHeight;
  }
  /** The composer's CSS max-height in px. Read once and on window resize
   *  (it is vh-based), not per keystroke: getComputedStyle forces a style
   *  pass. */
  let composerCapPx: number | null = null;
  window.addEventListener('resize', () => { composerCapPx = null; });
  function composerCap(): number {
    if (composerCapPx === null) {
      const parsed = parseFloat(window.getComputedStyle(composerInput).maxHeight);
      composerCapPx = Number.isFinite(parsed) && parsed > 0 ? parsed : Math.round(window.innerHeight * 0.4);
    }
    return composerCapPx;
  }
  /** Tell the two things that sit just above the composer (the
   *  jump-to-latest button and the bottom edge loader, both
   *  `bottom: calc(var(--composer-height) + …)`) how tall it is — on THOSE
   *  ELEMENTS, never on :root.
   *
   *  Regression (perfWatch, a Mac): every Shift+Enter, paste and
   *  line-deleting Backspace cost 115–180 ms of forced style+layout, "lags
   *  almost a second" in a burst. The height used to be written to
   *  document.documentElement; a custom property on the root is inherited
   *  by every element, so each composer resize re-styled the whole
   *  document — 79,000 nodes in a five-hour-old tab with 922 rows — and
   *  with Chrome's accessibility mode on (assistive tools enable it) the
   *  accessibility tree was refreshed for all of it too (rig: 152 ms per
   *  new line at 400 rows with accessibility on, 7 ms off). Same lesson as
   *  feedback "root CSS var per frame": a root variable is a document-wide
   *  restyle. */
  function publishComposerHeight(px: number): void {
    const value = `${px}px`;
    for (const id of ['scroll-to-bottom', 'transcript-edge-loader']) {
      const el = document.getElementById(id);
      if (el && el.style.getPropertyValue('--composer-height') !== value) el.style.setProperty('--composer-height', value);
    }
  }
  /** One row by default (2026-12-16, as ChatGPT, Claude's app and the
   *  iPhone): an empty or one-line composer is a single row
   *  (+ · text · mic · call/send, `.composer.compact`). It becomes two rows
   *  (text full width above the buttons) once the text wraps at the
   *  one-row width or holds a newline, and stays two rows until it is
   *  emptied — no flip-flopping at the wrap point. Decided from the mirror
   *  height autoResize measures anyway; the class (and the mirror's style
   *  sync) changes only when the state does, so a keystroke within a line
   *  costs nothing extra. */
  const composerBox = composerInput.closest('.composer') as HTMLElement | null;
  let composerOneLinePx: number | null = null;
  window.addEventListener('resize', () => { composerOneLinePx = null; });
  /** One line of text in the textarea, in px: its line box plus its
   *  vertical padding, from the computed style (read once per row-layout
   *  change or resize) — no extra write to the mirror's value. */
  function composerOneLine(): number {
    if (composerOneLinePx === null) {
      const cs = window.getComputedStyle(composerInput);
      const fs = parseFloat(cs.fontSize) || 15;
      const lh = cs.lineHeight === 'normal' ? fs * 1.2 : (parseFloat(cs.lineHeight) || fs * 1.45);
      composerOneLinePx = Math.ceil(lh + (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
        + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0));
    }
    return composerOneLinePx;
  }
  /** Returns true when the row layout changed (the caller re-measures). */
  function syncComposerRows(contentPx: number): boolean {
    if (!composerBox) return false;
    const v = composerInput.value;
    const compact = composerBox.classList.contains('compact');
    // A recorder bar (memo / batch dictation / turn-based call) takes the
    // composer's bottom row, under the text box: that layout only exists in
    // two-row mode (2026-12-17: in the one-row grid it fell into the first
    // cell, squeezed top-left with its waveform hidden).
    const barMounted = !!composerBox.querySelector(':scope > .memo-bar');
    const want = barMounted ? false
      : !v ? true
      : !compact ? false
      : !v.includes('\n') && contentPx <= composerOneLine() + 1;
    if (want === compact) return false;
    composerBox.classList.toggle('compact', want);
    syncComposerMirrorStyle();   // the one-row text box has its own padding
    composerOneLinePx = null;
    return true;
  }
  // The recorder bar is mounted and removed from several paths (memo,
  // batch dictation, turn-based call; start, stop, discard, failure): watch
  // the composer's own children and re-decide the rows whenever one comes or
  // goes. Child-list only — typing never fires it.
  if (composerBox) new MutationObserver(() => autoResize()).observe(composerBox, { childList: true });
  function autoResize() {
    // Measure in an OFF-FLOW mirror, not by flipping the live textarea to
    // height:auto (2026-11-17). The flip laid the page out with the
    // composer at its full content height on every keystroke — for a
    // draft taller than the cap, a transient jump of hundreds of px that
    // moved the transcript twice per key. The mirror lays out in its own
    // absolute box, so nothing else moves.
    let contentPx = measureComposerContentHeight();
    if (syncComposerRows(contentPx)) contentPx = measureComposerContentHeight();
    const next = Math.min(contentPx, composerCap());
    // The common keystroke — typing within a line — ends here: the height
    // did not change, so there is nothing to write and no page geometry to
    // read. Everything below runs only when the composer grows or shrinks.
    if (composerInput.style.height === `${next}px`) return;
    const transcriptEl = document.getElementById('transcript');
    // Was the reader at the LITERAL bottom edge (chat.BOTTOM_EDGE_SLACK_PX,
    // 8px — not the generous 300px zone, which yanked a reader sitting
    // ~50px up on every keystroke, regression)? Read before the
    // height changes; a growing composer must not push the live edge out
    // of view for someone who was on it.
    const wasPinned = transcriptEl
      ? (transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight) <= chat.BOTTOM_EDGE_SLACK_PX
      : false;
    composerInput.style.height = `${next}px`;
    const composerEl = composerInput.closest('.composer') as HTMLElement | null;
    if (composerEl) publishComposerHeight(Math.round(composerEl.getBoundingClientRect().height));
    if (wasPinned && transcriptEl) {
      // scrollTo with behavior:'instant' — CSS scroll-behavior:smooth on
      // .transcript would otherwise animate this snap over ~300ms and the
      // transcript "twitches" on a newline mid-dictation.
      transcriptEl.scrollTo({ top: transcriptEl.scrollHeight, behavior: 'instant' as ScrollBehavior });
    }
  }
  composerInput.addEventListener('input', () => { autoResize(); updateSendButtonState(); });
  // Spell/grammar checking in the box. Browsers re-check the PARAGRAPH
  // around the caret on every selection change; a dictated message is one
  // paragraph of thousands of characters, so every arrow key re-checked
  // all of it and the caret visibly lagged (Regression; measured in
  // smoke composer-input-latency-probe: ArrowLeft in a 4.7k-char draft
  // 272 ms keydown→paint with spellcheck on, 16 ms off; typing unaffected).
  // Rule: on (per-device setting) while the draft is short enough for the
  // check to be cheap; off past COMPOSER_SPELLCHECK_MAX_CHARS. Written
  // only on change — toggling the attribute itself clears markers.
  const COMPOSER_SPELLCHECK_MAX_CHARS = 1500;
  const applyComposerSpellcheck = () => {
    const want = settings.get().composerSpellcheck !== false && composerInput.value.length <= COMPOSER_SPELLCHECK_MAX_CHARS;
    if (composerInput.spellcheck !== want) {
      composerInput.spellcheck = want;
      diag(`[composer] spellcheck ${want ? 'on' : 'off'} (${composerInput.value.length} chars)`);
    }
  };
  applyComposerSpellcheck();
  window.addEventListener('parley:settings-changed', applyComposerSpellcheck);
  composerInput.addEventListener('input', applyComposerSpellcheck);
  // composerDrafts restores a chat's draft without an input event.
  window.addEventListener('parley:draft-changed', applyComposerSpellcheck);
  // A restored / switched draft sets the value without an input event: the
  // row layout (one row vs two) follows it.
  window.addEventListener('parley:draft-changed', () => autoResize());
  installComposerLatencyDiag(composerInput);

  // Paste image support — if the clipboard has an image (e.g. screenshot
  // copied via cmd+shift+4 then cmd+C, or any tool that puts an image
  // on the clipboard), add it to the pending attachments via the same
  // path as the attach/camera buttons. Text paste falls through to the
  // default textarea behavior.
  composerInput.addEventListener('paste', async (e) => {
    const items = e.clipboardData?.items as DataTransferItemList | undefined;
    if (!items) return;
    const mediaFiles = [];
    for (const item of items) {
      if (item.type?.startsWith('image/') || item.type?.startsWith('video/')) {
        const f = item.getAsFile();
        if (f) mediaFiles.push(f);
      }
    }
    if (mediaFiles.length === 0) return;
    e.preventDefault();  // suppress paste-as-text of binary gunk
    await attachments.addAll(mediaFiles);
  });

  // Copy button on rendered code blocks (miniMarkdown emits .code-copy-btn).
  // Delegated at document level so it works for every transcript/card/pin
  // block without per-render wiring. Reads the sibling <code> textContent
  // (unescaped source) and flashes a brief "copied" state.
  document.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement)?.closest?.('.code-copy-btn') as HTMLElement | null;
    if (!btn) return;
    const code = btn.closest('.code-block')?.querySelector('code');
    const text = code?.textContent ?? '';
    if (!text || !navigator.clipboard?.writeText) return;
    navigator.clipboard.writeText(text).then(() => {
      btn.classList.add('copied');
      setTimeout(() => btn.classList.remove('copied'), 1200);
    }).catch(() => {});
  });

  // During an optimistic switch the clicked destination may already be
  // focused while the tray still belongs to the outgoing view.
  function trayMatchesDestination(id: string | null): boolean {
    if (!attachments.hasPending() || composerDrafts.boundTo() === id) return true;
    toast('Chat is still opening. Check the attachments before sending.', 'err');
    return false;
  }

  function sendTypedMessage() {
    // Sending while dictating live: with two-pass on, finish the dictation
    // first (the one-pass words replace the live ones), then send — the
    // row's ↑. finishLive calls back here once the dictation has stopped.
    if (dictateActive && (settings.get().dictationTwoPass !== false || localDictation.needsFinish())) {
      void finishLive(true);
      return;
    }
    const text = composerInput.value.trim();
    const hasAttachments = attachments.hasPending();

    if (text || hasAttachments) {
      // First-run model gate (setupWizard.ts): on a fresh trial install
      // (stub backend still on its echo LLM) a send is HELD, not errored
      // — the wizard opens and the text stays in the composer.
      if (setupWizard.gateIfNeeded()) return;
      // NO connectivity gate here: isConnected()
      // mirrors the SSE EventSource, which flaps on spotty links while
      // a POST would succeed. The send proceeds optimistically; a
      // connectivity failure queues it for reconnect (sendOrQueueMessage)
      // with the bubble staying `.pending`. The normal send path below
      // still runs releaseCaptureIfActive(), so the mic never stays hot.
      // Typed session-boundary commands. These are hidden from the slash
      // catalog (server-side), and gateway vocabulary collides with
      // Parley's: gateway /new is an IN-PLACE session reset (same thread,
      // fresh agent), not a new thread. So we map on the Parley side:
      //   /new   → New Chat button codepath (mint a fresh thread — matches
      //            the word + the button the user already knows).
      //   /clear → no gateway behavior (cli_only terminal screen wipe);
      //            new threads already start vanilla, so just nudge to
      //            New Chat instead of round-tripping an "Unknown command".
      //   /reset → NOT intercepted here. It's surfaced as a synthetic
      //            slash-catalog entry (see slashCommands.ts), so it routes
      //            through slashCommands.dispatch → upstream as a command,
      //            which resets the session in place (history stays
      //            scrollable, agent re-reads SOUL). The gateway gates it
      //            behind a destructive-confirm prompt.
      if (text[0] === '/') {
        const head = text.slice(1).split(/\s+/, 1)[0]?.toLowerCase();
        if (head === 'new') {
          composerInput.value = '';
          composerInput.dispatchEvent(new Event('input'));
          document.getElementById('sb-new-chat')?.click();
          return;
        }
        if (head === 'clear') {
          chat.addSystemLine(
            `Use the New Chat button (${formatHotkey('Cmd+Shift+O')}) to start a fresh chat.`,
          );
          composerInput.value = '';
          composerInput.dispatchEvent(new Event('input'));
          return;
        }
      }
      // Slash commands: route through slashCommands so the popover's
      // dispatch path AND the manually-typed-then-Enter path share one
      // codepath. slashCommands.dispatch calls onDispatch — which here is
      // the bare-bones backend.sendMessage (no optimistic bubble; the
      // agent's reply IS the response).
      if (slashCommands.isCommand(text)) {
        slashCommands.dispatch(text);
        return;
      }
      // Atomic-bubble path (Q1): bubble starts `.pending`. On agent's
      // first reply_delta / typing the bubble flips to a normal user
      // line. On send-failure it flips to `.failed` with a Retry button
      // that restores the composer text and re-fires sendTypedMessage.
      //
      // Cross-device dedup: pre-mint a userMessageId. It ships with
      // the POST body → upstream's user_message broadcast echoes it →
      // projection dedups on the originator, renders fresh on other
      // devices.
      const userMessageId = `umsg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const sendChatId = resolveOrMintSendChatId();
      if (!trayMatchesDestination(sendChatId)) return;
      if (sendChatId) {
        transcriptStore.addPendingSend(sendChatId, {
          messageId: userMessageId,
          text: text || '',
          source: 'text',
          sentAt: Date.now(),
          attachments: hasAttachments ? attachments.toChatEcho() : undefined,
        });
      }
      // Optimistic sidebar entry — show this chat in the drawer with
      // the user's text as the snippet IMMEDIATELY, before the agent
      // replies. Without this, the user fires off a message and the
      // drawer shows "New chat" with 0 msgs until the server-side turn
      // completes (which can be 30s+ on long tool-using turns). With
      // it, multiple back-to-back new chats stack as the user expects.
      // handleSessionAnnounced is idempotent: if the chat already has
      // a cached row OR a pending row, it no-ops. The server-side
      // session_changed envelope replaces the pending entry with the
      // canonical title later.
      if (sendChatId && text) {
        const snippet = text.slice(0, 80);
        sessionDrawer.handleSessionAnnounced({
          id: sendChatId,
          snippet,
          source: 'parley',
          started_at: new Date().toISOString(),
        });
      }
      // Explicit address (invariant #3): the same chatId the optimistic
      // bubble was filed under is what the POST carries — the adapter's
      // mutable pointer is out of the loop for composer sends.
      const sendOpts: Record<string, any> = { userMessageId };
      if (sendChatId) sendOpts.chatId = sendChatId;
      // sendMessage failures come back through the promise;
      // sendOrQueueMessage classifies them: connectivity-class (fetch
      // network error — the gateway never answered) keeps the bubble
      // `.pending` and queues the POST for the next reconnect; an
      // answered HTTP rejection flips the bubble to `.failed` with
      // Retry, which restores `text` to the composer.
      if (hasAttachments) {
        // Large attachments (task #158) stream to the upload endpoint
        // before send, so building the payload is async. toSendPayload
        // snapshots the pending list synchronously, so the clear() below
        // can't race the in-flight uploads. An UPLOAD failure still flips
        // the bubble straight to failed — the upload can't be replayed
        // after attachments.clear() revokes the blob previews; Retry
        // restores text + re-attaches inline (data:) attachments, and
        // toasts a re-attach notice for large (blob:) ones. Once the
        // payload is built, the POST itself is offline-queued like a
        // plain send.
        const settle = composerDrafts.beginAttachmentSend(sendChatId);
        attachments.toSendPayload()
          .then((att) => {
            sendOpts.attachments = att;
            sendOrQueueMessage(sendChatId, userMessageId, text, sendOpts, settle);
          })
          .catch((e) => {
            settle(false);
            failSendBubble(sendChatId, userMessageId, (e as Error)?.message || String(e));
          });
      } else {
        sendOrQueueMessage(sendChatId, userMessageId, text, sendOpts);
      }
      // Realtime calls never dictate into the field. Stop other captures before
      // we clear the textarea. Otherwise an in-flight STT final lands
      // into the cleared composer and pastes the user's just-sent
      // utterance back in. dictate.stop() marks the in-flight interim as
      // abandoned synchronously so the late-event filter catches anything
      // arriving during the provider-stop await.
      if (!liveCall) releaseCaptureIfActive();
      attachments.clear();
      playFeedback('send');
      composerInput.value = '';
      // The ADDRESSED chat's draft is spent (send committed — a failure
      // comes back through Retry, which restores the text).
      composerDrafts.clearText(sendChatId);
      // A typed message in this chat also answers any pending clarify
      // via gateway's text-intercept — drop the pop-up so it
      // doesn't outlive the question it was asking.
      if (sendChatId) questionPopup.noteUserSentText(sendChatId);
      autoResize();
      updateSendButtonState();
    } else if (draft.hasContent()) {
      // NO connectivity gate: flush unconditionally —
      // the draft's onFlush path dispatches via sendOrQueueMessage, so a
      // flush while the link is down renders a `.pending` bubble and
      // POSTs on reconnect instead of swallowing the tap.
      draft.flush();
    }
  }

  composerSend.onclick = sendTypedMessage;
  // Wire composer.submit() → same path as clicking send. Used by the
  // voice pipeline's auto-submit-on-silence loop (voice.ts).
  composer.init({
    input: composerInput,
    interim: document.getElementById('composer-interim'),
    onChange: updateSendButtonState,
    onSubmit: sendTypedMessage,
  });
  // Select-to-quote: selecting transcript text floats a "Quote" button that
  // inserts the selection as a markdown blockquote into the composer for
  // reply (accumulating multiple quote+reply pairs into one message).
  const docQuoteRoot = document.getElementById('doc-drawer-body');
  selectToQuote.init({
    transcriptEl: document.getElementById('transcript'),
    extraEls: [document.getElementById('pin-drawer-list'), docQuoteRoot],
    onQuote: (text, root) => {
      // Doc-panel selections get an attribution line inside the quote so
      // the agent knows the passage came from a document, not the
      // transcript — this is the agent-mediated-edit bridge (quote →
      // spoken instruction → agent edits the file → re-push). Known
      // limit: selections inside the sandboxed HTML iframe are invisible
      // to the parent, so this covers markdown/text docs only.
      if (root && docQuoteRoot && root === docQuoteRoot) {
        const doc = docStore.currentDoc();
        if (doc) text = `${text}\n— from "${doc.title}"${doc.path ? ` (${doc.path})` : ''}`;
      }
      composer.appendQuote(text);
    },
  });
  // Retry-send wire-up (Crack A): reconciler renders a Retry button
  // on a `.failed` user bubble and dispatches `parley:retry-send`
  // on click. Restore the composer with the original text + drop
  // the failed pendingSend so the user can re-send. Mirrors the old
  // chat.markBubbleFailed onRetry callback the reconciler replaces.
  //
  // Regression #224: Retry restored the TEXT but silently
  // dropped the attachment — the user re-sent a photo-less message
  // without noticing. Inline (data:) echo attachments survive in the
  // pendingSend, so rebuild Files from them and re-queue. Large
  // (blob:) previews were revoked by attachments.clear() at send time
  // and can't be restored — tell the user to re-attach those.
  document.addEventListener('parley:retry-send', async (ev) => {
    const detail = (ev as CustomEvent).detail || {};
    const text = typeof detail.text === 'string' ? detail.text : '';
    const messageId = typeof detail.messageId === 'string' ? detail.messageId : '';
    const chatId = switchCtl.viewedId();
    const pendingAtts = (chatId && messageId)
      ? (transcriptStore.getPendingSend(chatId, messageId)?.attachments ?? [])
      : [];
    if (chatId && messageId) {
      transcriptStore.clearPendingSend(chatId, messageId);
    }
    if (text) {
      composerInput.value = text;
      composerInput.dispatchEvent(new Event('input'));  // triggers autoResize + updateSendButtonState
      composerInput.focus();
    }
    let lost = 0;
    for (const a of pendingAtts) {
      if (typeof a?.dataUrl === 'string' && a.dataUrl.startsWith('data:')) {
        try {
          const blob = await (await fetch(a.dataUrl)).blob();
          await attachments.add(new File([blob], a.fileName || 'attachment', {
            type: a.mimeType || blob.type,
          }), chatId);
        } catch { lost += 1; }
      } else {
        lost += 1;
      }
    }
    if (lost > 0) {
      toast(`${lost > 1 ? `${lost} attachments` : 'Attachment'} couldn't be restored — please re-attach`, 'err');
    }
  });
  // Slash-command popover. Backend-declared registry, frontend-rendered
  // — see src/slashCommands.ts. slashCommands owns the dispatch +
  // popover; main.ts supplies onDispatch.
  //
  // onDispatch renders an OPTIMISTIC user bubble before POSTing, same
  // as sendTypedMessage's regular-text path. Regression:
  // without the optimistic bubble, slash-command replies (which
  // are fast — millisecond turns for diagnostic commands like
  // /agents) raced ahead of the server's out-of-turn user_message
  // envelope. The reply rendered FIRST, the user's "/agents" bubble
  // landed below it. Local-first upsert under a PWA-minted
  // userMessageId fixes the order; the server's later user_message
  // broadcast dedups via the same id.
  slashCommands.init({
    input: composerInput,
    onDispatch: (cmdText) => {
      const hasAtt = attachments.hasPending();
      const userMessageId = `umsg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      // Optimistic user bubble — slash commands succeed optimistically
      // (server-side validation produces an error envelope, not a
      // !ok response, so no .failed flip needed).
      const sendChatId = resolveOrMintSendChatId();
      if (!trayMatchesDestination(sendChatId)) return;
      if (sendChatId) {
        transcriptStore.addPendingSend(sendChatId, {
          messageId: userMessageId,
          text: cmdText,
          source: 'text',
          sentAt: Date.now(),
          attachments: hasAtt ? attachments.toChatEcho() : undefined,
        });
      }
      const opts: Record<string, any> = { userMessageId };
      if (sendChatId) opts.chatId = sendChatId;
      const slashFail = (e: any) => {
        const msg = e?.message || String(e);
        diag(`slash sendMessage failed: ${msg}`);
        status.setStatus(`Send failed: ${msg}`, 'err');
      };
      if (hasAtt) {
        // Async payload build (large attachments stream to upload first).
        // Snapshot taken synchronously in toSendPayload, so the clear()
        // below is safe.
        const settle = composerDrafts.beginAttachmentSend(sendChatId);
        attachments.toSendPayload()
          .then((att) => { opts.attachments = att; return backend.sendMessage(cmdText, opts); })
          .then(() => settle(true))
          .catch(e => { settle(false); slashFail(e); });
      } else {
        try { backend.sendMessage(cmdText, opts); }
        catch (e: any) {
          slashFail(e);
          if (!liveCall) releaseCaptureIfActive();
          return;
        }
      }
      attachments.clear();
      playFeedback('send');
      composerInput.value = '';
      composerDrafts.clearText(sendChatId);
      autoResize();
      updateSendButtonState();
    },
  });
  // Enter-key handling. Desktop: Enter sends, Shift+Enter newline (chat
  // convention). iOS (PWA + Cap): Enter inserts newline like a normal
  // textarea — soft keyboards don't have shift+enter, so binding Enter
  // to send leaves no easy way to add a line break. Send button is the
  // unambiguous send affordance on touch. Matches Gemini / ChatGPT iOS.
  // iPad with hardware keyboard is still iOS by UA — power users get
  // Cmd+Enter via the global handler below.
  const isIosComposer = /iPad|iPhone|iPod/.test(navigator.userAgent);
  composerInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      if (isIosComposer) return;        // default = newline; tap send
      // While a memo (incl. batch dictate-to-composer) bar is up, Enter
      // means "finish the memo + transcribe", NOT "send the typed text".
      // The document-level memo keydown handler owns that (it calls
      // composerSend.click()). Bail here so the existing composer text
      // isn't fired off first — this listener runs before the doc one.
      if (memoActive) return;
      e.preventDefault();
      // Dictating live: Enter finishes the dictation (the words stay, to edit or
      // send), ⌘/Ctrl+Enter finishes and sends — as Claude's app (2026-12-18).
      if (dictateActive) { void finishLive(e.metaKey || e.ctrlKey); return; }
      sendTypedMessage();
    }
  });

  // Global Cmd/Ctrl+Enter → send composer, UNLESS focus is in the draft
  // (draft has its own Cmd+Enter binding that flushes the draft). Matches
  // user's mental model: "Enter-family" always means send; which field
  // depends on where your focus is.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (!(e.metaKey || e.ctrlKey)) return;
    const target = document.activeElement as HTMLElement | null;
    // Draft textEl has its own handler (flushes the draft) — don't double-fire.
    if (target?.classList?.contains('draft-text')) return;
    // Avoid double-firing when focus is already in the composer — the
    // composer's own handler above catches plain Enter AND Cmd+Enter.
    if (target === composerInput) return;
    e.preventDefault();
    sendTypedMessage();
  });

  // Camera + attach — each triggers a hidden <input type=file>. On change,
  // attachments.add() reads the file + renders the chip. Send happens via
  // the existing composer-send path.
  const cameraInput = document.getElementById('camera-input') as HTMLInputElement | null;
  const attachInput = document.getElementById('attach-input') as HTMLInputElement | null;
  const btnCamera = document.getElementById('btn-camera') as HTMLButtonElement | null;
  const btnAttach = document.getElementById('btn-attach') as HTMLButtonElement | null;
  // The + menu (spec C1): Photos & files · Camera · Record a
  // meeting in this chat. #btn-attach / #btn-camera are its items.
  const plusMenu = initPlusMenu();
  if (btnCamera && cameraInput) {
    btnCamera.onclick = async () => {
      if (btnCamera.disabled) return;
      plusMenu?.close();
      // CAP shell: the web view's built-in picker shows a BLACK preview
      // when the app's camera permission is off (iOS gives no error), so
      // go through the native camera plugin, which asks explicitly and
      // lets us say what is wrong. Falls back to the
      // file input when the plugin is unavailable.
      if (document.documentElement.classList.contains('capacitor-app')) {
        const cam = await import('./native/cameraCapture.ts');
        const outcome = await cam.captureWithNativeCamera();
        if (outcome.kind === 'file') { await attachments.add(outcome.file); return; }
        if (outcome.kind === 'denied') { status.setStatus(outcome.message, 'err'); return; }
        if (outcome.kind === 'cancelled') return;
        diag(`camera: native plugin unavailable (${outcome.message}) — falling back to the file input`);
      }
      // Desktop: the file input would only open a picker, so take the
      // photo in a dialog (src/photoCapture.ts) and attach it like a file.
      if (photoCapture.usesCameraDialog()) {
        const r = await photoCapture.openPhotoCapture();
        if (r.kind === 'photo') await attachments.add(r.file);
        else if (r.kind === 'fallback') { if (attachInput) { attachInput.value = ''; attachInput.click(); } }
        return;
      }
      cameraInput.value = '';  // allow re-picking the same file
      cameraInput.click();
    };
    cameraInput.onchange = async () => {
      await attachments.addAll(Array.from(cameraInput.files || []));
    };
  }
  if (btnAttach && attachInput) {
    btnAttach.onclick = () => {
      if (btnAttach.disabled) return;
      plusMenu?.close();
      attachInput.value = '';
      attachInput.click();
    };
    attachInput.onchange = async () => {
      await attachments.addAll(Array.from(attachInput.files || []));
    };
  }

  // Drag-and-drop attach on the whole main app area (everything to
  // the right of the drawer — transcript, the dark side gutters, and
  // the composer). Same gate as the + button: only accept when the
  // model (or its vision fallback) can process attachments.
  // attachments.add() validates each file's type + size internally
  // and surfaces errors via the status line.
  //
  // Counter pattern for dragenter/dragleave: bare booleans flicker
  // because dragleave fires every time the pointer crosses a child
  // boundary. Tracking depth keeps the highlight steady until the
  // pointer truly exits the area.
  const mainDropZone = document.querySelector('.main') as HTMLElement | null;
  if (mainDropZone) {
    // Wheel over the dark side gutters (the .main area flanking the
    // centered .chat-column) scrolls the transcript, so the user doesn't
    // have to land the cursor on the narrow text column to scroll. The
    // gutters only exist on wide viewports where .chat-column hits its
    // max-width; on mobile the column fills the width so this never fires.
    const chatColumn = mainDropZone.querySelector('.chat-column');
    mainDropZone.addEventListener('wheel', (e: WheelEvent) => {
      // Only forward from the gutters; inside the column the transcript
      // and composer scroll/behave natively.
      if (chatColumn && chatColumn.contains(e.target as Node)) return;
      const transcriptEl = document.getElementById('transcript');
      if (!transcriptEl) return;
      // deltaMode 1 = lines (Firefox); approximate a line as 16px.
      const factor = e.deltaMode === 1 ? 16 : 1;
      transcriptEl.scrollTop += e.deltaY * factor;
      e.preventDefault();
    }, { passive: false });

    let dragDepth = 0;
    const hasFiles = (e: DragEvent): boolean => {
      const types = e.dataTransfer?.types;
      if (!types) return false;
      // dataTransfer.types is a DOMStringList in older browsers; both
      // forms support `.includes`-style checks via Array conversion.
      for (const t of Array.from(types as any) as string[]) {
        if (t === 'Files') return true;
      }
      return false;
    };
    mainDropZone.addEventListener('dragenter', (e: Event) => {
      const dragEvent = e as DragEvent;
      if (!hasFiles(dragEvent) || !canAttachFiles()) return;
      dragEvent.preventDefault();
      dragDepth += 1;
      mainDropZone.classList.add('drag-over');
    });
    mainDropZone.addEventListener('dragover', (e: Event) => {
      const dragEvent = e as DragEvent;
      if (!hasFiles(dragEvent) || !canAttachFiles()) return;
      // preventDefault is required for `drop` to fire on this element.
      dragEvent.preventDefault();
      if (dragEvent.dataTransfer) dragEvent.dataTransfer.dropEffect = 'copy';
    });
    mainDropZone.addEventListener('dragleave', (e: Event) => {
      const dragEvent = e as DragEvent;
      if (!hasFiles(dragEvent)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) mainDropZone.classList.remove('drag-over');
    });
    mainDropZone.addEventListener('drop', async (e: Event) => {
      const dragEvent = e as DragEvent;
      if (!hasFiles(dragEvent)) return;
      dragEvent.preventDefault();
      dragDepth = 0;
      mainDropZone.classList.remove('drag-over');
      if (!canAttachFiles()) {
        status.setStatus('Drop ignored — selected model does not support attachments', 'err');
        return;
      }
      const files = Array.from(dragEvent.dataTransfer?.files || []);
      await attachments.addAll(files);
    });
  }

  // Image-upload UI gate + per-model capability cache — see modelCapabilities.ts.
  initModelCapabilities({
    btnAttach,
    btnCamera,
    getCurrentModelId: () => String(agentSettingsMod.getCurrentValue('model') ?? ''),
  });

  // Surface a system line in the live chat when the model changes via
  // the settings panel — same pattern as the cli's `/model` confirmation.
  // Lists declared input modalities so the user knows whether image /
  // pdf / audio inputs will work without trial-and-error.
  window.addEventListener('agent-setting-changed', (e: Event) => {
    const detail = (e as CustomEvent).detail || {};
    if (detail.id !== 'model') return;
    const modelId = String(detail.value || '');
    if (!modelId) return;
    // Resolve modalities from the live caps lookup. If models.dev knows
    // the model, label is "text" or "text, image" based on supports_vision;
    // otherwise fall back to "text" plus a note if vision_fallback_model
    // is configured (the gateway will route via auxiliary).
    void fetchModelCaps(modelId).then(caps => {
      let inputs: string;
      const fallback = getVisionFallbackModel();
      if (caps && caps.known) {
        inputs = caps.supports_vision ? 'text, image' : 'text';
      } else if (fallback) {
        inputs = `text  ·  images route via ${fallback}`;
      } else {
        inputs = 'text  ·  capability unknown to models.dev';
      }
      chat.addSystemLine(`Model: ${modelId} — accepts ${inputs}`);
    });
  });

  // New-chat button — lives in the sidebar now (#sb-new-chat). Works for
  // every backend, regardless of whether it supports session browsing,
  // since newSession is just a conversation-name rotation. /new slash
  // command is a separate path handled by sendTypedMessage.
  const btnNewChat = document.getElementById('sb-new-chat');
  if (btnNewChat) {
    btnNewChat.onclick = async () => {
      // NO connectivity gate (Regression, walking-test): new chat
      // is FULLY LOCAL — backend.newSession() mints the chat_id
      // synchronously and its only I/O is a fire-and-forget IDB
      // setActive; there is no server-side rotation call (the server
      // row materializes lazily on first send, which is itself
      // offline-queued). Gating on isConnected() — the flapping SSE
      // boolean — swallowed the click on spotty links and left the
      // user staring at the previous session.
      // No-op if there's already an active chat AND it's empty (no
      // real content in the transcript). Without this guard, rapid
      // new-chat clicks accumulate empty 'New chat / 0 msgs' rows in
      // the drawer for every press. Skip the guard on first-ever
      // click (no active chat yet) so a fresh install still mints one.
      //
      // Source of truth: transcriptStore.durable for the currently-
      // viewed chat. The DOM-row count check the prior version used
      // (`.line.s0, .line.agent`) missed several non-empty shapes:
      //
      //   • tool-call-only chats (agent did a search but the final
      //     reply was deleted, retried, or never finalized) — DOM has
      //     only `.line.tool` rows, no `.line.s0/.agent`, but the
      //     chat IS populated and the user expects New chat to mint
      //     a fresh one.
      //   • a chat whose user/agent rows are mid-render (in-flight
      //     reconciler pass) — DOM transient, store already durable.
      //   • a chat the projection re-classified — e.g. notification
      //     rows from a cron delivery.
      //
      // Each of those would FALSELY trigger the no-op, leaving the
      // user on the existing (populated) chat and making the click
      // look like "New chat opened an existing chat" (the user field
      // bug 2026-06-23). The store check is shape-agnostic — any
      // row in ANY of the three buckets (durable, inflight, pendingSends)
      // counts as content. Durable alone is not enough — between
      // user-send and reply_final the user message lives only in
      // inflight/pendingSends, but the DOM shows a `.line.s0` bubble;
      // a guard that ignores inflight would no-op the click in that
      // window (regression caught by `sidebar-immediate-title`).
      const viewedForGuard = switchCtl.viewedId();
      // peekState (non-creating): on a cold resume whose boot fetch
      // failed (offline mobile relaunch — snapshot DOM on screen, store
      // never hydrated) the viewed chat has NO store entry at all.
      // getState's lazy-create would read that as "hydrated and empty"
      // and the guard below would swallow a legitimate click. Absent
      // state = UNKNOWN content → treat as non-empty so the click always
      // mints. A state that EXISTS with empty buckets is a genuinely
      // empty chat (hydrated-empty resume, or a fresh mint whose
      // 'New chat started' decoration created the entry) → no-op holds.
      const guardState = viewedForGuard ? transcriptStore.peekState(viewedForGuard) : null;
      const hasContent = viewedForGuard
        ? (guardState
            ? guardState.durable.length + guardState.inflight.length + guardState.pendingSends.length > 0
            : true)
        : false;
      const hasActiveChat = !!backend.getCurrentSessionId?.();
      // Keep the DOM ref around — sweep paths further down still
      // operate against it.
      const transcriptEl = document.getElementById('transcript');
      // A session switch that hasn't committed/cleared yet has blanked the
      // transcript behind a loading spinner — that's a LOADING state, not
      // an empty active chat, so the no-op guard must not swallow the click
      // (else the first New-chat press does nothing, the user waits out the
      // spinner, sees the prior transcript, and has to click again — field
      // bug 2026-06-16). optimisticId() is set at begin() and cleared on
      // settle, so it's the in-flight-switch signal.
      const switchInFlight = !!switchCtl.optimisticId();
      if (hasActiveChat && !hasContent && !switchInFlight) {
        diag('new-chat: current chat empty, no-op');
        return;
      }
      diag('reset history: new-chat button');
      // Supersede any in-flight resume BEFORE the rotation, mirroring
      // deleteSessionAtomic. Without this, a session-switch resume() that's
      // still awaiting its cache/server render lands seconds later (the
      // server-render continuation is gated only by isCurrent(tok), and
      // new-chat never bumped the generation), repaints the PRIOR session's
      // transcript over the fresh new chat, and re-commits viewed. Bumping
      // gen here makes that continuation bail; clearing optimistic re-points
      // focusedId() at the new chat. Regression (new-session glitch).
      switchCtl.invalidate();
      switchCtl.setOptimistic(null);
      // Intentionally do NOT stop streaming or cancel memo — new-chat is a
      // conversation rotation, not a full reset. Users expect to stay in
      // whatever audio mode they were in (streaming stays green, memo bar
      // stays open if open). If memo has an in-flight blob queued in the
      // outbox, it'll send against the NEW session. That's a conscious
      // trade: user asked for a fresh thread, they get one.
      const prevViewed = switchCtl.viewedId();
      if (prevViewed) {
        // Mirror sessionDrawer.resume()'s leaving-chat pattern. Without
        // this, transcriptStore.clearAll(prevViewed) → reconciler removes
        // bubbles → scrollHeight collapses → browser fires scroll(0)
        // → chat.ts scroll listener saves scrollTop=0 against
        // viewedSessionIdRef (which still points at prevViewed) →
        // prevViewed's saved scroll position is poisoned to 0. Restore
        // on return reads 0 → scrollTo top. Regression
        // (scroll_save_failing2.mov): mid-history → New chat → send
        // → return jumped to top of prior chat.
        chat.saveCurrentScrollPosition();
        flushScrollPosition(prevViewed);
        chat.trackViewedSession(null);
        transcriptStore.clearAll(prevViewed);
      }
      draft.dismiss();
      voiceMemos.clearAll().catch(() => {});
      // Blank the input surfaces atomically — but PRESERVE typed text
      // as the leaving chat's draft (per-chat drafts, 2026-07-12; the
      // old bare `value = ''` destroyed it). Synthetic `input` event
      // re-runs autoResize + updateSendButtonState in one go; it's
      // dispatched after the stash, when no chat is bound, so the
      // draft listener ignores it. The minted chat binds via the
      // setViewed → view-commit seam below.
      composerDrafts.stashAndClear();
      composerInput.dispatchEvent(new Event('input'));
      historyLoaded = false;
      // newSession mints the chat_id SYNCHRONOUSLY (lastActiveChatId is
      // set before its first await — mintChatId is pure), so
      // getCurrentSessionId() below is already correct without waiting.
      // The await it used to carry was only the IDB setActive
      // persistence — durability, not correctness — and IDB writes
      // queue behind whatever else is writing, which made new-chat
      // "sometimes instant, sometimes seconds" on a busy profile
      //. Fire-and-forget; a reload racing the write
      // just boots into the previous session, same as before the mint.
      void backend.newSession?.();
      // Hard-reset the on-screen transcript before painting the blank chat.
      // transcriptStore.clearAll above drops the projection BUBBLES, but two
      // DOM artifacts survive it:
      //   - KEYLESS `.line.system` rows the reconciler deliberately
      //     PRESERVES. Post-phase-4 these come only from the boot
      //     HTML-snapshot restore (addSystemLine now writes keyed
      //     decorations the reconciler owns) — sweep the keyless ones
      //     so snapshot leftovers can't linger over the fresh chat;
      //     model-owned rows (data-key) belong to their chat's state
      //     and are cleaned up by the reconciler itself.
      //   - a cold session-switch resume that was mid-flight already armed
      //     `.transcript-loading`; new-chat supersedes that resume
      //     (invalidate above) so its continuation bails before reaching the
      //     class-clear in sessionResume → the spinner would spin forever
      //     over the fresh blank chat (symptom 3).
      // Sweep both here, in the DOM, AFTER the scroll-save dance above so the
      // leaving chat's scrollTop is already captured against its real height.
      if (transcriptEl) {
        transcriptEl.querySelectorAll('.line.system:not([data-key])').forEach((el) => el.remove());
        transcriptEl.classList.remove('transcript-loading');
      }
      // Pin the viewed-session to the freshly-rotated chat_id BEFORE the
      // system line: addSystemLine writes a decoration into the FOCUSED
      // chat's state (phase 4), so the view must already point at the
      // minted chat or the line would fall to the no-chat DOM fallback.
      // Invariant: getViewed() mirrors the session on screen so
      // handleReplyDelta / handleReplyFinal don't drop incoming
      // envelopes for it.
      const newChatId = backend.getCurrentSessionId?.() || null;
      // Claim authority for the rotation (UX_DETERMINISM_PLAN §5 Phase 1).
      // invalidate() above bumps the epoch so in-flight paints bail, but
      // it is anonymous — it never marked that a HUMAN moved. So New chat
      // pressed during a slow boot bumped the generation while boot's
      // begin() had not run yet; boot then took the newer generation and
      // painted the restored chat over the fresh one, exactly as it did
      // over the tap on 2026-09-06. Everything from the invalidate() down
      // to here is synchronous (newSession's mint is pre-await), so this
      // lands in the same task as the click — no window for boot to slip
      // through. noteUserNavigation rather than begin() because there is
      // no fetch to gate and no token for anyone to carry; see its
      // docstring.
      switchCtl.noteUserNavigation(newChatId, 'new-chat');
      sessionDrawer.setViewed(newChatId);
      // Mirror into chat.viewedSessionIdRef so subsequent in-bubble
      // chat-id resolution (pin button, snapshot persist) sees the
      // new chat. Without this, pin-on-bubble in a fresh chat resolves
      // the chatId to whatever the prior viewed was (smoke
      // `pin-drawer-jump` regression).
      chat.trackViewedSession(newChatId);
      // Reset pagination to the fresh chat's reality: NO history, no
      // cursors. Without this, the previous chat's hasMore/oldest-id
      // leak across the rotation — the empty chat sits at scrollTop=0,
      // maybeLoadEarlier sees the stale hasMore and fires a bogus
      // load-earlier for the chat we just LEFT (top edge spinner over
      // a brand-new chat + a wasted fetch whose paint gets refused
      // downstream; Regression).
      chat.setPaginationState(null, false, null, false);
      chat.addSystemLine('New chat started');
      // New chat is always parley-source; ensure composer is enabled
      // (in case user just rotated away from a non-parley chat).
      setComposerReadOnly(false);
      // Typeable immediately, no second tap (walking-test spec 2026-07-10;
      // the meeting-capture landing already does this — plain new-chat
      // left focus on BODY, caught by the session-budgets carve).
      composerInput.focus();
      // Re-render the session list so the old session row loses its
      // active highlight (new one isn't in response_store.db yet —
      // the optimistic placeholder row covers it).
      sessionDrawer.refresh();
      // Never auto-delete apparently empty sessions. Message counts can
      // transiently fall to zero during session rotation or compaction.
      // A previous sweep deleted real conversations. Reaches into server state
      // for "tidiness" — a backend-destructive optimization with no
      // user signal. Hard rule: parley never auto-deletes
      // server-side data. Stale empty rows live in the drawer until the
      // user removes them via the row menu (which has a confirm dialog).
      // On mobile, collapse the sidebar so the user sees the fresh chat —
      // otherwise the expanded drawer hides the transition and the action
      // feels like it didn't land. Desktop keeps the drawer open (session
      // browsing is a natural follow-up to starting a new chat on wider
      // screens).
      const sidebar = document.getElementById('sidebar');
      if (sidebar && window.innerWidth < 700) {
        sidebar.classList.remove('expanded');
        sidebar.classList.add('collapsed');
        sidebar.setAttribute('aria-expanded', 'false');
        document.body.classList.remove('sidebar-expanded');
      }
    };
  }

  updateSendButtonState();  // initial state

  // ── Voice input — unified composer mic ────────────────────────────────
  // ONE button (#btn-mic) drives all four voice modes. The chevron menu
  // exposes three orthogonal toggles (PTT / call / auto-send) that
  // determine what happens when the user taps or holds the mic. See
  // the mic-mode dropdown wiring further down.
  const btnMic = document.getElementById('btn-mic');

  function exitMemoMode() {
    memoActive = false;
    batchDictateOrigin = null;
    log('[mic-diag] memoActive=false (exitMemoMode)');
    // Restore the composer-actions row + put the send button back in its
    // original DOM home (last child of .composer-actions-right). The bar
    // itself is removed by memo.cleanup(). Re-query each time since the
    // composer DOM is stable but the const lived in the onclick scope.
    // Note: textarea + btnMic stay visible during memo (bottom-row-only
    // memo bar UX), so no display:'' to reset here.
    const composerEl2 = composerInput.closest('.composer');
    const actionsEl = composerEl2?.querySelector('.composer-actions') as HTMLElement | null;
    const sendHomeEl = composerEl2?.querySelector('.composer-primary') as HTMLElement | null;
    if (actionsEl) actionsEl.style.display = '';
    // Only reparent if the send button got moved into the bar (it may
    // already be in its home if memo.start failed before renderBar).
    if (sendHomeEl && composerSend.parentElement !== sendHomeEl) {
      sendHomeEl.appendChild(composerSend);
    }
    composerSend.onclick = sendTypedMessage;
    // Revert the batch-dictation accept affordance (checkmark + tooltip).
    composerSend.classList.remove('accept-mode');
    composerSend.title = `Send · ${formatHotkey('Enter')}`;
    // Clear voice-state classes on the mic button when memo dismisses.
    // .active is also flipped via voiceActive() polling indirectly, but
    // explicit removal here keeps the visual in sync without waiting.
    if (btnMic) {
      btnMic.classList.remove('active', 'listening');
    }
    updateSendButtonState();
  }

  memoOutbox.startBackgroundPollers();

  // ── Cursor-aware dictation (call=true, autoSend=false) ─────────────
  // webrtcDictate is the live-streaming + cursor-aware injection module.
  // init() binds the textarea + wires its user-input/cursor listeners.
  webrtcDictate.init(composerInput);
  // Pre-render chime WAVs at boot so primeFeedback() can unlock each
  // HTMLAudioElement synchronously inside the first call/dictate gesture
  // (offline render needs no gesture). See feedback.ts primeFeedback.
  warmFeedback();

  webrtcDictate.setStateListener((opening, error) => {
    dictateActive = opening;
    // A local-first take ended by anything but finishLive (✕, a mode switch,
    // a release-all): its recording and anchor go now. finishLive settles
    // its own take (it still needs the recording after the stop).
    if (!opening && !liveSettling) endLocalTake();
    // The dictation row: connected → the waveform; stopped → gone. ✕ while
    // it was still connecting: end the session the moment it opens.
    if (opening && liveConnectCancelled) {
      // ✕ while it was starting: end it now — no chime, no active mic.
      liveConnectCancelled = false;
      void webrtcDictate.stop();
      return;
    } else if (opening) liveRowConnected();
    else dismissLiveRow();
    // ✕ during the start gave it up: that is not an error to report.
    if (!opening && error && liveConnectCancelled) {
      liveConnectCancelled = false;
      error = undefined;
    }
    if (btnMic) {
      btnMic.classList.toggle('active', opening);
      // Clear the "actually listening" pulse on stop. It's added by the
      // bridge's {type: 'listening'} envelope when STT goes hot; we
      // proactively remove on stop so the close transition reads
      // cleanly instead of waiting for a final paint.
      if (!opening) btnMic.classList.remove('listening');
      // Local-first: recording from the first sample IS listening.
      else if (localDictation.active) btnMic.classList.add('listening');
    }
    if (error) {
      status.setStatus(`Dictate error: ${error}`, 'err');
    } else if (opening) {
      status.setStatus('Dictating — ■ or Esc stops, ↑ sends', 'live');
      // Audible "your turn" cue — same chime call mode plays from the
      // bridge's listening envelope. Dictate doesn't go through the
      // bridge so we fire it directly when the provider reports
      // opening. Matches the chime vocabulary across modes.
      try { playFeedback('listening'); } catch { /* feedback is best-effort */ }
    } else {
      status.setStatus('');
    }
    updateSendButtonState();
  });

  // ── A chat switch while the mic is still running ────────────────────
  //
  // the original rule binds a dictation to the chat recording started in,
  // which leaves one question the rule doesn't answer: what happens to
  // the RECORDER when the user walks away mid-sentence? The two modes
  // get different answers because their recorder UIs mean different
  // things, and neither answer may lose a word.
  //
  //  • BATCH (dictateRealtime off — recording bar + checkmark): KEEP
  //    RECORDING, still bound to the origin. Nothing has been
  //    transcribed yet, so stopping here would silently truncate the
  //    sentence he is in the middle of saying, and the recording bar is
  //    generic composer chrome rather than something attached to a
  //    transcript. This is also literally the flow he described: press
  //    the checkmark wherever you are, the transcript lands in the
  //    origin's draft. All we owe him is honesty about it, so the
  //    checkmark stops claiming it will fill the box in front of him.
  //
  //  • REALTIME (dictateRealtime on — words stream into the textarea
  //    live): AUTO-COMMIT, i.e. end the session as if he had tapped the
  //    mic again. Everything transcribed so far is already IN the
  //    textarea, and composerDrafts.switchTo — which runs at this same
  //    view-commit seam, immediately before this event — has just saved
  //    it into the origin's draft. So the commit is free of loss. The
  //    alternative, streaming on into a chat whose composer we refuse to
  //    write, would leave a lit mic with no visible effect anywhere: the
  //    "is it even recording?" state that voice UIs must not have. The
  //    off-origin guard in dictate.ts still catches the final a provider
  //    flushes during teardown and files it in the origin's draft.
  window.addEventListener('parley:view-committed', (ev) => {
    const chatId = (ev as CustomEvent).detail?.chatId ?? null;
    // A batch transcript still on its way belongs to the chat it was spoken
    // in: its "Transcribing…" row does not follow him (nor does ↑'s send).
    if (statusRow?.origin && chatId !== statusRow.origin) dismissDictationStatusRow();
    if (memoActive && batchDictateOrigin) {
      // Keep the checkmark honest about where it will put the words —
      // and put the promise back if he wanders home again mid-recording.
      composerSend.title = chatId === batchDictateOrigin
        ? 'Insert transcript into composer'
        : 'Save transcript to the draft of the chat you started dictating in';
      const stopBtn = composerBox?.querySelector('.memo-bar .memo-stop') as HTMLElement | null;
      if (stopBtn) {
        stopBtn.title = chatId === batchDictateOrigin
          ? `Stop dictating — the words stay in the text box · ${formatHotkey('Enter')}`
          : 'Stop — the words go to the draft of the chat you started dictating in';
      }
      return;
    }
    if (!dictateActive) return;
    const origin = webrtcDictate.originId();
    if (!origin || chatId === origin) return;
    log(`[dictate] view moved off ${origin.slice(-12)} — committing the live dictation there`);
    void stopDictate();
    toast('Dictation ended — saved as a draft in the chat you started it in');
  });

  // ── Composer voice dispatch ─────────────────────────────────────────
  //
  // Two-button split (2026-05): btn-mic owns memo + dictation, btn-call
  // owns calls. Each button has its own settings:
  //
  //   btn-mic:  settings.streaming    false=memo,           true=dictation
  //             settings.micAutoSend  false=land in composer, true=auto-send
  //
  //   btn-call: settings.realtime     false=turn-based,     true=WebRTC
  //             settings.tts          false=stream mode,    true=talk mode
  //                                                         (call-only)
  //
  // The four primitives below (startMemo, startDictate, startListen,
  // startCallStream) are mode-pure; the dispatch helpers (startMicMode,
  // startCallMode) read the relevant settings AT TAP TIME so flipping
  // the menu mid-session takes effect on the next tap without a
  // teardown. Each primitive is idempotent: starting a mode while the
  // mic is held by another mode tears that mode down first.

  /** Start memo mode (recording bar + MediaRecorder → blob).
   *  Returns false if mic acquisition fails. autoSend determines whether
   *  the resulting transcript routes via composer or auto-dispatches —
   *  threaded into handleMemoResult / flushOutbox.
   *
   *  UI shape: only the BOTTOM row of the composer swaps to the waveform
   *  bar. The textarea above stays visible (existing typed text remains
   *  in view; on memo completion the transcript appends at the cursor
   *  for autoSend=false, or appends + sends together for autoSend=true).
   *  The send button is moved into the memo bar so it stays right-anchored. */
  async function startMemo(
    autoSend: boolean,
    dictateToComposer = false,
    initialCursor: number | null = null,
  ): Promise<void> {
    if (refuseDuringMeeting()) return;
    if (memoActive) return;
    if (dictateActive) await webrtcDictate.stop();
    if (webrtcControls.isOpen()) await webrtcControls.closeIfOpen('start-memo');
    // Batch dictation: register the composer insertion anchor NOW, at
    // recording start (the cursor captured at the mic gesture site).
    // The transcript can land seconds — or, via the durable outbox
    // retry, minutes — later; the anchor slides with edits in between
    // so the text lands where the utterance was aimed, not wherever
    // the caret sits at flush time.
    const dictateAnchorId = dictateToComposer ? composer.createAnchor(initialCursor) : null;
    // …and BIND THE DICTATION to the chat it is being spoken into, at the
    // same instant. The anchor answers "where in the box"; this answers
    // "whose box" — and unlike the anchor it rides the durable queue row,
    // so it still holds when the transcript arrives after a reload. Every
    // delivery for this recording (the checkmark, a chunked retry, the
    // outbox drain minutes later) routes on it. See dictationBinding.ts.
    const dictateOrigin = dictateToComposer ? dictationBinding.captureOrigin() : null;
    batchDictateOrigin = dictateOrigin;
    // iOS AVAudioSession prep: prepareForCapture before getUserMedia.
    primeAudio(player);
    audioSession.prepareForCapture();
    memoActive = true;
    log('[mic-diag] memoActive=true (startMemo)');
    // Batch dictation (dictateToComposer) draws the DICTATION ROW (2026-12-17,
    // the iPhone app's): ✕ · waveform · timer · ■ · ↑. ■ finishes the
    // recording and drops the clean transcript into the composer at the
    // caret — no send, never a voice-memo card; ↑ does the same and sends
    // once the words are in. The send button stays home (hidden with the
    // actions row); its onclick is ■ so Enter / stopVoice keep finishing.
    dismissDictationStatusRow();
    updateSendButtonState();
    let batchFinishing = false;
    const finishBatch = async (send: boolean) => {
      if (batchFinishing) return;
      batchFinishing = true;
      memo.setStatus('Transcribing…');
      const { audioBlob, durationMs } = await memo.stop();
      exitMemoMode();
      if (!audioBlob) return;
      // "Transcribing…" stays in the row until the words are in (or this
      // attempt gives up — the durable outbox keeps retrying as always).
      await transcribeDictationClip(audioBlob, durationMs, dictateAnchorId, dictateOrigin, send);
    };
    composerSend.onclick = async () => {
      if (composerSend.disabled) return;
      if (dictateToComposer) { await finishBatch(false); return; }
      composerSend.disabled = true;
      try {
        const { audioBlob, durationMs } = await memo.stop();
        exitMemoMode();
        await memoOutbox.handleMemoResult(audioBlob, durationMs, autoSend, 'composerSend.click');
      } finally {
        composerSend.disabled = false;
      }
    };
    const mount = enterComposerBarMount();
    // Hide composer-actions synchronously alongside the bar mount so
    // there's no frame where both stack in the flex column (the brief
    // "extra row" composer jump). The bar itself mounts inside
    // memo.start() before any await — see memo.ts:67 — so the user
    // never sees an empty composer; the bar's empty-waveform shows
    // until the analyser attaches. (Reverts the deferred-hide rationale
    // from 2026-05-05.) exitMemoMode restores it on failure.
    mount?.hide();
    const ok = await memo.start({
      container: mount?.container,
      insertBefore: mount?.insertBefore || composerSend,
      // The dictation row has its own ■ and ↑; a memo relocates the send button.
      sendBtn: dictateToComposer ? null : composerSend,
      dictation: dictateToComposer
        ? { mode: 'batch', onStop: () => { void finishBatch(false); }, onSend: () => { void finishBatch(true); } }
        : undefined,
      onDone: (audioBlob) => {
        exitMemoMode();
        if (dictateToComposer) {
          void memoOutbox.transcribeToComposer(audioBlob, undefined, dictateAnchorId, dictateOrigin);
        } else {
          memoOutbox.handleMemoResult(audioBlob, undefined, autoSend, 'memo.onDone');
        }
      },
      onCancel: () => {
        // Recording discarded — nothing will consume the anchor.
        composer.releaseAnchor(dictateAnchorId);
        exitMemoMode();
      },
    });
    if (!ok) {
      composer.releaseAnchor(dictateAnchorId);
      exitMemoMode();
      status.setStatus('Mic not available', 'err');
      return;
    }
  }

  /** Start cursor-aware live dictation (call=true, autoSend=false).
   *
   *  `initialCursor` is the textarea selectionStart captured at the
   *  user's gesture site (mic-button pointerdown / hotkey handler)
   *  BEFORE focus shifted off the textarea. Without it, the first
   *  interim's anchor capture reads selectionStart on a possibly-
   *  blurred textarea — which on iOS Safari can return 0 (text lands
   *  at start) or value.length (text lands at end), and the visible
   *  caret then jumps to whatever setCursor was given. See dictate.ts
   *  ensureAnchor for the full anchor-source priority chain. */
  async function startDictate(initialCursor: number | null = null): Promise<void> {
    if (refuseDuringMeeting()) return;
    // One take at a time: not while one is starting (its row is up) or a
    // finished one is still settling.
    if (dictateActive || liveRow || liveSettling) return;
    if (memoActive) return;
    // Realtime dictation OFF: record the whole utterance and batch one
    // /transcribe on stop, dropping the clean transcript into the
    // composer without auto-send. Reuses the memo/outbox pipeline —
    // startMemo(false) appends text and never submits. Fixes long-form
    // over-punctuation from per-pause streaming finals (#112).
    if (!settings.get().dictateRealtime) {
      await startMemo(false, /* dictateToComposer */ true, initialCursor);
      return;
    }
    // streamingEngine === 'local' uses browser Web Speech (Chrome/Safari);
    // it's typically reachable even when navigator.onLine reports false
    // since most browsers cache enough to keep recognising. Skip the
    // memo fallback for the local engine — fall through to the speech
    // start, which throws cleanly if Web Speech is genuinely unavailable.
    // Offline is no reason to leave live dictation (2026-12-25): the server
    // engine records locally whatever the network does, and a take the
    // socket never reaches goes to the batch route at stop.
    // A call holds the microphone: end it first, as the other mic modes do
    // (browser speech recognition runs beside a call and needs no capture).
    if (settings.get().streamingEngine !== 'local' && webrtcControls.isOpen()) await webrtcControls.closeIfOpen('start-dictate');
    primeAudio(player);
    primeFeedback();
    audioSession.prepareForCapture();
    // The dictation row takes the composer's bottom row at once, saying
    // "Starting…" until the microphone delivers; the text box stays editable.
    showLiveRow();
    // Where a local-first take's words land if they arrive by the batch
    // route (no live words reached the box): the caret at the gesture,
    // slid across edits until then — as batch dictation does.
    composer.releaseAnchor(liveAnchor);
    liveAnchor = composer.createAnchor(initialCursor);
    try {
      // Engine selector — server (default) routes the WebRTC bridge;
      // local uses the in-browser SpeechRecognition path. Both are
      // STTProvider impls so dictate.ts's cursor-aware splice machine
      // stays the single owner of the textarea state.
      const provider = browserDictate.pickStreamingProvider();
      const chatId = switchCtl.viewedId() || backend.getCurrentSessionId?.() || null;
      await webrtcDictate.start({
        sessionId: chatId,
        chatId,
        // Bind at record start, same rule as the batch path. Separate
        // from `chatId` above on purpose: that one addresses the BRIDGE
        // session and reads viewedId(), while the binding must read
        // focusedId() — a tap that hasn't committed its transcript yet
        // is already the chat the user is dictating into.
        originChatId: dictationBinding.captureOrigin(),
        initialCursor,
        provider,
      });
    } catch (e: any) {
      diag('dictate start failed', e?.message);
      dismissLiveRow();
      // ✕ while the microphone was still opening: given up, not failed.
      if (e?.name === 'AbortError') return;
      status.setStatus(`Dictate failed: ${e?.message ?? e}`, 'err');
    }
  }

  /** Stop live dictation NOW, keeping the words as they stand (chat
   *  switch, mode changes). The row's ■ / ↑ go through finishLive. */
  async function stopDictate(): Promise<void> {
    if (!dictateActive) return;
    if (localDictation.active) {
      // A second Esc while finishing: stop waiting for the socket. The live
      // words stay; audio they do not cover goes to the batch route.
      if (webrtcDictate.isFinishing()) { liveStopWaiting = true; localDictation.abandonFinish(); return; }
      // Audio the live text does not cover yet (link behind, down, or never
      // up): finish instead of dropping it.
      if (localDictation.needsFinish()) { await finishLive(false); return; }
    }
    await webrtcDictate.stop();
  }

  // ── The dictation row (2026-12-17, the iPhone app's) ────────────────
  //
  // While dictating, live or recorded, the text box stays where it is and
  // stays editable; the composer's bottom row becomes ✕ · waveform · timer ·
  // ■ · ↑ (recorderBar's dictation layout). Batch dictation's row lives in
  // memo.ts (startMemo); the live one is mounted here, plus a status-only
  // row ("Transcribing…") while a batch transcript is on its way.

  /** How long the batch row waits for its transcript before it steps aside
   *  (the durable outbox keeps retrying; ↑ then no longer sends). */
  const BATCH_ROW_MAX_WAIT_MS = 45_000;
  /** Two-pass: how long Stop/Send wait for the one-pass transcript. */
  const TWO_PASS_TIMEOUT_MS = 12_000;
  let liveRow: { bar: ReturnType<typeof recorderBar.mount>; restore: () => void; analyserTimer: ReturnType<typeof setTimeout> | null } | null = null;
  /** ✕ pressed while two-pass was finishing: no send afterwards. */
  let liveSendCancelled = false;
  /** A send asked for while two-pass was already finishing (Enter after ■). */
  let liveSendAfterFinish = false;
  /** ✕ pressed while the live row still said "Starting…". */
  let liveConnectCancelled = false;
  /** Local-first take (2026-12-24): the composer anchor its batch-route words
   *  land at, finishLive settling it, ✕ dropping it while it finished. */
  let liveAnchor: number | null = null;
  let liveSettling = false;
  let liveTakeDropped = false;
  /** A second Esc while finishing: keep the live words, batch only what
   *  they do not cover. */
  let liveStopWaiting = false;

  /** Forget the local-first take's recording and anchor. */
  function endLocalTake(): void {
    composer.releaseAnchor(liveAnchor);
    liveAnchor = null;
    localDictation.discard();
  }

  /** Transcribe a finished dictation's recording through the batch route
   *  (memoOutbox: durable, retried, lands after a reload as a memo does),
   *  with the status row saying "Transcribing…"; ↑ sends once it lands. */
  async function transcribeDictationClip(audioBlob: Blob, durationMs: number | undefined,
    anchorId: number | null, origin: string | null, send: boolean): Promise<void> {
    const row = showDictationStatusRow('Transcribing…', origin);
    let settled = false;
    const done = (landed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(cap);
      const wanted = send && !row.cancelled;
      row.dismiss();
      if (wanted && landed && dictationBinding.captureOrigin() === origin) sendTypedMessage();
    };
    const cap = setTimeout(() => done(false), BATCH_ROW_MAX_WAIT_MS);
    row.onCancel = () => done(false);
    await memoOutbox.transcribeToComposer(audioBlob, durationMs, anchorId, origin, done);
  }

  /** After a local-first take finished (dictate.finish ran and stopped):
   *  the bridge's transcript of the complete take is in, or the recording
   *  goes to the batch route. Nothing spoken is dropped (2026-12-25):
   *    - the words' passage is untouched → the complete transcript (socket's
   *      or batch) takes its place, in the composer or, after a chat switch,
   *      in the origin's draft;
   *    - he edited it, or he stopped waiting with live words that covered
   *      the take → the live words stay, and only audio they do not cover
   *      (from their coverage mark, with a short overlap) is transcribed and
   *      added after them. */
  async function settleLocalTake(wantSend: boolean, origin: string | null, finished: 'replaced' | 'kept' = 'kept'): Promise<void> {
    const outcome = localDictation.outcome();
    const dropped = liveTakeDropped;
    const stopWaiting = liveStopWaiting;
    liveTakeDropped = false;
    liveStopWaiting = false;
    let anchor = liveAnchor;
    liveAnchor = null;
    const onScreen = !origin || dictationBinding.captureOrigin() === origin;
    const range = webrtcDictate.passageRange();
    const finish = () => { if (wantSend && onScreen) sendTypedMessage(); };
    if (dropped) { composer.releaseAnchor(anchor); localDictation.discard(); return; }
    if (outcome?.text != null) {
      // Off screen with word times: the complete take placed by its stamps in
      // the origin's draft (the dictation's segments describe that text) —
      // whatever the live words were, nothing spoken is lost.
      const placed = finished !== 'replaced' && !onScreen && origin && outcome.words
        ? webrtcDictate.placeFinalInText(composerDrafts.getDraft(origin), { text: outcome.text, words: outcome.words }) : null;
      if (outcome.hadWords || finished === 'replaced' || placed !== null) composer.releaseAnchor(anchor);
      if (finished === 'replaced') {
        // dictate.finish placed it in the composer, by its stamps.
      } else if (placed !== null && origin) {
        composerDrafts.replaceDraft(origin, placed);
      } else if (!outcome.hadWords) {
        // No live words: no passage. It lands at the take's anchor (or the origin's draft).
        if (outcome.text) dictationBinding.deliver(outcome.text, { originChatId: origin, anchorId: anchor });
        else composer.releaseAnchor(anchor);
      } else if (!onScreen && origin && range) {
        // dictate.finish could not swap it in: the passage is in the origin's draft now.
        replaceInDraft(origin, range, outcome.text);
      }
      localDictation.discard();
      finish();
      return;
    }
    // The socket could not deliver: the batch route.
    let from = 1;
    if (outcome?.hadWords) {
      const keepLive = stopWaiting && outcome.backlogAtStopMs <= 300 ? 'all' : !range || stopWaiting ? 'tail' : 'replace';
      if (keepLive === 'all') {
        log('[dictate] stopped waiting; the live words covered the take — keeping them');
        composer.releaseAnchor(anchor);
        localDictation.discard();
        finish();
        return;
      }
      if (keepLive === 'tail') {
        // The live words stay; transcribe what they do not cover, and add it after them.
        from = Math.max(1, outcome.coveredSeq - TAIL_OVERLAP_FRAMES + 1);
        composer.releaseAnchor(anchor);
        // (Several carets this take: after the newest one's words — the
        // uncovered audio is the latest speech, spoken where he went last.)
        anchor = onScreen ? composer.createAnchor(range ? range.end : webrtcDictate.tailPosition() ?? composerInput.value.length) : null;
      } else {
        composer.releaseAnchor(anchor);
        const at = onScreen ? webrtcDictate.clearPassage() : (origin ? replaceInDraft(origin, range!, '') : null);
        anchor = onScreen && at !== null ? composer.createAnchor(at) : null;
      }
    }
    const recording = localDictation.recording(from);
    localDictation.discard();
    if (!recording) { composer.releaseAnchor(anchor); finish(); return; }
    log(`[dictate] the socket could not finish (${outcome?.miss ?? 'no outcome'}) — `
      + `${from > 1 ? `the audio after the live words (from ${((from - 1) / 50).toFixed(1)} s)` : 'the complete recording'}`
      + ` (${Math.round(recording.durationMs / 100) / 10} s) goes to the batch route`);
    if (!onScreen) {
      // He moved to another chat: the words go to the origin's draft when
      // they arrive (durable, as a memo), and this chat's row stays his.
      toast('Transcribing your dictation — it will land in the draft of the chat you started it in');
      void memoOutbox.transcribeToComposer(recording.blob, recording.durationMs, null, origin);
      return;
    }
    await transcribeDictationClip(recording.blob, recording.durationMs, anchor, origin, wantSend);
  }

  /** Swap [range) of an off-screen chat's draft (the dictation's passage,
   *  saved there by the chat switch) for `text`, fitted as two-pass fits it.
   *  Returns where the passage began, or null when the draft no longer
   *  holds it where it was. */
  function replaceInDraft(chatId: string, range: { start: number; end: number }, text: string): number | null {
    const draft = composerDrafts.getDraft(chatId);
    if (range.end > draft.length) return null;
    let next: string;
    if (text) {
      const r = replaceDictated(draft, range.start, range.end, text, composer.dictationVocabulary());
      if (!r) return null;
      next = draft.slice(0, range.start) + r.insert + draft.slice(range.end);
    } else {
      next = draft.slice(0, range.start) + draft.slice(range.end);
    }
    composerDrafts.replaceDraft(chatId, next);
    return range.start;
  }

  function showLiveRow(): void {
    dismissDictationStatusRow();
    liveConnectCancelled = false;
    if (liveRow) return;
    const mount = enterComposerBarMount();
    if (!mount) return;
    const bar = recorderBar.mount({
      container: mount.container,
      insertBefore: mount.insertBefore,
      onCancel: () => { void cancelLive(); },
      dictation: {
        mode: 'live',
        status: 'Starting…',
        onStop: () => { void finishLive(false); },
        onSend: () => { void finishLive(true); },
      },
    });
    mount.hide();
    liveRow = { bar, restore: mount.restore, analyserTimer: null };
  }

  /** Recording: drop "Starting…" and drive the waveform from the LOCAL
   *  microphone (it moves with no connection at all). A local-first take's
   *  link state shows quietly beside it; the recording never waits on it. */
  function liveRowConnected(): void {
    if (!liveRow) showLiveRow();
    const row = liveRow;
    if (!row) return;
    row.bar.setStatus(null);
    if (localDictation.active) {
      const show = (state: string) => {
        if (liveRow !== row) return;
        const offline = state === 'offline';
        row.bar.setNote(offline ? 'Offline — still recording' : state === 'catching-up' ? 'Catching up…' : null, offline ? 'warn' : 'quiet');
        // The amber pulse of a reconnecting dictation follows the mic button.
        btnMic?.classList.toggle('reconnecting', offline);
      };
      localDictation.onLinkState(show);
      show(localDictation.linkState());
      localDictation.onLimit(() => {
        toast('Dictation reached its length limit — stopped');
        void finishLive(false);
      });
      // A bridge lost the take and replays it from the start: its words
      // rebuild the passage (as on the iPhone), so the old ones go.
      localDictation.onRestart(() => webrtcDictate.clearPassage() !== null);
    }
    let tries = 0;
    const attach = () => {
      row.analyserTimer = null;
      if (liveRow !== row) return;
      // Local-first: the analyser on the capture's own context (nothing left
      // behind on the shared one).
      const own = localDictation.analyser();
      const stream = own ? null : webrtcConnection.getMicStream();
      const analyser = own ?? (stream ? getMicAnalyser(stream, 256) : null);
      if (analyser) { row.bar.attachAnalyser(analyser); return; }
      if (++tries < 25) row.analyserTimer = setTimeout(attach, 200);
    };
    attach();
  }

  function dismissLiveRow(): void {
    const row = liveRow;
    if (!row) return;
    liveRow = null;
    localDictation.onLinkState(null);
    localDictation.onLimit(null);
    localDictation.onRestart(null);
    btnMic?.classList.remove('reconnecting');
    if (row.analyserTimer) clearTimeout(row.analyserTimer);
    row.bar.destroy();
    row.restore();
    updateSendButtonState();
  }

  /** ■ (send=false) and ↑ (send=true) on the live row; Esc; Enter and the
   *  send paths while dictating. Two-pass on: the mic goes quiet, the row
   *  says "Finishing…", and the one-pass transcript replaces the live words
   *  (dictate.finish) before the send. Off: stop and send at once. */
  async function finishLive(send: boolean): Promise<void> {
    if (!dictateActive) return;
    if (webrtcDictate.isFinishing()) { if (send) liveSendAfterFinish = true; return; }
    const origin = webrtcDictate.originId();
    const local = localDictation.active;
    // Two-pass off: stop and send at once — unless a local-first take holds
    // audio the live words do not cover yet; that is finished first (the
    // bridge's own finals of the complete take, or the batch route).
    if (settings.get().dictationTwoPass === false && !(local && localDictation.needsFinish())) {
      void webrtcDictate.stop();
      if (send) sendTypedMessage();
      return;
    }
    liveSendCancelled = false;
    liveSendAfterFinish = false;
    liveTakeDropped = false;
    liveStopWaiting = false;
    liveSettling = local;
    liveRow?.bar.setNote(null);
    liveRow?.bar.setStatus(local && localDictation.backlogMs() > 1000 ? 'Catching up…' : 'Finishing…');
    let finished: 'replaced' | 'kept' = 'kept';
    try {
      finished = await webrtcDictate.finish({ timeoutMs: TWO_PASS_TIMEOUT_MS });
    } finally {
      liveSettling = false;
    }
    // A chat switch meanwhile ended the dictation there: never send the
    // composer of the chat now on screen.
    const wantSend = (send || liveSendAfterFinish) && !liveSendCancelled;
    liveSendAfterFinish = false;
    if (local) { await settleLocalTake(wantSend, origin, finished); return; }
    if (wantSend && (!origin || dictationBinding.captureOrigin() === origin)) sendTypedMessage();
  }

  /** ✕: stop and drop the phrase still in progress (finished ones stay).
   *  While two-pass is finishing: give up on it, keep the live words. */
  async function cancelLive(): Promise<void> {
    if (!dictateActive) {
      // Still starting: take the row down now; the session ends as it opens.
      // A microphone prompt can hold that open-ended: give the start up.
      liveConnectCancelled = true;
      dismissLiveRow();
      localDictation.abortStart();
      return;
    }
    if (webrtcDictate.isFinishing()) {
      liveSendCancelled = true;
      // A local-first take: ✕ drops it (no batch transcript follows).
      liveTakeDropped = true;
      if (localDictation.active || liveSettling) localDictation.abandonFinish();
      await webrtcDictate.stop();
      return;
    }
    await webrtcDictate.cancel();
  }

  /** The status-only row a finished batch dictation shows while its
   *  transcript is on the way. ✕ stops waiting (the text still lands). */
  type StatusRow = { origin: string | null; cancelled: boolean; onCancel: (() => void) | null; dismiss: () => void };
  let statusRow: StatusRow | null = null;
  function showDictationStatusRow(text: string, origin: string | null): StatusRow {
    dismissDictationStatusRow();
    const mount = enterComposerBarMount();
    let gone = false;
    const row: StatusRow = {
      origin,
      cancelled: false,
      onCancel: null as (() => void) | null,
      dismiss: () => {
        if (gone) return;
        gone = true;
        if (statusRow === row) statusRow = null;
        bar?.destroy();
        mount?.restore();
        updateSendButtonState();
      },
    };
    const bar = mount ? recorderBar.mount({
      container: mount.container,
      insertBefore: mount.insertBefore,
      onCancel: () => { row.cancelled = true; const cb = row.onCancel; row.dismiss(); cb?.(); },
      dictation: { mode: 'batch', status: text, onStop: () => {}, onSend: () => {} },
    }) : null;
    mount?.hide();
    statusRow = row;
    return row;
  }
  function dismissDictationStatusRow(): void {
    if (!statusRow) return;
    const row = statusRow;
    row.cancelled = true;
    const cb = row.onCancel;
    row.dismiss();
    cb?.();
  }

  /** Start live chat-bubble streaming (call=true, autoSend=true). The
   *  existing webrtcControls + dictation.ts wiring handles the rest:
   *  silence/commit-phrase auto-dispatch, user/agent bubble rendering. */
  async function startCallStream(): Promise<void> {
    if (refuseDuringMeeting()) return;
    if (memoActive) return;
    if (dictateActive) await webrtcDictate.stop();
    if (webrtcControls.isOpen()) return;
    // Prime audio inside the gesture (pointerdown → startVoice →
    // startCallStream) — without this the shared AudioContext stays
    // null on iOS and feedback.ts falls back to a suspended private
    // ctx. Result: the bridge's first {type:'listening'} envelope
    // arrives but playFeedback('listening') silently no-ops on iOS.
    // Symmetric with startMemo/startDictate which already prime.
    primeAudio(player);
    // Unlock the chime elements in-gesture too — the call-start
    // 'listening' cue fires async from the bridge envelope, after the
    // user-activation window may have closed (see feedback.ts).
    primeFeedback();
    // Stop any text-mode TTS playback before the WebRTC peer track
    // takes over the speaker — otherwise the two compete on the
    // same audio output.
    cancelReplyTts();
    audioSession.prepareForCapture();
    // openCall picks the mode per the user's settings.tts preference at
    // open time — same behavior as the old toolbar mic, just invoked
    // from the composer.
    //
    // Talk mode requires bridge-side TTS over the WebRTC peer track.
    // When ttsEngine === 'local' (browser speechSynthesis), the bridge
    // wouldn't be the audio source — there's nothing for the call's
    // outbound audio path to carry. Force stream mode in that case so
    // the user gets text replies + can use the per-bubble play button
    // (which honors ttsEngine='local'). Set 2026-05-03 v0.401.
    //
    // The call style picked on this device (callStyle.ts) decides the
    // mode: realtime → live (docs/LIVE_VOICE.md), turn-based transcribed
    // live → talk/stream.
    const st = settings.get() as any;
    const mode = (await callStyle.resolveCall(st)).mode ?? callStyle.liveTurnMode(st);
    if (settings.get().callOffRecord && mode !== 'live') return;
    try {
      await webrtcControls.openCall(mode);
    } catch (e: any) {
      diag('call open failed', e?.message);
    }
  }

  async function stopCallStream(): Promise<void> {
    if (!webrtcControls.isOpen()) return;
    await webrtcControls.closeIfOpen('stop-call-stream');
  }

  // ── Listen mode (turn-based handsfree) ─────────────────────────────
  // Listen is the third handsfree mic mode: records locally with
  // MediaRecorder (like memo), commits the buffered blob to /transcribe
  // on silence (Phase 1) or sendword (Phase 2), drops the transcript
  // into the composer, auto-submits, then re-arms after reply playback.
  // Lives alongside Talk/Stream — never replaces them.
  let listenActive = false;
  async function startListen(): Promise<void> {
    if (refuseDuringMeeting()) return;
    if (listenActive) return;
    if (memoActive) return;
    if (dictateActive) await webrtcDictate.stop();
    if (webrtcControls.isOpen()) await webrtcControls.closeIfOpen('start-listen');
    primeAudio(player);
    audioSession.prepareForCapture();
    // Mount the recorder bar via the shared helper — same place memo
    // uses, identical hide/restore semantics for the composer-actions
    // row. Reuses recorderBar.mount under the hood for visual parity.
    const mount = enterComposerBarMount();
    // Hide composer-actions synchronously alongside the bar mount so
    // there's no frame where both stack in the flex column. Same
    // rationale as startMemo — the bar's recorderBar.mount runs before
    // any await so the user sees the bar (with empty waveform) rather
    // than an empty composer.
    mount?.hide();
    // The mic is no longer moved into the bar as an "end call" button:
    // the call bar's End is the one way out (owner, box round 1). The
    // restore below still puts it back should anything have moved it.
    const btnMicOriginalParent = btnMic?.parentElement || null;
    const btnMicOriginalNextSibling = btnMic?.nextElementSibling || null;
    const restoreComposerActions = () => {
      // Restore btn-mic to its original DOM home BEFORE un-hiding the
      // composer-actions row so it's back in its slot when visible.
      if (btnMic && btnMicOriginalParent && btnMic.parentElement !== btnMicOriginalParent) {
        try { btnMicOriginalParent.insertBefore(btnMic, btnMicOriginalNextSibling); }
        catch { btnMicOriginalParent.appendChild(btnMic); }
      }
      mount?.restore();
    };
    const ok = await turnbased.start({
      barContainer: mount?.container || null,
      barInsertBefore: mount?.insertBefore || null,
      // A call's bar has no trash and no end button of its own: the call
      // bar's End above the composer is the one way out (owner, box round 1).
      barNoCancel: true,
      barRightBtn: null,
      onCommit: async (blob, reason) => {
        // Durable-first: the committed turn rides the same IDB outbox as
        // memos/dictation — memoOutbox owns transcribe (with keyterms +
        // chunking + timeout budgets), sendword strip, and auto-send.
        // The previous inline fetch here had NO timeout and NO
        // persistence: a dead connection mid-call hung the turn and
        // ending the call evaporated it (2026-06-10 regression).
        // chatId captured now so a late flush never sends cross-chat.
        try {
          const chatId = resolveOrMintSendChatId();
          await memoOutbox.transcribeListenTurn(blob, reason, chatId);
        } catch (e: any) {
          diag('listen: turn enqueue failed', e?.message);
        }
      },
      onCommitText: async (text, reason) => {
        // LOCAL streamingEngine path — turnbased.ts already ran Web
        // Speech in-browser and accumulated the transcript. No
        // /transcribe call, so the transcript can't be lost to a failed
        // upload — but the SEND still can. Sendword is stripped here
        // (text is final at commit time), then the body rides the same
        // durable outbox as server-engine turns so a dead connection
        // retains it for retry instead of evaporating it.
        let body = text;
        if (body && reason === 'sendword') {
          const { sendwordPhrase } = handsfree.getHandsfreeConfig();
          const m = handsfree.matchSendword(body, sendwordPhrase);
          if (m.matched) body = m.cleaned;
        }
        if (!body) {
          log('listen: empty local transcript, skipping send');
          return;
        }
        try {
          const chatId = resolveOrMintSendChatId();
          await memoOutbox.sendListenText(body, chatId);
        } catch (e: any) {
          diag('listen: text turn enqueue failed', e?.message);
        }
      },
      onCancel: () => {
        listenActive = false;
        if (btnMic) btnMic.classList.remove('listening-armed', 'listening');
        status.setStatus('');
      },
      onBarge: () => {
        // User spoke during TTS — PAUSE (not cancel) so the audio
        // position survives. User can then resume by clicking the
        // bubble's play button, OR talk to commit a new turn (Listen
        // re-arms via the 'paused' tts event subscribed at boot).
        // The barge bleed itself isn't shipped — the NEXT clean turn
        // is what gets committed if the user keeps talking.
        try { ttsModule.pauseReplyTts('barge'); } catch { /* noop */ }
      },
      onState: (s) => {
        if (btnMic) {
          btnMic.classList.toggle('listening-armed', s === 'armed' || s === 'committing');
          btnMic.classList.toggle('listening', s === 'armed');
        }
        if (s === 'armed') status.setStatus('Listen: armed', 'live');
        else if (s === 'committing') status.setStatus('Listen: sending…', null);
        else if (s === 'playing') status.setStatus('Listen: speaking…', null);
        else if (s === 'cooldown') status.setStatus('Listen: re-arming…', null);
        else if (s === 'idle') {
          status.setStatus('');
          // Restore the composer-actions row that startListen hid so
          // the recorder bar could take its place. Tied to the 'idle'
          // transition (single point) so it covers every teardown
          // path: trash button, stopListen, mic-error fallback.
          restoreComposerActions();
        }
        // Wake-lock follows call state — release on idle, acquire on
        // armed/committing/playing/cooldown if user has the toggle on.
        evaluateWakeLock();
      },
    });
    if (!ok) {
      listenActive = false;
      restoreComposerActions();
      status.setStatus('Mic not available', 'err');
      return;
    }
    listenActive = true;
  }

  function stopListen(): void {
    if (!listenActive) return;
    listenActive = false;
    turnbased.stop();
    // Clear ALL voice-state classes — .active is added synchronously
    // on pointerdown (line ~2235) for immediate red-circle feedback,
    // but Listen's path doesn't go through the call/dictate cleanup
    // that normally removes it. Without explicit removal here, the
    // mic button stays red after Listen disarms even though the
    // micState is correctly 'idle'.
    if (btnMic) btnMic.classList.remove('listening-armed', 'listening', 'active');
  }

  // Voice coordination layer (extracted to src/voiceController.ts). Created
  // here — after composerSend + every mode start/stop fn exists — so the
  // factory's deps are all in scope. The state flags stay boot-scope locals
  // (mutated by many non-voice sites), read via live getters; memoActive is
  // also written by releaseCaptureIfActive, so it's plumbed via a setter.
  // Const-aliased back to the original names so every call site (all inside
  // runtime callbacks, hence TDZ-safe) stays unchanged.
  const voiceCtl = createVoiceController({
    getMemoActive: () => memoActive,
    setMemoActive: (v) => { memoActive = v; },
    getDictateActive: () => dictateActive,
    getListenActive: () => listenActive,
    webrtcControls,
    webrtcDictate,
    memo,
    composerSend,
    // A stop from the mic gesture / hotkey is the row's ■ (two-pass aware).
    stopDictate: () => finishLive(false),
    stopCallStream,
    stopListen,
    startDictate,
    startMemo,
    log,
  });
  const voiceActive = voiceCtl.voiceActive;
  const stopVoice = voiceCtl.stopVoice;
  const startMicMode = voiceCtl.startMicMode;
  releaseCaptureIfActive = () => {
    // A live dictation still starting holds the capture slot too.
    if (liveRow && !dictateActive) void cancelLive();
    voiceCtl.releaseCaptureIfActive();
  };

  // Test hook (mirrors window.__listen): lets smokes drive the mic
  // dispatch without synthesizing the pointer gesture. Used by
  // dictate-realtime-toggle to prove a 'tap' routes to memo (batch
  // /transcribe → composer) when settings.dictateRealtime is off.
  // Optional `cursor`: the caret the gesture site would have captured.
  (window as any).__micDispatch = (gesture: 'tap' | 'hold', cursor?: number | null) => startMicMode(gesture, cursor ?? null);

  /** Call-button dispatch, by this device's call style (callStyle.ts):
   *  turn-based → a WebRTC call transcribed live (talk if speak-replies is
   *  on, else stream) or, with Live transcription off, Listen (the whole
   *  turn recorded, transcribed when you stop); realtime → a WebRTC live
   *  call held by the speech model. A box with only a duplex server starts
   *  realtime: nothing here needs streaming speech-to-text for it. */
  // Re-entrancy guard: rapid btn-call taps during the cold-start audio-
  // session prime (~1.5s) used to spawn parallel startListen chains, each
  // creating its own MediaStream — only the last was tracked. Field
  // repro 2026-05-05: 3 taps → 3 "capture: acquired by listen" entries +
  // visible duplicate recorder bars, mic held by extras after end. The
  // capture.ts pendingOwner reservation now blocks the dupe streams
  // defensively; this guard prevents the racing chains from being kicked
  // off in the first place. Symmetric with controls.ts's btn-call disable
  // for WebRTC's requesting-mic/connecting states (turn-based listen
  // doesn't go through that state machine, hence this layer).

  async function startCallMode(): Promise<void> {
    if (refuseDuringMeeting()) return;
    if (callOpening) return;
    callOpening = true;
    try {
      // Don't start a Turn-based agent turn before a synced privacy choice arrives.
      await settings.whenSynced();
      const { style, mode } = await callStyle.resolveCall(settings.get() as any);
      if (settings.get().callOffRecord && mode !== 'live') {
        toast('Off the record requires Realtime.', 'err');
        return;
      }
      log('[call] style', style, 'mode', mode ?? 'listen');
      if (mode === null) await startListen();
      else await startCallStream();
    } finally {
      callOpening = false;
    }
  }

  /** Read the current composer cursor position. Called BEFORE focus
   *  shifts off the textarea (mic-button pointerdown, hotkey handler)
   *  so the value reflects the user's intended insertion point. Returns
   *  null if the textarea has never been focused / has no selection
   *  data — dictate.ts will fall back gracefully. */
  function captureComposerCursor(): number | null {
    try {
      // Live read first — works when the textarea is still focused at
      // gesture time. On at least some browsers, button mousedown
      // shifts focus before our pointerdown handler runs, so by the
      // time we read selectionStart the textarea is blurred and the
      // value can be stale (0, value.length, or null depending on
      // browser). Fall back to composer.getLastCaret(), which is
      // tracked via a global selectionchange listener and reflects the
      // user's actual last-set caret position regardless of focus.
      if (document.activeElement === composerInput) {
        const ss = composerInput.selectionStart;
        if (typeof ss === 'number') return ss;
      }
      return composer.getLastCaret();
    } catch {
      return null;
    }
  }

  // ── Mic button — gesture-detected tap-vs-hold state machine ────────
  if (btnMic) {
    // Single gesture, mode auto-detected from press duration. No user
    // setting; the press itself reveals intent. State machine:
    //
    //   IDLE
    //     pointerdown → start recording, t0=now, state=RECORDING
    //
    //   RECORDING (mode pending)
    //     pointerup: dur = now - t0
    //       dur < TAP_THRESHOLD_MS → state=RECORDING_TOGGLE (keep running,
    //         next tap stops). Drag-to-discard NOT reachable here — the
    //         gesture surface ended on release; user must use the
    //         trash button on the memo bar to discard a toggled memo.
    //       dur ≥ TAP_THRESHOLD_MS → finalize (send/dispatch), state=IDLE
    //     pointercancel/leave-mid-press → treat as pointerup
    //
    //   RECORDING_TOGGLE
    //     pointerdown → finalize (send), state=IDLE
    //     pointerup → no-op (the click that started this state ALSO fires
    //       a pointerup; we ignore it once we've transitioned)
    //
    // While in RECORDING (HOLD path), the existing waveform-as-button
    // drag-to-discard gesture stays live: pointer-capture on the mic
    // button means pointermove/pointerup route here even when the
    // finger drifts onto the memo bar. Drag the finger ANY direction
    // (up/down/left/right) past the memo bar's padded bounds →
    // discard-armed; release in red → discard. The bar itself is the
    // "still recording" zone; outside the padded rect arms discard.
    // 200ms originally — too tight for a deliberate "tap" gesture
    // (natural finger lift takes ~250ms). Was 350ms (iOS long-press
    // range) but felt laggy in regression; 280 splits the
    // difference: PTT triggers crisply for deliberate holds while
    // ~250ms tap-releases still classify as taps. If you start hitting
    // "I tapped to toggle but it recorded" misfires, bump back up.
    const TAP_THRESHOLD_MS = 280;

    type MicState = 'idle' | 'recording' | 'recording_toggle';
    let micState: MicState = 'idle';
    let pressStartedAt = 0;
    /** Time the gesture machine entered `recording_toggle`. A second
     *  pointerdown within TOGGLE_STOP_GUARD_MS of this is treated as
     *  an accidental double-tap (browser autoclick / fast user) and
     *  ignored — otherwise rapid double-clicks finalize a sub-second
     *  empty memo. Call mode dodges this because WebRTC handshake is
     *  still in flight on click 2, so its stopVoice no-ops. */
    let recordingToggleAt = 0;
    const TOGGLE_STOP_GUARD_MS = 500;
    /** True once we've classified the press as HOLD (release ≥ threshold).
     *  Distinct from micState so the drag-to-discard pointermove handler
     *  knows when the gesture surface is live. */
    let holdActive = false;
    /** Memo bar element — cached on press_down (HOLD path) so pointermove
     *  doesn't re-querySelector every frame. */
    let holdMemoBar: HTMLElement | null = null;
    /** True when the pointer is currently in the trash zone (HOLD only).
     *  Drives the red-state class swap; only transitions write to the DOM. */
    let holdDiscardArmed = false;
    /** Pointer ID currently captured for HOLD-mode drag-to-discard. */
    let capturedPointerId: number | null = null;

    /** Diagnostic: snapshot every relevant gesture-state variable at a
     *  decision site. Used to debug silent no-op press branches. */
    function diagMicState(label: string): void {
      const age = recordingToggleAt > 0 ? (performance.now() - recordingToggleAt).toFixed(0) : '-';
      log(
        '[mic-diag]', label,
        'micState=', micState,
        'memoActive=', memoActive,
        'dictateActive=', dictateActive,
        'webrtcOpen=', webrtcControls.isOpen(),
        'voiceActive=', voiceActive(),
        'recordingToggleAt_age=', age, 'ms',
        'holdActive=', holdActive,
        'capturedPointerId=', capturedPointerId,
      );
    }

    /** Padding (px) added on every side of the memo bar's bounding rect
     *  before the inside/outside test. Generous margin so a finger
     *  hovering near the bar's edge stays classified as "still
     *  recording" — no false negatives where a near-edge release
     *  accidentally discards. Once the pointer
     *  clears this padded zone in ANY direction, discard arms. */
    const MEMO_BAR_DISCARD_PADDING_PX = 40;

    /** Inside-memo-bar hit test (padded). Returns true when the pointer
     *  is inside the memo bar's bbox expanded by MEMO_BAR_DISCARD_PADDING_PX
     *  on every side. The drag-to-discard gesture arms whenever this is
     *  false, so the user can flick the finger up, down, left, or right
     *  off the bar to discard — not just leftward. */
    function isInsideMemoBar(clientX: number, clientY: number): boolean {
      if (!holdMemoBar) return false;
      const r = holdMemoBar.getBoundingClientRect();
      const pad = MEMO_BAR_DISCARD_PADDING_PX;
      return (
        clientX >= r.left - pad &&
        clientX <= r.right + pad &&
        clientY >= r.top - pad &&
        clientY <= r.bottom + pad
      );
    }

    /** Trash-icon hit test. The trash icon is inside the memo bar
     *  (so isInsideMemoBar returns true when the pointer is over it),
     *  but it's a deliberate visual affordance — users naturally slide
     *  toward the trash to discard. Discard arms on EITHER condition:
     *  pointer outside the padded memo bar, OR pointer over the trash
     *  icon. Both conditions arm discard independently. */
    function isOverTrashZone(clientX: number, clientY: number): boolean {
      const trash = holdMemoBar?.querySelector('.memo-trash') as HTMLElement | null;
      if (!trash) return false;
      const r = trash.getBoundingClientRect();
      return (
        clientX >= r.left &&
        clientX <= r.right &&
        clientY >= r.top &&
        clientY <= r.bottom
      );
    }

    /** Resolve the memo bar element after startMicMode's async setup
     *  completes (mic permission, MediaRecorder spin-up). Polls briefly
     *  to cover iOS getUserMedia latency. Only relevant for memo mode
     *  (Streaming/dictate mode has no .memo-bar). */
    function pollForMemoBar(tries: number): void {
      if ((settings.get() as any).streaming) return;  // dictate mode — no memo bar
      const bar = document.querySelector('.memo-bar') as HTMLElement | null;
      if (bar) {
        bar.classList.add('memo-bar-ptt');
        holdMemoBar = bar;
      } else if (tries > 0) {
        setTimeout(() => pollForMemoBar(tries - 1), 30);
      }
    }

    let holdActivationTimer: ReturnType<typeof setTimeout> | null = null;
    /** Composer cursor captured at pointerdown — consumed when the
     *  classify resolves (TAP → dictate uses it; HOLD → memo discards
     *  it). Stashed at module level so the pointerup handler can read
     *  the value the pointerdown handler captured. */
    let pendingInitialCursor: number | null = null;

    /** Press-down: starts recording immediately (regardless of eventual
     *  tap-vs-hold classification). The release-time duration check
     *  decides whether to keep recording or stop. */
    btnMic.addEventListener('click', () => {
      if (liveCall) toggleCallMic();
    });
    // A meeting may start between pointerdown and gesture classification.
    function refuseMicGesture(): boolean {
      if (!refuseDuringMeeting()) return false;
      micState = 'idle';
      pendingInitialCursor = null;
      btnMic.classList.remove('active');
      return true;
    }
    btnMic.addEventListener('pointerdown', (e: PointerEvent) => {
      if (refuseMicGesture()) return;
      if (liveCall) return;
      diagMicState('pointerdown ENTRY');
      // preventDefault + body.ptt-pressing as the very first acts of
      // the handler — kills iOS's native long-press selection-loupe
      // timer before it has a chance to fire (the loupe was leaking
      // text-selection from the textarea/composer area when the finger
      // landed a few px outside btn-mic's 22x22 hit zone). The
      // body.ptt-pressing class drives a global selection-disable rule,
      // so even if iOS resolves the
      // gesture target to a sibling, no text gets selected. Cleared in
      // the pointerup/pointercancel handlers below.
      try { e.preventDefault(); } catch {}
      try { document.body.classList.add('ptt-pressing'); } catch {}
      if (holdActivationTimer) { clearTimeout(holdActivationTimer); holdActivationTimer = null; }
      // Stale-state guard: if the gesture machine thinks we're in
      // recording_toggle but no voice path is actually running, the
      // memo finalized externally (Enter-in-composer, memo bar's
      // own send button, etc) without our pointerdown firing. The
      // old code path called stopVoice → no-op → user perceived
      // "click did nothing" alternating pattern. Reset to idle and
      // fall through to the normal start path.
      if (micState === 'recording_toggle' && !voiceActive()) {
        log('[mic-diag] stale recording_toggle (voice not active) — resetting to idle');
        micState = 'idle';
        recordingToggleAt = 0;
      }
      if (micState === 'recording_toggle') {
        // Second press on a tap-toggled recording — stop now, BUT only
        // if enough time has passed since toggle-start. A press within
        // ~500ms of the toggle-start is almost certainly a stray
        // double-tap, not a deliberate stop. Without this guard, two
        // fast clicks fire start+stop in <1s and produce an empty
        // memo (the "memo requires two clicks" symptom).
        const age = performance.now() - recordingToggleAt;
        if (age < TOGGLE_STOP_GUARD_MS) {
          e.preventDefault();
          log('[mic-diag] BRANCH: double-tap guard SWALLOWED press, age=', age.toFixed(0), 'ms');
          return;
        }
        e.preventDefault();
        log('[mic-diag] BRANCH: recording_toggle → stopVoice (age=', age.toFixed(0), 'ms)');
        micState = 'idle';
        void stopVoice();
        return;
      }
      if (micState !== 'idle') {
        log('[mic-diag] BRANCH: micState !== idle → SILENT NO-OP (state=', micState, ')');
        return;
      }
      // In a call the mic is the call's listening light, not a control:
      // the call bar's End is the one way out (owner, box round 1).
      if (callInProgress()) {
        e.preventDefault();
        log('[mic-diag] BRANCH: in a call → no-op (End is in the call bar)');
        return;
      }
      // Defensive: if voice somehow active without our state knowing
      // (race / external trigger), treat press as a stop request.
      if (voiceActive()) {
        e.preventDefault();
        log('[mic-diag] BRANCH: voiceActive defensive → stopVoice (memo=', memoActive, 'dict=', dictateActive, 'rtc=', webrtcControls.isOpen(), ')');
        void stopVoice();
        return;
      }
      log('[mic-diag] BRANCH: idle → press start (deferred classify)');
      pressStartedAt = performance.now();
      micState = 'recording';
      holdActive = false;
      holdDiscardArmed = false;
      holdMemoBar = null;
      capturedPointerId = e.pointerId;
      try { btnMic.setPointerCapture(e.pointerId); } catch {}
      // Immediate visual feedback (red dot) so the user sees their
      // press registered even though the actual mode-start is deferred
      // until classify (TAP vs HOLD).
      try { btnMic.classList.add('active'); } catch {}
      // Capture composer cursor BEFORE focus shifts to the mic button.
      // Reading later — after the implicit focus shift / the async
      // startVoice handshake — risks getting 0 / value.length / null
      // on iOS Safari, landing voice text at the wrong location. See
      // dictate.ts ensureAnchor for details. Stash for either branch
      // (timer-fire → memo discards it; pointerup-tap → dictate uses it).
      pendingInitialCursor = captureComposerCursor();
      log('[mic] pointerdown — pressed (t0=', pressStartedAt.toFixed(0), ', initialCursor=', pendingInitialCursor, ')');
      // Deferred-start gesture machine: don't pick a mode yet. After
      // TAP_THRESHOLD_MS, if the finger is still down, classify HOLD →
      // start memo (PTT) + activate drag-to-discard surface. If the
      // finger lifts before the timer fires, classify TAP in the
      // pointerup handler → start dictate instead. This gives us
      // gesture-driven mode selection (tap=dictate, hold=PTT memo)
      // without the cost of starting memo speculatively for every press.
      holdActivationTimer = setTimeout(() => {
        holdActivationTimer = null;
        if (micState !== 'recording') return;
        if (refuseMicGesture()) return;
        holdActive = true;
        log('[mic] HOLD threshold elapsed → start PTT memo');
        void startMicMode('hold');
        try {
          status.setStatus('Recording — release to send, drag off bar to discard', 'live');
        } catch {}
        pollForMemoBar(10);
      }, TAP_THRESHOLD_MS);
    });

    btnMic.addEventListener('pointermove', (e: PointerEvent) => {
      // Drag-to-discard surface only active during HOLD-confirmed recording
      // (the brief window between press_down and release_classified is
      // pre-classification; we'd rather not flicker the bar red during
      // a finger that's about to lift as a tap).
      if (!holdActive) return;
      if (!holdMemoBar) {
        holdMemoBar = document.querySelector('.memo-bar') as HTMLElement | null;
        if (!holdMemoBar) return;
      }
      // Discard arms on EITHER:
      //   (a) pointer leaves the padded memo-bar rect in any direction
      //       (up/down/left/right) — natural "drag away" gesture, OR
      //   (b) pointer is OVER the trash icon — deliberate visual target,
      //       user instinct is to slide toward what they want.
      // Both motifs converge on discard intent.
      const discardArmed =
        !isInsideMemoBar(e.clientX, e.clientY)
        || isOverTrashZone(e.clientX, e.clientY);
      if (discardArmed !== holdDiscardArmed) {
        holdDiscardArmed = discardArmed;
        holdMemoBar.classList.toggle('discard-armed', discardArmed);
      }
    });

    /** Press-up classifier: short → toggle (keep running); long → finalize. */
    const onPointerUp = (e: PointerEvent) => {
      diagMicState('pointerup ENTRY (' + e.type + ')');
      // Ignore pointerup events that don't correspond to a press we own.
      if (micState !== 'recording') {
        log('[mic-diag] pointerup IGNORED (state=', micState, ')');
        return;
      }

      const dur = performance.now() - pressStartedAt;
      const isCancel = e.type === 'pointercancel';
      try { btnMic.releasePointerCapture(e.pointerId); } catch {}
      capturedPointerId = null;

      const classify = dur < TAP_THRESHOLD_MS && !isCancel ? 'TAP' : 'HOLD';
      log('[mic] pointerup — dur=', dur.toFixed(0), 'ms, classify=', classify);

      if (classify === 'TAP') {
        // Pre-classify TAP: holdActivationTimer hasn't fired yet, so
        // memo never started. Cancel the timer + start dictate now.
        // The dictate session ends on second tap (handled by the
        // recording_toggle branch in pointerdown above), Esc, or Send.
        if (holdActivationTimer) {
          clearTimeout(holdActivationTimer);
          holdActivationTimer = null;
        }
        if (refuseMicGesture()) return;
        micState = 'recording_toggle';
        recordingToggleAt = performance.now();
        const cursor = pendingInitialCursor;
        pendingInitialCursor = null;
        log('[mic] TAP → start dictate (cursor=', cursor, ')');
        void startMicMode('tap', cursor);
        try {
          status.setStatus('Dictating — ■ or Esc stops, ↑ sends', 'live');
        } catch {}
        return;
      }

      // HOLD → memo started in the timer-fire branch. Finalize:
      //   pointer outside padded memo-bar rect → discard
      //   pointer still inside padded rect → send
      micState = 'idle';
      const wasDiscard = (holdActive && holdDiscardArmed) || isCancel;
      holdActive = false;
      holdDiscardArmed = false;
      const barRef = holdMemoBar;
      holdMemoBar = null;
      pendingInitialCursor = null;
      e.preventDefault();
      e.stopPropagation();
      // Defer a tick so async startVoice's MediaRecorder handshake
      // settles before we ask the same primitive to stop.
      setTimeout(() => {
        if (wasDiscard && memoActive) {
          log('memo finish: path=hold-discard (gesture released over trash zone)');
          memo.cancel();
          exitMemoMode();
        } else {
          if (barRef) barRef.classList.remove('discard-armed');
          void stopVoice();
        }
      }, 0);
    };
    btnMic.addEventListener('pointerup', onPointerUp);
    btnMic.addEventListener('pointercancel', onPointerUp);
    const cancelHoldTimer = () => {
      if (holdActivationTimer) { clearTimeout(holdActivationTimer); holdActivationTimer = null; }
    };
    btnMic.addEventListener('pointerup', cancelHoldTimer);
    btnMic.addEventListener('pointercancel', cancelHoldTimer);
    // Clear body.ptt-pressing on every press release path so the
    // global selection-disable doesn't outlive the press. iOS PWA can
    // skip pointerup if the finger leaves the screen out of bounds —
    // pointercancel fires for that case, which is why both are wired.
    const clearPttPressing = () => {
      try { document.body.classList.remove('ptt-pressing'); } catch {}
    };
    btnMic.addEventListener('pointerup', clearPttPressing);
    btnMic.addEventListener('pointercancel', clearPttPressing);
    // Safety nets — iOS WKWebView occasionally drops pointerup on
    // btnMic when the gesture overlaps with system events (e.g. mic
    // tap stopping a Listen call also triggers an audio-session
    // transition that can swallow the pointerup). The class then
    // stays on, disabling composer-input until next pointerup.
    // A mic-tap can leave ptt-pressing stuck on alongside swipe-active.
    //
    //   1. visibilitychange — return-to-foreground is a clean
    //      "user definitely isn't pressing the button anymore"
    //      signal; clear unconditionally.
    //   2. Any window pointerdown — if ptt-pressing is on but the
    //      target isn't btnMic, the user moved on. Clear.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && document.body.classList.contains('ptt-pressing')) {
        diag('[mic] safety: clearing stuck ptt-pressing on visibilitychange');
        document.body.classList.remove('ptt-pressing');
      }
    });
    window.addEventListener('pointerdown', (e: PointerEvent) => {
      if (!document.body.classList.contains('ptt-pressing')) return;
      const t = e.target as Node | null;
      if (t && btnMic.contains(t)) return;  // legitimate continued press
      diag('[mic] safety: clearing stuck ptt-pressing on stray pointerdown');
      document.body.classList.remove('ptt-pressing');
    }, { capture: true, passive: true });

    // During a Realtime call native keyboard clicks toggle mute.
    btnMic.addEventListener('keydown', (e: KeyboardEvent) => {
      if (liveCall) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (refuseDuringMeeting()) return;
      e.preventDefault();
      // Keyboard tap = same semantics as a quick tap: toggle.
      if (micState === 'recording_toggle' || voiceActive()) {
        micState = 'idle';
        void stopVoice();
      } else if (micState === 'idle') {
        micState = 'recording_toggle';
        // Reading composer cursor here is best-effort: the user is
        // tabbed onto the mic button so the textarea is blurred. On
        // browsers that preserve selectionStart across blur (most
        // desktops) we get the right value; on ones that don't, we
        // fall back to whatever ensureAnchor() can read at first
        // interim. Either way better than nothing.
        // Keyboard activation = TAP semantics (no press-and-hold via
        // Enter/Space) — start dictation.
        void startMicMode('tap', captureComposerCursor());
      }
    });

    // Esc / Enter while memo bar is up.
    document.addEventListener('keydown', (e) => {
      if (!memoActive) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        memo.stop();
        const trash = document.querySelector('.memo-trash') as HTMLButtonElement | null;
        if (trash) trash.click();
        else exitMemoMode();
      } else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        // Enter = the row's ■ (the words land, not sent); ⌘/Ctrl+Enter = ↑.
        const row = document.querySelector(e.metaKey || e.ctrlKey ? '.memo-bar .memo-send' : '.memo-bar .memo-stop') as HTMLButtonElement | null;
        if (row) row.click(); else composerSend.click();
      }
    });
  }

  // ── Call button — tap-to-toggle (no PTT, no drag-to-discard) ───────
  // Simpler than btn-mic: a call is always an explicit on/off action
  // (no "tap and hold to keep recording" ambiguity, no discard zone).
  // pointerdown is good enough; we don't need the gesture state machine.
  const btnCall = document.getElementById('btn-call') as HTMLButtonElement | null;
  /** A CALL is on (turn-based listen, or a WebRTC call the call button
   *  opened) — not mic dictation, which also opens the WebRTC peer. */
  function toggleCallMic(): void {
    webrtcConnection.toggleLiveMute();
    syncMicIcon();
  }
  function callInProgress(): boolean {
    return listenActive || (webrtcControls.isOpen() && !dictateActive);
  }
  // Touch: a long press opens the call options (Meet's pattern) instead of
  // starting a call, so on touch the call starts on RELEASE of a short
  // press. Mouse, pen-less keyboards and synthetic taps keep starting on
  // pointerdown as before (right-click opens the options there).
  const LONG_PRESS_MS = 450;
  let pressTimer: ReturnType<typeof setTimeout> | null = null;
  let pressId: number | null = null;
  const clearPress = () => { if (pressTimer) clearTimeout(pressTimer); pressTimer = null; pressId = null; };
  let swallowClickUntil = 0;
  // Registered before the menu's own outside-click handler (capture, on
  // document, in registration order), so it can stop that one click.
  document.addEventListener('click', (e) => {
    if (!swallowClickUntil || !btnCall || !btnCall.contains(e.target as Node)) return;
    const live = Date.now() < swallowClickUntil;
    swallowClickUntil = 0;
    if (live) { e.stopImmediatePropagation(); e.preventDefault(); }
  }, true);
  if (btnCall) {
    btnCall.addEventListener('pointerdown', (e) => {
      // Only a primary press starts or ends a call: a right-click (or a
      // macOS ctrl-click) opens the call options via contextmenu below
      // and must not also place or hang up the call (duplex #7).
      if (!callStyle.isCallPress(e)) return;
      if (e.pointerType === 'touch' && !webrtcControls.isOpen() && !listenActive) {
        e.preventDefault();
        clearPress();
        pressId = e.pointerId;
        pressTimer = setTimeout(() => {
          pressTimer = null;
          log('[call] long press — call options');
          // The click that follows the release must not close the menu
          // (the menu's outside-click handler would see a click on the
          // call button).
          openCallOptions();
        }, LONG_PRESS_MS);
        return;
      }
      callTap(e);
    });
    btnCall.addEventListener('pointerup', (e) => {
      if (pressId !== e.pointerId) return;
      const short = pressTimer !== null;
      clearPress();
      if (short) callTap(e);
    });
    btnCall.addEventListener('pointercancel', clearPress);
    btnCall.addEventListener('pointerleave', (e) => { if (pressId === e.pointerId && pressTimer) clearPress(); });
  }
  /** The call options popover, from the call button itself (long press,
   *  or a tap while a call is on). The click that follows the press must
   *  not close it again: the menu's outside-click handler would see a
   *  click on the call button. */
  function openCallOptions(): void {
    swallowClickUntil = Date.now() + 1500;
    const menu = document.getElementById('call-mode-menu');
    if (menu && !menu.hidden) return;
    document.getElementById('btn-call-mode')?.click();
  }
  function callTap(e: Event): void {
    if (!btnCall) return;
    {
      e.preventDefault();
      // If a mic-mode (memo / dictate) is currently active, tear it
      // down before opening the call so we don't have two voice paths
      // fighting for the mic. capture.ts's single-owner mutex would
      // catch this defensively but doing it here gives a cleaner
      // teardown sequence.
      if (refuseDuringMeeting()) return;
      if (liveCall || webrtcConnection.pendingCall()) {
        void webrtcControls.closeIfOpen('composer-hang-up');
        return;
      }
      const callOpen = webrtcControls.isOpen() || listenActive;
      if (callOpen) {
        // Turn-based calls retain End in the bar.
        openCallOptions();
        return;
      }
      // If mic-mode is running, stop it first (memo finalizes via send).
      if (voiceActive()) {
        log('[call] pointerdown — pre-empting active mic mode before call');
        void stopVoice();
      }
      log('[call] pointerdown — startCallMode');
      void startCallMode();
    }
  }
  if (btnCall) {
    // Keyboard activation (Enter/Space).
    btnCall.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (!e.repeat) callTap(e);
    });
  }

  /** Active-state visual on the call button. Reflects "user is in a
   *  CALL" — not just "WebRTC is connected." Dictation also opens
   *  the WebRTC peer (live STT to composer) but is mic-initiated, so
   *  webrtcControls.isOpen() being true during dictation would
   *  wrongly flip btn-call.active. Gate on dictateActive=false to
   *  exclude that case. */
  function syncCallButtonVisual(): void {
    if (!btnCall) return;
    const active = liveCall || callInProgress();
    btnCall.classList.toggle('active', active);
    btnCall.classList.toggle('hang-up', liveCall);
    btnCall.classList.toggle('in-call', active);
    const status = document.getElementById('live-call-status');
    if (status) status.hidden = !liveCall;
    const input = document.querySelector<HTMLTextAreaElement>('#composer-input');
    if (input?.placeholder === 'Type / for commands' && liveCall) input.placeholder = 'Message';
    else if (input?.placeholder === 'Message' && !liveCall) input.placeholder = 'Type / for commands';
    if (active) {
      setTooltip(btnCall, liveCall ? 'End the call' : 'Call in progress: call options');
    } else if (btnCall.getAttribute('aria-label') === 'End the call' || btnCall.getAttribute('aria-label') === 'Call in progress: call options') {
      applyMicModeUi();
    }
    syncCallPill(!liveCall && (active || webrtcConnection.pendingCall()));
  }
  // Only turn-based calls need a separate bar.
  const callPill = document.getElementById('call-pill');
  document.getElementById('call-pill-end')?.addEventListener('click', () => {
    if (webrtcConnection.pendingCall()) return void webrtcControls.closeIfOpen('cancel-setup');
    log('[call] call pill End');
    void stopVoice();
  });
  function syncCallPill(active: boolean): void {
    if (!callPill) return;
    if (liveCall && callPill.isConnected) callPill.remove();
    if (!liveCall && !callPill.isConnected) document.querySelector('.composer')?.before(callPill);
    if (callPill.hidden === active) callPill.hidden = !active;
    document.body.classList.toggle('call-pill-shown', active);
    if (!active) return;
    const title = document.getElementById('call-pill-title');
    const text = 'Live call · turn-based';
    if (title && title.textContent !== text) title.textContent = text;
    for (const c of ['reconnecting', 'link-degraded']) callPill.classList.toggle(c, !!btnCall?.classList.contains(c));
  }
  /** Composer mic shows a stop glyph whenever some voice path is in
   *  flight, since the mic-tap dispatcher routes to stopVoice in that
   *  case (see pointerdown's "voiceActive defensive" branch). Without
   *  the swap the user sees a mic icon that actually ends the call. */
  function syncMicIcon(): void {
    const btn = document.getElementById('btn-mic');
    if (!btn) return;
    // In a call the mic shows no stop glyph: it does not end the call.
    const inCall = liveCall || callInProgress();
    // Realtime call: the mic is the call's MUTE button (.call-mute) — an
    // outlined mic, or a tinted slashed mic when muted. Never the red
    // record fill: the hang-up beside it is the only red control.
    if (liveCall) {
      const muted = webrtcConnection.isLiveMuted();
      btn.classList.remove('active', 'listening');
      btn.classList.add('call-mute');
      btn.setAttribute('aria-pressed', String(muted));
      const label = muted ? 'Unmute microphone' : 'Mute microphone';
      if (btn.getAttribute('aria-label') !== label) setTooltip(btn, label);
    } else if (btn.hasAttribute('aria-pressed')) {
      btn.classList.remove('active', 'listening', 'call-mute');
      btn.removeAttribute('aria-pressed');
      applyMicModeUi();
    }
    btn.classList.toggle('voice-active', voiceActive() && !inCall);
    btn.classList.toggle('in-call', inCall);
    if (inCall && !liveCall) btn.setAttribute('aria-disabled', 'true'); else btn.removeAttribute('aria-disabled');
  }
  // Sync on every settings flip + every voice-state transition we know
  // about. Enough coverage: webrtcControls open/close fires through
  // controls.ts; listenActive flips through startListen/stopListen.
  // Hooking those would be cleaner but the polling here is cheap.
  const syncVoiceButtonVisuals = () => { syncCallButtonVisual(); syncMicIcon(); };
  setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    syncVoiceButtonVisuals();
  }, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncVoiceButtonVisuals();
  });
  syncVoiceButtonVisuals();

  // Call options. The mic shares the transcription preference in Settings.
  const btnCallMode = document.getElementById('btn-call-mode') as HTMLButtonElement | null;
  const callModeMenu = document.getElementById('call-mode-menu') as HTMLElement | null;
  const callModeWrap = document.querySelector('.call-mode-wrap') as HTMLElement | null;
  const micModeWrap = document.querySelector('.mic-mode-wrap') as HTMLElement | null;

  // Live transcription is controlled in Settings. Only Speak replies
  // shares the menu and hotkey toggle path.
  type CallToggleKey = 'tts';

  // Hover-capable, fine-pointer devices (desktop, laptop, iPad+trackpad)
  // get .title tooltips on hover; touch-only devices (iPhone, iPad bare)
  // don't, because iOS treats title as a long-press tooltip preview that
  // fights with PTT gestures (see ae8eb88). aria-label is set
  // unconditionally for screen readers.
  const isHoverDevice = typeof window !== 'undefined'
    && window.matchMedia?.('(hover: hover) and (pointer: fine)').matches === true;

  function setTooltip(el: Element | null, text: string): void {
    if (!el) return;
    el.setAttribute('aria-label', text);
    if (isHoverDevice) el.setAttribute('title', text);
  }

  function applyMenuRows(menu: HTMLElement | null, s: any): void {
    if (!menu) return;
    menu.querySelectorAll<HTMLButtonElement>('button[data-toggle]').forEach(b => {
      const key = b.dataset.toggle as CallToggleKey | undefined;
      if (!key) return;
      const on = !!s[key];
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.classList.toggle('on', on);
      setTooltip(b, 'Speak replies — read replies aloud in a turn-based call');
    });
  }

  const picker = callModeMenu?.querySelector<HTMLElement>('[data-call-picker]');
  const styleChoice = picker && choiceRow(picker, 'style', 'Call style', callOptions,
    value => pickCallStyle(value as callStyle.CallStyle));
  styleChoice?.buttons.forEach(b => { b.dataset.callStyle = b.dataset.value; });
  if (callModeMenu) {
    menuRow(callModeMenu.querySelector('[data-call-camera]')!, 'camera', 'Camera');
    menuRow(callModeMenu.querySelector('[data-call-private]')!, 'privacy', 'Off the record');
    menuRow(callModeMenu.querySelector('[data-toggle="tts"]')!, 'voice', 'Speak replies');
  }

  function applyCallStyleUi(s: any): void {
    const e = speechCaps.get();
    const available = callStyle.availableStyles(e, s);
    const style = callStyle.effectiveStyle(e, s);
    const camOn = liveCamera.wantsCamera();
    const video = callStyle.isVideoCall(style, camOn);
    const mode = callStyle.callModeFor(style, s, e);
    // Which rows apply (callStyle.menuRows): the picker in Advanced with both
    // styles, the camera with Realtime, the rest in Advanced mode and, for
    // Speak replies / Barge / VAD, turn-based calls only.
    const rows = callStyle.menuRows(available, style, settings.isAdvancedMode(),
      headphones.isBargeAvailable(mode === null ? 'turnbased' : 'realtime').available);
    if (picker) picker.hidden = !rows.picker;
    styleChoice?.paint(style);
    styleChoice?.buttons.forEach(b => {
      b.hidden = !available.includes(b.dataset.callStyle as callStyle.CallStyle);
      b.disabled = s.callOffRecord && b.dataset.callStyle === 'turn-based';
    });
    const privacy = callModeMenu?.querySelector<HTMLButtonElement>('[data-call-private]');
    if (privacy) {
      privacy.hidden = !s.callOffRecord && !(settings.isAdvancedMode() && available.includes('realtime'));
      privacy.setAttribute('aria-checked', String(s.callOffRecord));
      if (!privacy.hidden) rows.menu = true;
    }
    const cam = callModeMenu?.querySelector<HTMLButtonElement>('[data-call-camera]');
    if (cam) {
      cam.hidden = !rows.camera;
      cam.setAttribute('aria-checked', camOn ? 'true' : 'false');
      cam.classList.toggle('on', camOn);
    }
    const adv: Record<string, boolean> = {
      speak: rows.speak, barge: rows.barge,
      // VAD source is testing scaffolding: developer mode as well.
      vad: rows.barge && isDevMode(),
    };
    callModeMenu?.querySelectorAll<HTMLElement>('[data-call-adv]').forEach((el) => { el.hidden = !adv[el.dataset.callAdv || '']; });
    if (callModeWrap) {
      callModeWrap.dataset.style = style;
      // Older CSS/tests read data-mode: realtime for any WebRTC call.
      callModeWrap.dataset.mode = mode === null ? 'turn-based' : 'realtime';
      // Nothing to show: no caret (and no long-press / right-click menu).
      callModeWrap.dataset.empty = rows.menu ? '0' : '1';
      if (!rows.menu && callModeMenu && !callModeMenu.hidden) setMenuOpen(callModeMenu, btnCallMode, false);
    }
    const btn = document.getElementById('btn-call');
    if (btn) {
      btn.classList.toggle('video', video);
      btn.dataset.callStyle = style;
    }
  }

  /** The user picked a call style (this device only). Takes effect on the
   *  next call; a turn-based Listen armed now is disarmed when the pick is
   *  another style (the intent "call this other way" outweighs it). */
  function pickCallStyle(style: callStyle.CallStyle): void {
    callStyle.rememberStyle(style);
    applyMicModeUi();
    window.dispatchEvent(new CustomEvent('parley:call-style-changed'));
    const open = webrtcControls.isOpen() || listenActive;
    status.setStatus(`Call style: ${callStyle.STYLE_TEXT[style].label}${open ? ' (from the next call)' : ''}`, null);
  }

  /** The Camera switch: this device's choice (liveCamera.ts). In a
   *  realtime call it turns the camera on or off right away. */
  function flipCallCamera(): void {
    if (webrtcControls.isOpen() && webrtcControls.currentMode() === 'live') {
      void liveCallPanel.toggleCamera().then(() => applyMicModeUi());
    } else {
      liveCamera.rememberCamera(!liveCamera.wantsCamera());
      applyMicModeUi();
    }
    status.setStatus(`Camera: ${liveCamera.wantsCamera() ? 'on (video call)' : 'off'}`, null);
  }

  function applyMicModeUi(): void {
    const s = settings.get() as any;
    applyMenuRows(callModeMenu, s);
    applyCallStyleUi(s);
    if (micModeWrap) {
      micModeWrap.dataset.mode = s.dictateRealtime ? 'dictate' : 'memo';
    }
    // Dynamic call-button tooltip — only meaningful on hover devices
    // (setTooltip skips title= on touch). Includes the configured
    // toggle-call hotkey so desktop users see "⌘⇧C" and any rebind
    // surfaces here on next applyMicModeUi() trigger.
    const btnCallEl = document.getElementById('btn-call');
    if (btnCallEl && !btnCallEl.classList.contains('in-call')) {
      const style = callStyle.effectiveStyle(speechCaps.get(), s);
      const label = callStyle.callButtonLabel(style, callStyle.isVideoCall(style, liveCamera.wantsCamera()));
      const callHk = formatHotkey(s.hotkeyToggleCall || '');
      setTooltip(btnCallEl, callHk ? `${label}  ·  ${callHk}` : label);
    }
    // btn-mic tooltip is static in index.html ("Tap = dictate, hold =
    // memo  ·  ⌘⇧D"). Override here so user-rebound hotkeys surface
    // correctly. Same hover-only gating as btn-call.
    const btnMicEl = document.getElementById('btn-mic');
    if (btnMicEl && !liveCall) {
      const micHk = formatHotkey(s.hotkeyToggleMic || '');
      setTooltip(btnMicEl, micHk
        ? `Tap = dictate, hold = memo  ·  ${micHk}`
        : 'Tap = dictate, hold = memo');
    }
    // sb-new-chat tooltip — hotkey hint for Cmd+Shift+O. Hardcoded for
    // now (not yet a user-bindable setting; matches the hardcoded
    // branch in the global hotkey handler below).
    const btnNewChatEl = document.getElementById('sb-new-chat');
    if (btnNewChatEl) {
      setTooltip(btnNewChatEl, `New chat  ·  ${formatHotkey('Cmd+Shift+O')}`);
    }
    // Right drawer (2026-12-25): the header toggle carries the
    // configurable toggle key (hotkeyToggleArtifacts, ⌘⇧A by default);
    // each tab its fixed go-to key (⌘1 / ⌘2 / ⌘3) plus Saved's and
    // Activity's configurable ones. Titles only — the toggle's accessible
    // name is pins/drawer.ts's (it adds the approvals count), and a tab's
    // name is its visible label (with Saved's inventory).
    const paneHk = (key: string, dflt: string) => String((settings.get() as any)[key] || dflt);
    {
      const el = document.getElementById('btn-right-drawer');
      if (el && isHoverDevice) el.setAttribute('title', `Toggle right drawer  ·  ${formatHotkey(paneHk('hotkeyToggleArtifacts', 'Cmd+Shift+A'))}`);
    }
    for (const [id, name, digit, extraKey, extraDflt] of [
      ['btn-doc-drawer-rail', 'Documents', '1', '', ''],
      ['btn-pin-drawer-rail', 'Saved', '2', 'hotkeyTogglePins', 'Cmd+Shift+P'],
      ['btn-activity-drawer-rail', 'Activity', '3', 'hotkeyToggleActivity', 'Cmd+Shift+E'],
    ] as const) {
      const el = document.getElementById(id);
      if (!el || !isHoverDevice) continue;
      const keys = [formatHotkey(`Cmd+${digit}`)];
      if (extraKey) { const k = formatHotkey(paneHk(extraKey, extraDflt)); if (k) keys.push(k); }
      el.setAttribute('title', `${name}  ·  ${keys.join(' or ')}`);
    }
    // Sidebar toggle gets its existing Cmd+Shift+S hint here too so
    // we don't have a tooltip-symmetry gap between the two drawers.
    for (const id of ['sb-toggle', 'sb-toggle-mobile']) {
      const el = document.getElementById(id);
      if (el) setTooltip(el, `Toggle sessions  ·  ${formatHotkey('Cmd+Shift+S')}`);
    }
    {
      const el = document.getElementById('btn-new-chat-header');
      if (el) setTooltip(el, `New chat  ·  ${formatHotkey('Cmd+Shift+O')}`);
    }
    {
      const el = document.getElementById('sb-search');
      if (el) setTooltip(el, `Search chats and messages  ·  ${formatHotkey('Cmd+K')}`);
      const kbd = document.getElementById('sb-search-kbd');
      if (kbd) kbd.textContent = formatHotkey('Cmd+K');
    }
    {
      const el = document.getElementById('plus-menu-record-meeting');
      const hk = formatHotkey(paneHk('hotkeyToggleMeeting', 'Cmd+Shift+M'));
      if (el) setTooltip(el, `Record a meeting in this chat  ·  ${hk}`);
    }
    {
      const send = document.getElementById('composer-send');
      if (send && !send.classList.contains('accept-mode')) setTooltip(send, `Send  ·  ${formatHotkey('Enter')}`);
    }
  }
  // Once per device: a pick made under the old three-style picker becomes
  // the new style, and says how to transcribe (callStyle.migrateStoredStyle).
  {
    // The switch is synced: write it once the server's values are in, or
    // their arrival would put the old value back.
    const m = callStyle.migrateStoredStyle((on) => {
      void settings.whenSynced().then(() => {
        settings.set('dictateRealtime', on);
        window.dispatchEvent(new CustomEvent('parley:settings-changed'));
      });
    });
    if (m) log('[call] migrated the old call style', m.from, '→', m.style, 'live transcription', m.live ?? 'unchanged');
  }
  applyMicModeUi();
  // Advanced mode shows / hides the menu's advanced rows.
  window.addEventListener(settings.ADVANCED_CHANGED_EVENT, () => applyMicModeUi());
  // Synced settings arrive after this first paint (cache-first boot, then
  // the server's values). Without a repaint the menu's switches kept the
  // boot-time state until one was tapped, and a Live voice turned on from
  // another device was not known here before the first call.
  window.addEventListener('parley:settings-changed', applyMicModeUi);
  // Hotkey rebinds in the settings panel should refresh tooltips. Fire
  // applyMicModeUi via a custom event from settings.ts (close handler
  // dispatches it so any saved hotkey changes propagate).
  window.addEventListener('parley:hotkeys-changed', () => applyMicModeUi());
  // Engine flip (set-streaming-engine select in the Settings panel)
  // → re-render mic/call UI so btn-call hide/show keeps up live.
  window.addEventListener('parley:engine-changed', () => applyMicModeUi());
  // What this box can do decides which call styles are offered.
  window.addEventListener(speechCaps.CHANGED_EVENT, () => applyMicModeUi());

  // Preserve all slider steps, including zero (off).
  const bargeHost = document.getElementById('call-mode-barge-row');
  const bargeChoice = bargeHost && choiceRow(bargeHost, 'adjust', 'Barge sensitivity',
    Array.from({ length: 21 }, (_, i) => ({ value: String(i * 5), label: i ? i * 5 + '%' : 'Off' })),
    value => {
      settings.set('bargeIn', value !== '0');
      if (value !== '0') settings.set('bargeVadThreshold', settings.sensitivityToVadThreshold(Number(value)));
      window.dispatchEvent(new CustomEvent('parley:settings-changed'));
    });
  function paintBarge() {
    const s = settings.get();
    bargeChoice?.paint(String(s.bargeIn ? settings.vadThresholdToSensitivity(s.bargeVadThreshold) : 0));
  }
  paintBarge();
  headphones.onChange(() => applyMicModeUi());
  window.addEventListener('parley:settings-changed', paintBarge);
  window.addEventListener('parley:call-style-changed', applyMicModeUi);

  const vadHost = document.getElementById('call-mode-vad-row');
  const vadChoice = vadHost && choiceRow(vadHost, 'style', 'VAD source',
    ['Auto', 'Client', 'Bridge'].map(label => ({ label, value: label.toLowerCase() })),
    value => {
      vadRouting.setVadStrategyOverrideSetting(value as 'auto' | 'client' | 'bridge');
      vadChoice?.paint(value);
    });
  vadChoice?.paint(vadRouting.getVadStrategyOverrideSetting());

  // Mirror static composer aria-label → title for hover devices. iOS
  // touch path keeps title-less buttons (no long-press tooltip popup).
  if (isHoverDevice) {
    for (const id of ['btn-mic', 'btn-call-mode']) {
      const el = document.getElementById(id);
      const label = el?.getAttribute('aria-label');
      if (el && label) el.setAttribute('title', label);
    }
  }

  // Single source of truth for "flip a mic / call menu toggle" — used by
  // BOTH the menu-click handlers AND the global hotkey handler. Reads
  // the POST-flip value via settings.get() after set() so the status
  // pill text doesn't drift from the menu visuals (visuals re-read
  // live state via applyMicModeUi).
  function flipMicSetting(key: CallToggleKey): void {
    const cur = !!(settings.get() as any)[key];
    const next = !cur;
    settings.set(key, next);
    applyMicModeUi();
    // Settings › Voice › Calls shows the same switches.
    window.dispatchEvent(new CustomEvent('parley:settings-changed'));
    const label = 'Speak replies';
    const live = !!(settings.get() as any)[key];
    status.setStatus(`${label}: ${live ? 'on' : 'off'}`, null);
    // Toggling speak-replies OFF stops any in-flight text-mode TTS so
    // the user gets immediate silence (otherwise an active mp3 keeps
    // playing through to its end).
    if (key === 'tts' && !next) cancelReplyTts();
    // Speak-replies flip during an OPEN call cycles the WebRTC connection
    // into the new mode (talk = TTS audio; stream = STT only) so the user
    // sees the change immediately rather than "next call only". Brief
    // gap is acceptable — if it becomes annoying we can wait-for-flush.
    // (Not a live call: there the model is the voice either way.)
    if (key === 'tts' && webrtcControls.isOpen() && webrtcControls.currentMode() !== 'live') {
      const newMode: 'talk' | 'stream' = next ? 'talk' : 'stream';
      void (async () => {
        try {
          await webrtcControls.closeIfOpen('tts-mode-flip');
          await webrtcControls.openCall(newMode);
        } catch (e: any) {
          diag('tts-flip mode swap failed', e?.message);
        }
      })();
    }
  }

  function setMenuOpen(menu: HTMLElement | null, btn: HTMLButtonElement | null, open: boolean): void {
    if (!menu || !btn) return;
    // The call options with nothing to show (callStyle.menuRows): no menu.
    if (open && menu === callModeMenu && callModeWrap?.dataset.empty === '1') return;
    if (open) {
      menu.removeAttribute('hidden');
      menu.setAttribute('aria-hidden', 'false');
      btn.setAttribute('aria-expanded', 'true');
      menu.querySelector<HTMLButtonElement>('button.menu-row:not([hidden]):not([role=radio]):not([hidden] *)')?.focus();
    } else {
      styleChoice?.close();
      bargeChoice?.close();
      vadChoice?.close();
      menu.setAttribute('hidden', '');
      menu.setAttribute('aria-hidden', 'true');
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function wireMenu(
    btn: HTMLButtonElement | null,
    menu: HTMLElement | null,
    wrap: HTMLElement | null,
  ): void {
    if (!btn || !menu) return;
    btn.onclick = (e) => {
      e.stopPropagation();
      const open = btn.getAttribute('aria-expanded') === 'true';
      setMenuOpen(menu, btn, !open);
    };
    menu.querySelectorAll<HTMLButtonElement>('button[data-toggle]').forEach(b => {
      b.onclick = (e) => {
        e.stopPropagation();
        const key = b.dataset.toggle as CallToggleKey | undefined;
        if (!key) return;
        // Single canonical path — same as the hotkey. flipMicSetting
        // updates the setting, refreshes menu visuals, sets the status
        // pill text from the post-flip value, and runs side effects.
        // Menu stays open so the user can flip multiple toggles in one
        // pass (iOS Control Center pattern); tap outside to close.
        flipMicSetting(key);
      };
    });
    // Click outside closes the menu (capture so chat-bubble handlers
    // that stopPropagation can't strand us with a stuck-open menu).
    document.addEventListener('click', (e) => {
      if (menu.hasAttribute('hidden')) return;
      const t = e.target as Node;
      if (wrap && wrap.contains(t)) return;
      setMenuOpen(menu, btn, false);
    }, true);
  }
  wireMenu(btnCallMode, callModeMenu, callModeWrap);
  callModeMenu?.querySelector<HTMLButtonElement>('[data-call-camera]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    flipCallCamera();
  });
  callModeMenu?.querySelector<HTMLButtonElement>('[data-call-private]')?.addEventListener('click', e => {
    e.stopPropagation();
    if (callOpening || liveCall || callInProgress()) {
      toast('End this call before changing Off the record.');
      return;
    }
    settings.set('callOffRecord', !settings.get().callOffRecord);
    window.dispatchEvent(new CustomEvent('parley:settings-changed'));
    applyMicModeUi();
  });
  // Follow camera changes made from the presence window.
  window.addEventListener('parley:call-camera-changed', () => applyMicModeUi());
  // The options menu also opens from a right-click on the call button
  // (spec C3). A long-press can't: the call starts on pointerdown.
  btnCall?.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    setMenuOpen(callModeMenu, btnCallMode, true);
  });
  // Esc closes the options menu and gives focus back to its chevron.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !callModeMenu || callModeMenu.hasAttribute('hidden')) return;
    setMenuOpen(callModeMenu, btnCallMode, false);
    btnCallMode?.focus();
    // This Esc was for the menu: it must not also reach the dictation
    // handler below.
    e.preventDefault();
    e.stopImmediatePropagation();
  });

  // Send-button intercept — when dictate is active, clicking Send (or
  // pressing Enter to fire it) should send whatever's in the composer
  // AND close the dictate stream. Capture phase so we run alongside
  // sendTypedMessage rather than racing it.
  // With two-pass on, sendTypedMessage itself finishes the dictation first.
  composerSend.addEventListener('click', () => {
    if (dictateActive && settings.get().dictationTwoPass === false && !localDictation.needsFinish()) void stopDictate();
  }, true);

  // Esc finishes dictation (memo has its own Esc handler). It does NOT
  // end a call, turn-based or WebRTC: the call bar's End is the one way
  // to end a call (owner, box round 1) — an Esc meant for a menu, a
  // dialog or the composer must never hang up.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (dictateActive) {
      // Esc = the row's ■ (keep the words); a second Esc while two-pass
      // is finishing stops at once with the live words (local-first: and
      // any audio they do not cover still goes to the batch route).
      e.preventDefault();
      if (webrtcDictate.isFinishing()) void stopDictate();
      else void finishLive(false);
      return;
    }
    // Still "Starting…": Esc gives the start up, as ✕ does.
    if (liveRow) { e.preventDefault(); void cancelLive(); return; }
    // "Transcribing…": stop waiting (the words still land), as its ✕ does.
    if (statusRow) { e.preventDefault(); dismissDictationStatusRow(); return; }
  });

  // ── Global hotkeys (user-configurable in settings) ──────────────────
  // Three actions, three hotkey strings stored in settings. Matcher
  // accepts both Cmd (metaKey) and Ctrl (ctrlKey) for cross-platform
  // editing — Mac users see Cmd in defaults, Windows/Linux users can
  // overwrite with Ctrl. preventDefault + stopPropagation on match so
  // we override browser defaults (Cmd+Shift+C is DevTools "inspect" by
  // default, Cmd+Shift+D is "Bookmark all tabs" in Chrome, etc) AND
  // claim the event before any later document-level listener can run.
  //
  // Registered in CAPTURE phase (third arg `true`) so we run BEFORE any
  // other document-level keydown handler that might preventDefault or
  // stopPropagation us (e.g. the debug-panel Ctrl+Shift+D handler at
  // boot, or any future addition). regressions of "⌘⇧D does nothing
  // regardless of cursor" pointed at exactly this scenario — handler
  // ordering / phase gymnastics. Capture-phase first listener with
  // stopPropagation gives the global hotkeys deterministic priority.
  document.addEventListener('keydown', (e) => {
    // Skip when typing in editable fields, except for the hotkey-capture
    // inputs themselves which handle their own keydown (those have
    // .hotkey-input class).
    const t = e.target as HTMLElement | null;
    if (t) {
      if (t.classList.contains('hotkey-input')) return;
      // Modifier-key combos (Cmd/Ctrl + Shift + key) aren't normal
      // typing — fire them everywhere INCLUDING input fields, so the
      // user can hit Cmd+Shift+D from inside the composer to toggle
      // mic without leaving the textarea. Without this, Chrome's
      // Cmd+Shift+D (bookmark all tabs) wins via browser default.
      // Shift-combos, plus bare ⌘/Ctrl+digit for the doc tabs: those
      // dropped Shift because ⌘⇧3/4/5 are macOS SYSTEM screenshot
      // shortcuts — the OS consumes them before the browser ever sees
      // the keydown, so tabs 3–5 could never fire (his catch,
      // 2026-08-26). Without widening this gate, ⌘1 from inside the
      // composer would early-return here and the hotkey would be dead
      // exactly where he types.
      const isShortcut = (e.metaKey || e.ctrlKey)
        && (e.shiftKey || /^Digit[0-9]$/.test(e.code));
      if (!isShortcut && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || (t as any).isContentEditable)) return;
    }
    const s = settings.get();
    // Diagnostic: every Cmd/Ctrl+Shift+<letter> keydown logs what we saw
    // vs the three configured bindings. Lets us see whether the handler
    // fires at all for ⌘⇧D and (if so) why no match. Cheap; only triggers
    // for shortcut-shaped combos so it doesn't spam normal typing.
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.length === 1) {
      log('[hotkey] keydown',
        'meta=', e.metaKey, 'ctrl=', e.ctrlKey, 'shift=', e.shiftKey,
        'alt=', e.altKey, 'key=', JSON.stringify(e.key),
        'bindings=', { call: (s as any).hotkeyToggleCall, mic: s.hotkeyToggleMic });
    }
    const matches = (combo: string): boolean => {
      if (!combo) return false;
      const parts = combo.split('+').map(p => p.trim().toLowerCase()).filter(Boolean);
      let needMeta = false, needCtrl = false, needAlt = false, needShift = false;
      let key = '';
      for (const p of parts) {
        if (p === 'cmd' || p === 'meta') needMeta = true;
        else if (p === 'ctrl') needCtrl = true;
        else if (p === 'alt') needAlt = true;
        else if (p === 'shift') needShift = true;
        else key = p;
      }
      // Cross-platform: if combo says Cmd, allow either metaKey OR ctrlKey
      // (so a "Cmd+Shift+C" binding works for Windows/Linux users typing Ctrl).
      const modifierOK =
        (needMeta ? (e.metaKey || e.ctrlKey) : !e.metaKey) &&
        (needCtrl ? (e.ctrlKey || e.metaKey) : (needMeta || !e.ctrlKey)) &&
        (needAlt ? e.altKey : !e.altKey) &&
        (needShift ? e.shiftKey : !e.shiftKey);
      if (!modifierOK) return false;
      const eventKey = e.key.length === 1 ? e.key.toLowerCase() : e.key.toLowerCase();
      return eventKey === key;
    };
    // claim() is the standard "we owned this event" sequence: cancel the
    // browser default (bookmark, devtools, downloads, etc) AND stop any
    // later document-level listener from re-handling the same keydown.
    const claim = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    // Right drawer tabs: ⌘1 / ⌘2 / ⌘3 (Ctrl elsewhere) GO TO Documents /
    // Saved / Activity, opening the drawer when closed; with that tab
    // already on screen they leave it as it is (go-to, not a toggle).
    // Fixed bindings (2026-12-25, no setting key). Matched on e.code so
    // the layout never matters; claimed only when handled. In a plain
    // browser tab the browser keeps ⌘1–8 for its own tabs — accepted; the
    // installed app window receives them.
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && /^Digit[1-9]$/.test(e.code)) {
      const n = Number(e.code.slice(5));
      if (n <= DRAWER_TAB_DIGITS) {
        const tab = (['doc', 'pins', 'activity'] as const)[n - 1];
        log('[hotkey] drawerTab', tab);
        if (goToRightDrawerTab(tab)) { claim(); return; }
      }
    }
    // Open documents: the hotkeyDocTabs prefix + 1…9 selects the Nth open
    // document in tab order (the Documents list's open rows, 1 = top; a
    // drag-reorder renumbers); prefix + 0 = the Documents list. The stored
    // combo carries ONE example digit ('Cmd+Alt+1'); its digit is stripped
    // and the MODIFIERS apply to every digit — one setting, not nine.
    // Default ⌘⌥ / Ctrl+Alt (2026-12-25): bare ⌘1–3 are the drawer's tab
    // keys above, and ⌘⇧3/4/5 are macOS screenshot keys the page never
    // receives. Matched on e.code, NOT e.key: Option and Shift turn e.key
    // into layout-dependent characters ('¡', '™', '!', '+'), while
    // Digit0…Digit9 name the physical key. With ⌘ held nothing is typed,
    // and claim() cancels the keydown, so the composer never gets a
    // character. Claim only on a hit — with no doc at that position the
    // keystroke keeps its browser meaning. Same meta/ctrl
    // interchangeability as matches() above; empty setting = disabled.
    // AltGr guard: on Windows/Linux layouts with AltGr, Ctrl+Alt+digit IS
    // AltGr+digit — the way to type { [ ] } ² ³ on German and many other
    // layouts — so a keydown the browser flags as AltGraph is left alone.
    if (/^Digit[0-9]$/.test(e.code)) {
      const combo = String((s as any).hotkeyDocTabs || '');
      const mods = combo.split('+').map(x => x.trim().toLowerCase()).filter(x => x && !/^\d$/.test(x));
      if (mods.length) {
        const needMeta = mods.includes('cmd') || mods.includes('meta');
        const needCtrl = mods.includes('ctrl');
        const needAlt = mods.includes('alt');
        const needShift = mods.includes('shift');
        const modifierOK =
          (needMeta ? (e.metaKey || e.ctrlKey) : !e.metaKey) &&
          (needCtrl ? (e.ctrlKey || e.metaKey) : (needMeta || !e.ctrlKey)) &&
          (needAlt ? e.altKey : !e.altKey) &&
          (needShift ? e.shiftKey : !e.shiftKey);
        // A bare-⌘/Ctrl prefix the user kept yields digits 1–3 to the
        // drawer-tab keys above; 4–9 and 0 still select documents.
        const shadowed = docPrefixIsBareCmd() && /^Digit[1-3]$/.test(e.code);
        const altGraph = needAlt && !e.metaKey && typeof e.getModifierState === 'function' && e.getModifierState('AltGraph');
        if (modifierOK && (needMeta || needCtrl) && !shadowed && !altGraph) {
          // ⌘0 → All docs (Regression: open the full document list with the keyboard) — completes the browser-tab idiom under the SAME
          // stored prefix as ⌘1…9 (no new setting key; a synced key
          // costs two places — settings.ts + frontend-config). Routes
          // through openAllDocs: the identical list-view aim + select
          // the Docs rail button click runs, with the tab hotkeys'
          // toggle parity (list in front → close). Browser ⌘0 is
          // zoom-reset — page-interceptable, same accepted trade as
          // ⌘1…9 (installed PWA/CAP are the primary surfaces). Claim
          // only on a hit — openAllDocs is false when the doc module
          // isn't registered (cached shell predating it).
          if (e.code === 'Digit0') {
            log('[hotkey] docList (0)');
            if (openAllDocs()) {
              claim();
              return;
            }
          } else {
            const idx = Number(e.code.slice(5)) - 1;
            log('[hotkey] docTab', idx + 1);
            if (selectDocTab(idx)) {
              claim();
              return;
            }
          }
        }
      }
    }
    // Focus moves. These are the two halves of the keyboard loop between
    // picking a session and replying in it; ArrowUp/Down already handle
    // the middle (sessionDrawer's document listener, active whenever
    // focus is outside a text field). Both fire from ANYWHERE including
    // inside a text field — that's the point of "focus the other thing".
    if (matches((s as any).hotkeyFocusComposer)) {
      claim();
      log('[hotkey] focusComposer');
      focusComposer();
      return;
    }
    if (matches((s as any).hotkeyFocusSessions)) {
      claim();
      log('[hotkey] focusSessions');
      sessionDrawer.focusList();
      return;
    }
    if (matches((s as any).hotkeyToggleCall)) {
      claim();
      // Hotkey toggles the CALL — start a call if none active, end any
      // active call (mirrors btn-call's tap behavior). Pre-empts mic
      // mode if running so the call gets a clean mic.
      if (refuseDuringMeeting()) return;
      if (liveCall || webrtcConnection.pendingCall()) {
        void webrtcControls.closeIfOpen('composer-hang-up');
        return;
      }
      const callOpen = webrtcControls.isOpen() || listenActive;
      log('[hotkey] toggleCall — callOpen=', callOpen);
      if (callOpen) {
        void stopVoice();
      } else {
        if (voiceActive()) void stopVoice();
        void startCallMode();
      }
      return;
    }
    // hotkeyAutoSend retired — micAutoSend setting was eliminated when
    // the mic-button gesture model replaced the streaming/autoSend
    // toggles (PTT memo always sends; tap dictation never auto-sends).
    // The setting key + hotkey are dropped silently; old user-bound
    // values stay in localStorage but are no longer wired anywhere.
    // Settings: ⇧⌘, (as in Claude's apps; plain ⌘, belongs to the browser).
    // Matched by physical key: with Shift held the typed character is "<".
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === 'Comma') {
      claim();
      document.getElementById('sb-settings')?.click();
      return;
    }
    if (matches('Cmd+Shift+O')) {
      claim();
      // Hotkey route to the sidebar "New chat" button. Hardcoded
      // binding for now (not yet user-configurable); same body as
      // btnNewChat.onclick — synthesize a click so we don't duplicate
      // the long minting + rotation sequence.
      const btn = document.getElementById('sb-new-chat') as HTMLButtonElement | null;
      if (btn && !btn.disabled) btn.click();
      // Hotkey path is desktop-only — focusing the composer is the
      // natural next action so the user can start typing immediately
      // without a second click. Mouse-click path on the same button
      // deliberately does NOT auto-focus, since that would surface the
      // soft keyboard on mobile.
      composerInput.focus();
      return;
    }
    // Right drawer — configurable since 2026-11-07 (Settings › Hotkeys).
    // 2026-12-25 (no rail): ⌘⇧A (hotkeyToggleArtifacts — the key name
    // kept so stored bindings survive) TOGGLES the drawer from any tab or
    // a document reader; ⌘⇧P / ⌘⇧E GO TO Saved / Activity (never close).
    if (matches((s as any).hotkeyToggleArtifacts)) {
      claim();
      toggleRightDrawer();
      return;
    }
    if (matches((s as any).hotkeyTogglePins)) {
      claim();
      goToRightDrawerTab('pins');
      return;
    }
    if (matches((s as any).hotkeyToggleActivity)) {
      claim();
      goToRightDrawerTab('activity');
      return;
    }
    if (matches('Cmd+Shift+S')) {
      claim();
      // Toggle the left session sidebar. Visible toggle button id
      // differs by viewport (desktop = sb-toggle inside the rail,
      // mobile = sb-toggle-mobile in the toolbar) — both wire to the
      // same Drawer.toggle internally so either click works.
      const btn = (document.getElementById('sb-toggle')
        || document.getElementById('sb-toggle-mobile')) as HTMLButtonElement | null;
      btn?.click();
      return;
    }
    if (matches((s as any).hotkeyToggleMeeting)) {
      claim();
      // Toggle MEETING CAPTURE in the current session (meeting-polish
      // #25). Start/stop flip mirrors the header capture button; the
      // capture itself is app-global (survives session switches), so
      // "stop" needs no session context. Composes with Cmd+Shift+O:
      // new chat first, then this hotkey records INTO that fresh
      // session (start reads switchCtl.viewedId() at press time).
      log('[hotkey] toggleMeeting');
      hotkeyToggleMeetingCapture();
      return;
    }
    if (matches(s.hotkeyToggleMic)) {
      claim();
      if (refuseDuringMeeting()) return;
      if (liveCall) return toggleCallMic();
      // Toggle MIC specifically — startMicMode (memo/dictate). Not
      // btn.click() (the gesture machine listens to pointer events,
      // not clicks). The gesture machine's pointerdown handler has a
      // `if (voiceActive()) { stopVoice(); return; }` defensive branch
      // that auto-syncs state when the user next touches the mic.
      // Don't stop a call from this hotkey — calls have their own
      // dedicated hotkey (hotkeyToggleCall above).
      const micRunning = memoActive || dictateActive;
      log('[hotkey] toggleMic — micRunning=', micRunning);
      if (micRunning) {
        void stopVoice();
      } else {
        // Capture composer cursor BEFORE the rest of the hotkey path
        // (which may not shift focus, but reading at the gesture site
        // is the canonical pattern — same as the pointerdown handler).
        // If textarea was focused when the hotkey fired, this is the
        // user's caret; if focus was elsewhere, it's the last-known
        // selection state, which is still a reasonable insertion point.
        // Hotkey = TAP semantics (no press-and-hold variant).
        void startMicMode('tap', captureComposerCursor());
      }
      return;
    }
  }, true);

  // ── Refresh button ──
  // Forces a SW update check + WAITS for the new SW to install before
  // reloading. iOS PWA suspends the page aggressively, so the periodic
  // reg.update() polling rarely fires in practice — devices end up stuck
  // on an old cached SW indefinitely.
  //
  // Bug fix 2026-05-01: the previous version called `await reg.update()`
  // (which resolves on update CHECK initiated, NOT install complete),
  // then immediately tried `reg.waiting?.postMessage(SKIP_WAITING)` —
  // but `reg.waiting` is null at that point because the new SW is still
  // in `installing` state. Then `location.reload()` fired, the page
  // reloaded under the OLD SW, and the new install (if it succeeded at
  // all) didn't take over until a SECOND refresh click. With APP_SHELL
  // drift causing install to fail outright (cache.addAll atomic 404),
  // it never took over at all — PWA permanently stuck on the last
  // version with a clean install.
  //
  // New flow: update → wait for installing→installed → SKIP_WAITING →
  // wait for controllerchange (which reloads via the index.html listener)
  // → fall through to manual reload only if no update happened.
  const btnRefresh = document.getElementById('btn-refresh');
  if (btnRefresh) {
    btnRefresh.onclick = async () => {
      try { void webrtcControls.closeIfOpen('refresh-button'); } catch {}
      try { player.pause(); player.src = ''; player.load(); } catch {}

      // Run keyterms + settings rehydrate in parallel with the SW
      // update flow — independent work, no need to serialize.
      const sideEffects = Promise.all([
        (async () => {
          try {
            const km = await import('./keyterms.ts');
            await km.rehydrateFromSeed();
          } catch (err) {
            diag(`refresh: keyterms rehydrate failed: ${(err as Error)?.message ?? err}`);
          }
        })(),
        (async () => {
          try { await settings.reload(); }
          catch (err) {
            diag(`refresh: settings reload failed: ${(err as Error)?.message ?? err}`);
          }
        })(),
      ]);

      let willControllerChangeReload = false;
      try {
        const reg = await navigator.serviceWorker?.getRegistration();
        if (reg) {
          // Kick off update check. Resolves when the check completes —
          // a new worker (if any) is now in reg.installing.
          await reg.update();
          const newWorker = reg.installing || reg.waiting;
          if (newWorker && newWorker !== reg.active) {
            diag(`refresh: new SW detected, state=${newWorker.state}`);
            willControllerChangeReload = await waitForSwActivation(newWorker, 8000);
            if (!willControllerChangeReload) {
              diag('refresh: SW activation timed out — falling back to plain reload');
            }
          } else {
            diag('refresh: no new SW (already on latest)');
          }
        }
      } catch (err) {
        diag(`refresh: SW update failed: ${(err as Error)?.message ?? err}`);
      }

      await sideEffects;

      // If a SW activation is in flight, the index.html `controllerchange`
      // listener will reload us. Don't double-reload (causes a visible
      // flash). If no activation is happening, manual reload to pick up
      // keyterms / settings refresh.
      if (!willControllerChangeReload) {
        diag('refresh: location.reload()');
        location.reload();
      } else {
        diag('refresh: awaiting controllerchange auto-reload');
      }
    };
  }

  // SW passive-update detector — see swLifecycle.ts.
  initPassiveUpdateDetector();
  initBuildStampWatch();

  // Listen mode bootstrap — URL flag for headless smoke tests. Auto-arms
  // Listen on boot when ?listen=1 is present so the smoke can drive
  // synthetic frames in (?listen_mock_mic=1). The flag also accepts
  // ?silence_sec=N to compress the silence window for fast tests.
  // Page-lifetime ONLY (overrideForSession): set() would PUT it into the
  // account's synced prefs. On 2026-10-27 a smoke did exactly that and
  // left real call mode sending on every one-second pause.
  try {
    const qs = new URLSearchParams(location.search);
    if (qs.get('listen') === '1') {
      const sec = Number(qs.get('silence_sec'));
      if (Number.isFinite(sec) && sec > 0) settings.overrideForSession('silenceSec', sec);
      // Defer briefly so settings.load() + audio prime can settle.
      setTimeout(() => { void startListen(); }, 50);
    }
  } catch { /* noop */ }

  log('page loaded, UA:', navigator.userAgent);

  // Console-typeable nuclear reset for stuck SW updates — see
  // swLifecycle.ts. Exposes `__forceUpdate()` on window.
  installForceUpdateConsoleHook();

  // Background prefetch of the VAD assets so the first BargeDetector.start()
  // doesn't pay the ~14.7 MB download cost mid-tap.
  //
  // Tuning history:
  //   v0.426 (2026-05-04): 5s delay, 5 fetches in PARALLEL.
  //   v0.435 (2026-05-05): 30s delay, serialized one-at-a-time.
  //   v0.440 (2026-05-05): immediate fire + speechVad.start AWAITS the
  //     prefetch promise. Field repro on hostile network (Mac Chrome
  //     T-Mobile 5G ~78 KB/s effective): the 30s delay didn't help
  //     because the user clicks Call within seconds of page load,
  //     well before the prefetch starts. MicVAD.new fires its OWN
  //     fetch which the 15s watchdog cancels mid-download — cache
  //     never populates → every retry fails identically.
  //
  //     New design: prefetch starts at page-ready and exposes its
  //     completion promise on `window.__vadPrefetchPromise__`.
  //     speechVad.start awaits that promise BEFORE constructing
  //     MicVAD. On slow networks the user's first call waits for
  //     the cache to populate (could be 30-60s on really bad links)
  //     but subsequent calls hit the warm cache instantly. On fast
  //     networks the prefetch is well done before any click, no
  //     visible delay.
  //
  //   Fetch order: lib bundle FIRST (smallest + needed first), then
  //   model + worklet + ort runtime.
  const prefetchUrls = [
    '/build/vendor/vad-web.mjs',
    '/assets/vad/silero_vad_legacy.onnx',
    '/assets/vad/vad.worklet.bundle.min.js',
    '/assets/vad/ort-wasm-simd-threaded.mjs',
    '/assets/vad/ort-wasm-simd-threaded.wasm',
  ];
  // Skip the VAD prefetch entirely when barge is disabled. The slider
  // 0% position sets bargeIn=false and means "I do not want barge to
  // run at all" — no detector is constructed, so loading 14.7 MB of
  // Silero assets is pure waste. Save bandwidth + parse time.
  const bargeEnabled = !!(settings.get() as any).bargeIn;
  if (!bargeEnabled) {
    log('VAD prefetch: skipped — barge disabled (slider 0%)');
    (window as any).__vadPrefetchPromise__ = Promise.resolve();
  } else {
    (window as any).__vadPrefetchPromise__ = (async () => {
      const t0 = performance.now();
      for (const url of prefetchUrls) {
        try {
          const r = await fetch(url);
          await r.text();
        } catch { /* best-effort warm */ }
      }
      log(`VAD prefetch: ${prefetchUrls.length} assets sequentially warmed in ${Math.round(performance.now() - t0)}ms`);
    })();
    // Lib parse — small additional step after prefetch promise.
    (window as any).__vadPrefetchPromise__.then(async () => {
      try {
        const speechVad = await import('./audio/shared/speechVad/index.ts');
        const supported = await speechVad.isSupported();
        log(`VAD prefetch: lib parsed, supported=${supported}`);
      } catch (e: any) {
        log(`VAD prefetch: lib import failed: ${e?.message}`);
      }
    });
  }
}

// ─── Session resume (drawer tap) ────────────────────────────────────────────

// ─── Session history backfill ────────────────────────────────────────────────

let historyLoaded = false;

async function backfillHistory() {
  if (historyLoaded) { diag('backfill: skip (already loaded)'); return; }
  historyLoaded = true;
  // The transcriptStore + projection + reconciler pipeline is the
  // canonical render path — it populates the chat on resume() / drawer
  // click, so direct backfill appends would be duplicate work. Retained
  // as a one-shot guard so callers can await it without side effects.
  diag('backfill: skip (store path is canonical)');
}

// ─── Go ─────────────────────────────────────────────────────────────────────

boot().catch(err => {
  console.error('Parley boot failed:', err);
  document.body.textContent = `Boot error: ${err.message}`;
});
