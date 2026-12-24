// Docs drawer tab — the doc SHELF: a compact list of agent-pushed
// documents + a single reader (design doc: parley-docs-panel-ux-
// research-2026-07-07.md — "list + reader", the Claude/Gemini/Open WebUI
// consensus; never a tab strip).
//
// Views: READER (default — the active doc) and LIST (via the generic
// Docs rail button / the tab strip's "+N" overflow chip). Tapping a
// list row activates it and returns to the reader. An agent push
// adds-or-replaces by path identity and re-activates (docStore.setDoc).
//
// The reader carries NO list breadcrumb (Regression: the
// old `‹ All docs (n)` link "goes back to the main docs view, but feels
// like it's doing that in the current tab since there's no panel tint
// highlight change" — redundant nav that lied about state). The Docs
// rail button IS the list entry now; view changes announce themselves
// via `parley:doc-view-changed` so the rail (docTabs.ts) can keep its
// tint honest about which view is showing.
//
// The host's single shared header action button is view-dependent:
// reader → "Close" (remove active doc), list → "Clear all". Reader adds
// its own Download action (single file via Blob + <a download>).
//
// Rendering is unchanged from v1: markdown through the shared XSS-safe
// miniMarkdown (styled by the `.line .text / .pin-item-body /
// .doc-drawer-content` group in app.css), HTML in a sandboxed iframe,
// everything else plain text.
//
// The iframe is `sandbox="allow-same-origin"` — scripts, forms and
// popups stay blocked, but the origin must NOT be opaque or the browser
// refuses every subresource load and no image in an agent-authored HTML
// doc can render at all (measured 2026-09-04; see the comment at the
// frame construction). Agent-pushed content is still untrusted: the
// combination that would matter is `allow-scripts allow-same-origin`
// together, and scripts remain blocked. Guarded by the
// `doc-html-images-render` smoke, which asserts both halves.

import type { RightDrawerModule, RightDrawerModuleContext } from '../host.ts';
import { apiUrl } from '../../apiBase.ts';
import { buildPlayerStrip, dropEngine, isAudioPurged, audioUrlFor, fmtClock } from '../capturePlayer.ts';
import { buildFrameStrip } from '../captureFrames.ts';
import { icon, docKindIcon, docKindLabel, type GlyphName } from '../../ui/icons.ts';
import { miniMarkdown } from '../../util/markdown.ts';
import { stripLeadingTitleHeading } from '../docTitleDedupe.ts';
import { currentDoc, tabOrderDocs, selectDoc, removeDocsFor, removeDoc, clearDocs, setTabOrder, snapshotDocs, restoreDocs, type DocState, setDoc, listDocs, listGroup, setListGroup, docCount } from '../docStore.ts';
import { toggleDocFullscreen, syncExpandButtons } from '../docFullscreen.ts';
import { loadSortable } from '../sortableLoader.ts';
import { formatRelativeTime } from './common.ts';
import { mountRecentlyDeletedSection } from './recentlyDeleted.ts';
import { closedDocs, type ClosedDocMeta } from '../docStore.ts';
import { reopenClosedDoc, resolveDocArtifact } from '../docShelfSync.ts';
import { externalLinkTarget } from '../../native/externalLinks.ts';
import type { DocShelfSnapshot } from '../docStore.ts';
import { log } from '../../util/log.ts';
import { toast } from '../../toast.ts';

export type DocView = 'reader' | 'list';

/** The doc module grows a view handle beyond the host's module contract:
 *  the rail doc-tabs open the READER on a specific doc while the generic
 *  Docs rail button opens the LIST (management home — Clear all lives
 *  there), so callers outside the panel need to aim the next render. */
export interface DocModule extends RightDrawerModule {
  setView(v: DocView): void;
  getView(): DocView;
  /** No document on the shelf: the panel shows its empty state, which is
   *  neither a reader to step back from nor a list. */
  isEmpty(): boolean;
}

export function createDocModule(opts: {
  panel: HTMLElement;
  body: HTMLElement;
  empty: HTMLElement;
  onSelect?: () => void;
  /** Capture docs carry their companion chat (doc_show chat_id) — the
   *  reader's "Open chat" link routes through the same drill machinery
   *  pin jumps use ("a link from the meeting recording doc to the
   *  companion session so the user can ask questions about it",
   *  2026-08-26). */
  /** `artifactId`: the document's transcript card in that chat, when it
   *  has one — the chat opens AT the card (docs/ARTIFACTS.md). */
  onOpenChat?: (chatId: string, artifactId?: string | null) => void;
}): DocModule {
  let view: DocView = 'reader';
  // Temporary Undo after a close / clear-all. An
  // IN-FLOW bar at the top of the panel — it pushes the content down
  // instead of floating over it, so it can never shadow a doc's title
  // row, its ×, or the list's rows (the exact complaint the old floating
  // "Closed …" status earned on 2026-10-12). Auto-hides; ✕ dismisses;
  // a newer close replaces it.
  const undo = createUndoBar(opts.panel);
  let lastCtx: RightDrawerModuleContext | null = null;
  // A close that arrived from another device (docShelfSync) gets an Undo
  // too; restoring re-shelves the docs here and contributes them back.
  window.addEventListener('parley:doc-shelf-closed', (ev: Event) => {
    const d = (ev as CustomEvent).detail as { snapshot: DocShelfSnapshot; titles: string[] } | undefined;
    if (!d || !d.titles?.length) return;
    const msg = d.titles.length === 1 ? `Closed "${d.titles[0]}" on another device` : `Closed ${d.titles.length} documents on another device`;
    undo.show(msg, () => {
      restoreDocs(d.snapshot);
      if (lastCtx) rerender(lastCtx);
    });
  });
  /** ALL view mutations go through here: the rail's doc tabs tint by
   *  which view the panel shows (docTabs.ts), and they can only stay
   *  honest if every flip — external setView OR an internal list/reader
   *  hop — announces itself. */
  // Reading position per doc (Regression: preserve reading position across document switches). The reader re-renders into the body on
  // every switch, so the offset has to be remembered by doc id: saved as
  // the user scrolls, restored right after the next render of that doc.
  // The scroller is the body in the panel and the column in full screen.
  const scrollPos = new Map<string, number>();
  let shownDocId: string | null = null;
  const scroller = (): HTMLElement =>
    (opts.body.classList.contains('doc-fullscreen-body') && opts.body.parentElement) ? opts.body.parentElement : opts.body;
  // A restore is not one write: the panel re-lays out for a few hundred
  // ms after a switch (drawer width, late content) and scroll anchoring
  // then moves the offset. So the saved value is re-applied while the
  // layout settles, our own scroll events are ignored meanwhile, and any
  // user input ends the restore at once — the reader is never yanked.
  const RESTORE_MS = 600;
  let restoringUntil = 0;
  let lastUserInput = 0;
  for (const ev of ['wheel', 'touchmove', 'keydown', 'pointerdown']) {
    window.addEventListener(ev, () => { lastUserInput = performance.now(); }, { capture: true, passive: true });
  }
  const rememberScroll = (): void => {
    if (shownDocId && performance.now() >= restoringUntil) scrollPos.set(shownDocId, scroller().scrollTop);
  };
  let restoreGeneration = 0;
  const restoreScroll = (docId: string, follow: boolean): void => {
    const generation = ++restoreGeneration;
    const target = scrollPos.get(docId) ?? 0;
    const started = performance.now();
    restoringUntil = started + RESTORE_MS;
    const apply = (): void => {
      if (generation !== restoreGeneration) return;
      if (shownDocId !== docId || lastUserInput > started) { restoringUntil = 0; return; }
      const el = scroller();
      const top = follow ? el.scrollHeight - el.clientHeight : target;
      if (el.scrollTop !== top) el.scrollTop = top;
      if (performance.now() < restoringUntil) requestAnimationFrame(apply);
      else restoringUntil = 0;
    };
    apply();
  };
  opts.body.addEventListener('scroll', rememberScroll, { passive: true });
  document.addEventListener('scroll', (e) => {
    if (shownDocId && (e.target as Element | null)?.classList?.contains('doc-fullscreen-column')) rememberScroll();
  }, true);

  const setViewState = (v: DocView): void => {
    if (view === v) return;
    view = v;
    try { window.dispatchEvent(new CustomEvent('parley:doc-view-changed')); } catch { /* non-browser */ }
  };
  // True mid-drag in the list view. Renders bail while set: render()
  // does innerHTML='', which would yank the dragged row out from under
  // Sortable (same guard the pinned-session reorder uses).
  let listDragActive = false;
  // Swallow the click the browser fires right after a drag so a reorder
  // never doubles as a row-select (window-gated: only set on a real
  // drag end, so plain taps still select). On the stable body element
  // because the <ul> itself is rebuilt in onEnd.
  let suppressClickUntil = 0;
  opts.body.addEventListener('click', (e) => {
    if (Date.now() > suppressClickUntil) return;
    suppressClickUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  const render = (ctx: RightDrawerModuleContext) => {
    lastCtx = ctx;
    if (listDragActive) return;
    const doc = currentDoc();
    if (!doc) setViewState('reader');   // empty shelf → empty state, not a list

    // The drawer-header action sits next to the panel title, where a
    // button reads as PANEL chrome — so it must never destroy a document
    // (regression: "Close" there implied closing the view
    // but removed the doc). Reader view: header action hidden; removal
    // lives in the doc's own header row as a trash icon beside Download.
    // List view: "Clear all" is fine — it sits directly above the rows
    // it acts on.
    if (ctx.clearButton) {
      ctx.clearButton.hidden = !doc || view !== 'list';
      // One "Clear" across the shelf (spec 2026-12-16, E1–E3): the same
      // word the Pins and Activity panels use.
      ctx.clearButton.textContent = 'Clear';
      ctx.clearButton.setAttribute('aria-label', 'Clear all documents');
      ctx.clearButton.setAttribute('title', 'Close every document on the shelf');
    }
    // Follow a growing shared transcript only for readers already at its tail.
    const reader = scroller();
    const follow = !!doc && doc.source === 'capture'
      && isLiveCaptureDoc(doc) && (doc.id !== shownDocId && !scrollPos.has(doc.id)
        || (doc.id === shownDocId && reader.clientHeight > 0
          && reader.scrollHeight - reader.clientHeight - reader.scrollTop < 32));
    rememberScroll();
    const transcript = opts.body.querySelector<HTMLElement>('.meeting-transcript');
    if (doc && view === 'reader' && doc.id === shownDocId && doc.captureId && isLiveCaptureDoc(doc)
        && transcript?.dataset.liveTitle === doc.title && doc.format === 'markdown') {
      const { rest, meta } = splitLeadingMetaLine(doc.content, doc.format);
      renderMeeting(transcript, stripLeadingTitleHeading(rest, doc.title), doc.captureId, true, doc.startedAt);
      const subtitle = opts.body.querySelector('.doc-drawer-subtitle');
      if (subtitle && meta) subtitle.textContent = meta;
      const info = opts.body.querySelector<HTMLElement>('.doc-drawer-metaline')!;
      info.replaceChildren();
      renderMetaLine(info, doc, { recordedMeta: null, live: true, speakers: countSpeakers(transcript) });
      restoreScroll(doc.id, follow);
      return;
    }
    opts.body.innerHTML = '';
    if (!doc) {
      shownDocId = null;
      opts.empty.hidden = false;
      opts.body.hidden = true;
      // Recently Deleted must stay reachable with an EMPTY shelf — the
      // likeliest moment to need it is right after discarding your only
      // meeting doc (its shelf entry leaves with the discard). Same
      // self-hiding section the list view carries; zero chrome at n=0.
      // Recently closed likewise: an empty shelf is exactly when you
      // want the thing you just put away back. Re-mounted each render
      // (idempotent), newest first.
      opts.empty.querySelector('.recently-closed')?.remove();
      mountRecentlyClosedSection(opts.empty, ctx);
      mountRecentlyDeletedSection(opts.empty);
      return;
    }
    opts.empty.hidden = true;
    opts.body.hidden = false;

    if (view === 'list') { shownDocId = null; renderList(ctx); return; }
    renderReader(ctx, doc);
    shownDocId = doc.id;
    // Always (re)set it: replacing the body's children leaves the
    // scroller's old offset in place, so a doc never scrolled would
    // otherwise open wherever the previous one was.
    restoreScroll(doc.id, follow);
  };

  const rerender = (ctx: RightDrawerModuleContext) => render(ctx);

  function renderList(ctx: RightDrawerModuleContext): void {
    const back = document.createElement('button');
    back.className = 'doc-shelf-back';
    back.textContent = '‹ Back to document';
    back.onclick = () => { setViewState('reader'); rerender(ctx); };

    // Group by: Kind (Documents / Meetings sections, Arc-sidebar style)
    // or Recent (one flat list). Design pass 2026-11-07. Per device.
    const toolbar = document.createElement('div');
    toolbar.className = 'doc-shelf-toolbar';
    const seg = document.createElement('div');
    seg.className = 'doc-shelf-seg';
    seg.setAttribute('role', 'tablist');
    seg.setAttribute('aria-label', 'Group documents by');
    for (const [key, label] of [['kind', 'Kind'], ['recent', 'Recent']] as const) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'doc-shelf-seg-btn' + (listGroup() === key ? ' on' : '');
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', listGroup() === key ? 'true' : 'false');
      b.dataset.group = key;
      b.textContent = label;
      b.onclick = () => { setListGroup(key); rerender(ctx); };
      seg.appendChild(b);
    }
    toolbar.appendChild(back);
    toolbar.appendChild(seg);
    opts.body.appendChild(toolbar);

    // TAB order, not newest-activity order (doc-tabs 2026-08-26): the
    // rail tabs, this list, and the ⌘⇧n hotkeys must agree on what
    // "position n" means, and the list rows drag-commit into the same
    // order the tabs read. Grouped by kind, that order is the Documents
    // section followed by the Meetings section; a drag reorders within
    // its section and the commit reads every section's rows in turn.
    const buildRow = (d: DocState): HTMLElement => {
      const li = document.createElement('li');
      li.className = 'doc-shelf-item' + (d.id === currentDoc()?.id ? ' active' : '');
      li.dataset.docId = d.id;
      const main = document.createElement('button');
      main.className = 'doc-shelf-item-main';
      const title = document.createElement('span');
      title.className = 'doc-shelf-item-title';
      appendKindGlyph(title, d);
      title.appendChild(document.createTextNode(d.title));
      const meta = document.createElement('span');
      meta.className = 'doc-shelf-item-meta';
      meta.textContent = `${docKindLabel(d)} · ${formatRelativeTime(d.updatedAt)}`;
      if (d.path) meta.title = d.path;
      main.appendChild(title);
      main.appendChild(meta);
      main.onclick = () => { selectDoc(d.id); setViewState('reader'); rerender(ctx); };
      // Drag hint (hover-only, CSS): the rows reorder — whole row drags.
      const grip = document.createElement('span');
      grip.className = 'doc-shelf-item-grip';
      grip.setAttribute('aria-hidden', 'true');
      grip.innerHTML = '<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="5.5" cy="3.5" r="1.4"/><circle cx="10.5" cy="3.5" r="1.4"/><circle cx="5.5" cy="8" r="1.4"/><circle cx="10.5" cy="8" r="1.4"/><circle cx="5.5" cy="12.5" r="1.4"/><circle cx="10.5" cy="12.5" r="1.4"/></svg>';
      li.appendChild(grip);
      li.appendChild(main);

      const close = document.createElement('button');
      close.className = 'doc-shelf-item-close';
      close.type = 'button';
      close.innerHTML = icon('close', { size: 16 });
      close.setAttribute('aria-label', `Close "${d.title}"`);
      close.title = 'Close — file stays on disk';
      close.onclick = (e) => {
        e.stopPropagation();
        const snap = snapshotDocs();
        removeDoc(d.id);
        rerender(ctx);
        undo.show(`Closed "${d.title}"`, () => {
          restoreDocs(snap);
          setViewState('list');
          rerender(ctx);
        }, { y: e.clientY });
      };
      li.appendChild(close);
      return li;
    };

    const all = tabOrderDocs();
    const sections: Array<{ label: string | null; docs: DocState[] }> = listGroup() === 'kind'
      ? [
          { label: 'Documents', docs: all.filter((d) => d.source !== 'capture') },
          { label: 'Meetings', docs: all.filter((d) => d.source === 'capture') },
        ].filter((s) => s.docs.length > 0)
      : [{ label: null, docs: all }];
    for (const section of sections) {
      if (section.label) {
        const h = document.createElement('div');
        h.className = 'doc-shelf-group';
        h.textContent = section.label;
        opts.body.appendChild(h);
      }
      const ul = document.createElement('ul');
      ul.className = 'doc-shelf-list';
      for (const d of section.docs) ul.appendChild(buildRow(d));
      opts.body.appendChild(ul);
      installListDragReorder(ul, ctx);
    }

    // Recently Deleted (B2, 2026-08-18 incident lineage) — discarded
    // captures' management home. The LIST view is where it belongs:
    // this view is already the shelf's management surface ("Clear all"
    // lives here), captures are docs-adjacent (their transcripts ARE
    // shelf docs), and a collapsed bottom section adds no new chrome —
    // it self-hides when nothing is deleted. Full rationale + the
    // rejected session-drawer-lens alternative: recentlyDeleted.ts.
    mountRecentlyClosedSection(opts.body, ctx);
    mountRecentlyDeletedSection(opts.body);
  }

  // Recently closed (2026-11-07): the last ten shelf entries put away,
  // from the proxy's shelf record (docShelfSync mirrors it into the
  // store). A collapsed section at the foot of the list, same shape as
  // Recently Deleted — a history of what the agent showed and you
  // closed, not a file browser (the mainstream apps draw the line
  // there too: Claude's Artifacts tab, canvas inside its chat).
  let recentlyClosedExpanded = false;
  function mountRecentlyClosedSection(host: HTMLElement, ctx: RightDrawerModuleContext): void {
    const rows = closedDocs();
    if (!rows.length) return;
    const section = document.createElement('div');
    // Own root class: recentlyDeleted's idempotent re-mount removes the
    // first `.recently-deleted` under the host, which must not be us.
    section.className = 'recently-closed';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'recently-deleted-toggle';
    toggle.setAttribute('aria-expanded', String(recentlyClosedExpanded));
    const caret = document.createElement('span');
    caret.className = 'recently-deleted-caret';
    caret.innerHTML = icon('chevronRight', { size: 14 });
    const label = document.createElement('span');
    label.className = 'recently-deleted-label';
    label.textContent = `Recently closed (${rows.length})`;
    toggle.append(caret, label);
    section.appendChild(toggle);
    const ul = document.createElement('ul');
    ul.className = 'recently-deleted-list';
    ul.hidden = !recentlyClosedExpanded;
    section.appendChild(ul);
    toggle.onclick = () => {
      recentlyClosedExpanded = !recentlyClosedExpanded;
      toggle.setAttribute('aria-expanded', String(recentlyClosedExpanded));
      ul.hidden = !recentlyClosedExpanded;
    };
    for (const c of rows) {
      const li = document.createElement('li');
      li.className = 'recently-deleted-item recently-closed-item';
      li.dataset.docId = c.id;
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'recently-deleted-item-main recently-closed-item-main';
      const title = document.createElement('span');
      title.className = 'recently-deleted-item-title';
      appendKindGlyph(title, { source: c.source, format: c.format, title: c.title });
      title.appendChild(document.createTextNode(c.title));
      const meta = document.createElement('span');
      meta.className = 'recently-deleted-item-meta';
      meta.textContent = `${docKindLabel(c)} · closed ${formatRelativeTime(c.closedAt)}`;
      if (c.path) meta.title = c.path;
      main.append(title, meta);
      const reopen = async (ev: Event) => {
        ev.stopPropagation();
        li.classList.add('busy');
        const ok = await reopenClosedDoc(c as ClosedDocMeta);
        if (ok) { setViewState('reader'); rerender(ctx); }
        else {
          li.classList.remove('busy');
          window.dispatchEvent(new CustomEvent('parley:pin-error', { detail: { message: `Could not reopen "${c.title}" — its content is no longer available` } }));
        }
      };
      main.onclick = reopen;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recently-deleted-restore';
      btn.textContent = 'Reopen';
      btn.setAttribute('aria-label', `Reopen "${c.title}"`);
      btn.onclick = reopen;
      li.append(main, btn);
      ul.appendChild(li);
    }
    host.appendChild(section);
  }

  /** Drag-reorder for the list rows — the same order the rail tabs
   *  show, committed through the same setTabOrder. Unlike the pinned
   *  sessions list, this <ul> is REBUILT every render (renderList
   *  recreates it), so the Sortable instance is per-build and the old
   *  one is discarded with its element; the wired-once guard the
   *  sessions list needs doesn't apply. */
  function installListDragReorder(ul: HTMLElement, ctx: RightDrawerModuleContext): void {
    void loadSortable().then((Sortable) => {
      if (!Sortable || !ul.isConnected) return;
      Sortable.create(ul, {
        draggable: 'li.doc-shelf-item',
        // Presses on the row's ✕ fall through to remove, not a drag.
        filter: '.doc-shelf-item-close',
        preventOnFilter: false,
        // Fallback clone instead of native HTML5 DnD — touch support +
        // a styleable lifted card (same rationale as sessionDrawer).
        forceFallback: true,
        fallbackOnBody: true,
        fallbackClass: 'doc-shelf-drag-floating',
        fallbackTolerance: 4,
        animation: 180,
        easing: 'cubic-bezier(0.2, 0, 0, 1)',
        ghostClass: 'doc-shelf-drag-ghost',
        // Long-press pickup on touch so a tap still selects and a
        // vertical swipe still scrolls; mouse drags immediately.
        delay: 160,
        delayOnTouchOnly: true,
        touchStartThreshold: 4,
        onStart: () => { listDragActive = true; },
        onEnd: () => {
          // Release the rebuild lock BEFORE the commit so setTabOrder's
          // change event repaints the list (and the rail tabs).
          listDragActive = false;
          suppressClickUntil = Date.now() + 350;
          // Every section's rows in turn — the one tab order.
          const ids = (Array.from(opts.body.querySelectorAll('.doc-shelf-list li.doc-shelf-item')) as HTMLElement[])
            .map((li) => li.dataset.docId || '')
            .filter(Boolean);
          setTabOrder(ids);
          rerender(ctx);
        },
      });
    });
  }

  function renderReader(ctx: RightDrawerModuleContext, doc: DocState): void {
    const live = isLiveCaptureDoc(doc);
    const isMeeting = doc.source === 'capture' && !!doc.captureId;
    const hasAudio = isMeeting && !live && !isAudioPurged(doc.captureId!);
    // The document header (web↔iPhone unification, spec 2026-12-16 —
    // "Document header"; identical in the panel and the full-screen
    // reader, which borrows this very body node):
    //   title row  kind glyph · title (one line) · [Chat] [Full screen] [⋯] [✕]
    //   meta line  "Markdown · updated 2h ago" / "Meeting · 15 Dec 11:54 · 42:10 · 3 speakers"
    //   meetings   the player strip, inside the head so it sticks with it
    // ONE sticky block (design pass closing a long document required scrolling to the top), the body's first child, so the close
    // and the player are at hand at any scroll position.
    const header = document.createElement('div');
    header.className = 'doc-drawer-header';

    const titleEl = document.createElement('div');
    titleEl.className = 'doc-drawer-title';
    appendKindGlyph(titleEl, doc);
    const titleText = document.createElement('span');
    titleText.className = 'doc-drawer-title-text';
    titleText.textContent = doc.title;
    titleText.title = doc.title;
    titleEl.appendChild(titleText);
    // Chat · Full screen · ⋯ as one group: on a wide head it sits on the
    // title row; in a narrow panel it drops under the meta line (CSS
    // container query on the body) so the title keeps a readable width.
    const actions = document.createElement('span');
    actions.className = 'doc-drawer-head-actions';

    // Chat — "show in chat": the chat that showed this document, opened
    // at its card where it has one (docs/ARTIFACTS.md). Icon AND word,
    // the iPhone's "Show in chat" and the web's old icon-only "Open chat"
    // made one control.
    if (doc.chatId) {
      const openChat = document.createElement('button');
      openChat.className = 'doc-drawer-openchat';
      openChat.type = 'button';
      openChat.innerHTML = icon('openInChat', { size: 16 }) + '<span class="doc-drawer-openchat-label">Chat</span>';
      openChat.setAttribute('aria-label', 'Show in chat');
      openChat.title = 'Show in chat';
      openChat.onclick = () => {
        void resolveDocArtifact(doc).then((ref) => {
          if (ref) opts.onOpenChat?.(ref.chatId, ref.artifactId);
          else opts.onOpenChat?.(doc.chatId!, null);
        });
        // Mobile: the main view is what the user asked for — same
        // close-on-drill the pin jump uses (pins.ts).
        if (window.innerWidth < 700) ctx.close();
      };
      actions.appendChild(openChat);
    }

    // Full screen (2026-11-03, docFullscreen.ts; desktop only — the phone
    // sheet is already the whole screen): the DOCUMENT, not the panel, in
    // a reading column; Esc or the same glyph brings it back.
    const exp = document.createElement('button');
    exp.className = 'doc-drawer-expand';
    exp.type = 'button';
    exp.innerHTML = icon('fullScreen', { size: 16, className: 'glyph-expand' }) + icon('fullScreenExit', { size: 16, className: 'glyph-collapse' });
    exp.onclick = () => { toggleDocFullscreen(); };
    actions.appendChild(exp);

    const rename = () => startRename(titleEl, titleText, doc);
    const menuItems: MenuItem[] = [];
    if (isMeeting) {
      menuItems.push({ id: 'download', label: 'Download transcript', icon: 'download', run: () => downloadDoc(doc) });
      if (hasAudio) menuItems.push({ id: 'download-recording', label: 'Download recording', icon: 'download', run: () => {
        if (opts.body.querySelector('.doc-frames:not([hidden])')) toast('Audio only. Camera frames stay in the meeting.');
        downloadCaptureAudio(doc);
      } });
    } else {
      menuItems.push({ id: 'download', label: 'Download', icon: 'download', run: () => downloadDoc(doc) });
    }
    if (canShareDocs()) menuItems.push({ id: 'share', label: 'Share…', icon: 'share', run: () => { void shareDoc(doc); } });
    if (isMeeting) menuItems.push({ id: 'rename', label: 'Rename…', icon: 'rename', run: rename });
    if (isMeeting && !live) {
      menuItems.push({
        id: 'delete-meeting', label: 'Delete meeting…', icon: 'trash', danger: true,
        run: async () => {
          if (!window.confirm(`Delete “${doc.title}” including its transcript, recording and camera frames? You can restore the meeting from Recently Deleted. A chat that holds nothing else is removed with it.`)) return;
          const captureId = doc.captureId!;
          try {
            const res = await fetch(apiUrl(`/api/parley/captures/${encodeURIComponent(captureId)}/discard`), {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reason: 'user_discard_document' }),
            });
            if (!res.ok) throw Error();
            dropEngine(captureId);
            removeDocsFor({ captureId });
          } catch { toast('Could not delete the meeting. Try again.'); }
        },
      });
    }
    actions.appendChild(buildMoreMenu(menuItems));
    titleEl.appendChild(actions);

    // Close-from-shelf — ✕, NOT a trash can:
    // closing only removes the shelf entry; the file on disk is untouched
    // and the agent can re-display it.
    const rm = document.createElement('button');
    rm.className = 'doc-drawer-remove';
    rm.type = 'button';
    rm.innerHTML = icon('close', { size: 16 });
    rm.setAttribute('aria-label', 'Close document (file stays on disk)');
    rm.setAttribute('title', 'Close — file stays on disk');
    rm.onclick = (e: MouseEvent) => {
      const t0 = performance.now();
      const snap = snapshotDocs();
      removeDoc(doc.id);
      try {
        window.dispatchEvent(new CustomEvent('parley:doc-removed', {
          detail: { title: doc.title },
        }));
      } catch { /* non-browser */ }
      rerender(ctx);
      undo.show(`Closed "${doc.title}"`, () => {
        restoreDocs(snap);          // re-activates this doc
        setViewState('reader');
        rerender(ctx);
      }, { y: e.clientY });
      // Close timing probe (Regression: the underlying view refreshed slowly): sync work, then time to the next painted frame.
      const sync = performance.now() - t0;
      requestAnimationFrame(() => requestAnimationFrame(() => log(`[docs] close → next doc painted: sync ${sync.toFixed(1)} ms, paint +${(performance.now() - t0).toFixed(1)} ms, docs=${listDocs().length}`)));
    };
    titleEl.appendChild(rm);
    header.appendChild(titleEl);

    // A leading `_…_` line is METADATA wearing markdown italics —
    // captureTranscribe mints `_Recorded 2026-08-18 10:35 · 1:34:39 ·
    // diarized_` as the transcript's first line. miniMarkdown renders
    // only *asterisk* italics on purpose (underscore italics would
    // corrupt every snake_case identifier in a transcript). Lift it out of
    // the body: a meeting's "Recorded …" line becomes the head's meta
    // line; anything else (the live note) stays a styled subtitle.
    // Presentation-only: downloadDoc writes doc.content verbatim.
    const { meta: docMeta, rest: docBody } = splitLeadingMetaLine(doc.content, doc.format);
    const recordedMeta = isMeeting && docMeta && /^Recorded\b/.test(docMeta) ? docMeta : null;

    const metaLine = document.createElement('div');
    metaLine.className = 'doc-drawer-metaline';
    header.appendChild(metaLine);

    // Player strip — capture transcripts only (§3.6): stream the stitched
    // audio, tap a transcript timestamp to seek. NOT while live (field bug
    // 2026-07-09: the endpoint 409s until the capture is terminal). The
    // strip's <audio> engine outlives this render (capturePlayer engine
    // cache) — switching docs and back keeps buffered audio and position.
    if (hasAudio) header.appendChild(buildPlayerStrip(doc));
    opts.body.appendChild(header);
    // Camera frames, synced to the audio (captureFrames.ts).
    // Below the sticky head, above the transcript; hidden when the capture
    // kept no frames.
    if (hasAudio) opts.body.appendChild(buildFrameStrip(doc.captureId!));

    if (docMeta && !recordedMeta) {
      const sub = document.createElement('div');
      sub.className = 'doc-drawer-subtitle';
      sub.textContent = docMeta;
      opts.body.appendChild(sub);
    }

    syncExpandButtons();

    if (doc.format === 'html') {
      const frame = document.createElement('iframe');
      frame.className = 'doc-drawer-frame';
      // No scripts, no forms, no popups — but DO allow same-origin, or
      // the frame gets an opaque origin and the browser refuses every
      // subresource load, so no image in an agent-authored HTML doc can
      // ever render. Measured in the real frame (2026-09-04):
      //   sandbox=""                  → no network request at all
      //   sandbox="allow-same-origin" → proxy image URL loads, 200
      // The dangerous combination is `allow-scripts allow-same-origin`
      // together, which lets framed script reach the parent origin.
      // Scripts stay blocked here, so there is nothing to abuse it.
      // Local paths still cannot resolve — the doc tool rewrites them
      // to /api/parley/media/<id> URLs before the content ships.
      frame.setAttribute('sandbox', 'allow-same-origin');
      // Moving the body between panel and overlay reloads srcdoc. Apply
      // reader defaults only to the expanded page, below authored styles.
      frame.addEventListener('load', () => {
        const page = frame.contentDocument;
        if (!page?.head || !frame.closest('.doc-fullscreen')) return;
        const style = page.createElement('style');
        style.textContent = `
          @layer reader {
            :where(html) {
              font-size: ${getComputedStyle(opts.body).fontSize};
              line-height: 1.5;
              overflow-wrap: anywhere;
            }
            :where(body, article, main, section) > :where(h1,h2,h3,h4,h5,h6,p,ul,ol,blockquote):not(:has(img,table)) {
              max-width: 38rem; max-width: 76rch;
              margin-inline: auto;
            }
            :where(img) { max-width: 100%; height: auto; }
            :where(body, article, main, section) > :where(img,table) { margin-inline: auto; }
            :where(body, article, main, section) > :where(img) { display: block; }
          }`;
        page.head.prepend(style);
      });
      frame.srcdoc = doc.content;
      opts.body.appendChild(frame);
    } else if (doc.format === 'markdown') {
      const md = document.createElement('div');
      md.className = 'doc-drawer-content';
      // The head already names the document; an agent-written doc that
      // opens with `# <same title>` would print it twice (design pass
      // 2026-11-06). Presentation-only — downloadDoc writes doc.content.
      const body = stripLeadingTitleHeading(docBody, doc.title);
      if (isMeeting && meetingBlocks(body).some(block => block.name)) {
        if (live) md.dataset.liveTitle = doc.title;
        renderMeeting(md, body, doc.captureId!, live, doc.startedAt);
      }
      else md.innerHTML = miniMarkdown(body);
      // Off-origin links leave the app in a NEW window (2026-10-26: a link
      // in a doc navigated the installed PWA away with no way back). The
      // web-wide guard (externalLinkGuard.ts) is the belt; this is the
      // braces for anchors the guard never sees (middle-click, keyboard).
      md.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((a) => {
        if (externalLinkTarget(a.getAttribute('href'), window.location.origin)) { a.target = '_blank'; a.rel = 'noopener'; }
      });
      if (doc.source === 'capture') {
        // Speaker anchors (B2 live-transcript nit): in a diarized wall
        // of text the "**Name:**" runs are the only scan landmarks, and
        // as plain <strong> they weigh the same as the timestamp tokens.
        // Presentation-level tagging + CSS accent; the transcript format
        // itself is untouched.
        tagSpeakerLeads(md);
        if (doc.captureId) wireTapToSeek(md);
      }
      opts.body.appendChild(md);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'doc-drawer-content doc-drawer-plain';
      pre.textContent = doc.content;
      opts.body.appendChild(pre);
    }
    // Filled last: a meeting's speaker count is read off the rendered
    // transcript's speaker anchors.
    renderMetaLine(metaLine, doc, {
      recordedMeta,
      live,
      speakers: isMeeting ? countSpeakers(opts.body) : 0,
    });
  }

  return {
    id: 'doc',
    // "Documents" (spec 2026-12-16, E1): one name for the shelf on both
    // platforms — Documents · Pins · Activity. ("Artifacts", 2026-11-07,
    // survives only in code identifiers and the search palette's API.)
    title: 'Documents',
    count: docCount,
    panel: opts.panel,
    toggleIds: ['btn-doc-drawer-rail'],
    // View aim for out-of-panel callers (rail tabs → reader on a doc,
    // generic Docs button / "+N" chip → list). State-only: the caller's
    // host.select('doc') triggers the render that shows it.
    setView: (v: DocView) => { setViewState(v); },
    getView: () => view,
    isEmpty: () => !currentDoc(),
    render,
    onClear: (ctx) => {
      // Only reachable from list view (the header action is hidden in the
      // reader — see render()); clears the whole shelf.
      const snap = snapshotDocs();
      const n = snap.docs.length;
      clearDocs();
      setViewState('reader');
      ctx.render();
      if (!n) return;
      undo.show(n === 1 ? `Closed "${snap.docs[0].title}"` : `Closed ${n} documents`, () => {
        restoreDocs(snap);
        setViewState('list');
        ctx.render();
      });
    },
    onSelect: () => { opts.onSelect?.(); },
  };
}

/** How long the Undo stays offered. Long enough to notice a mis-tap and
 *  read the bar; short enough that it is a moment, not chrome. */
const UNDO_MS = 12_000;

interface UndoBar {
  /** `near` = the pointer's client Y at the close click: the pop-up is
   *  centred on it (Regression: place actions near the pointer). Without it (Clear all, a close from another device) it
   *  sits at the top of the panel, by the header. It never reaches the
   *  right edge, so the next doc's × / download stay clickable. */
  show(message: string, onUndo: () => void, near?: { y: number }): void;
  hide(): void;
}



function createUndoBar(panel: HTMLElement): UndoBar {
  if (typeof document === 'undefined') return { show() {}, hide() {} };
  const bar = document.createElement('div');
  bar.className = 'doc-undo-bar';
  bar.setAttribute('role', 'status');
  bar.setAttribute('aria-live', 'polite');
  bar.hidden = true;
  const text = document.createElement('span');
  text.className = 'doc-undo-text';
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'doc-undo-action';
  action.textContent = 'Undo';
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'doc-undo-dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.innerHTML = icon('close', { size: 14 });
  bar.append(text, action, dismiss);
  // Floating pop-up (tap anywhere to dismiss). keep the notice centred above the content — so
  // it lives on the BODY as a fixed, centred toast near the top of the
  // app, clear of the reader head, the transcript and every panel
  // control. It shifts nothing. A tap anywhere on it that is not Undo
  // dismisses it.
  document.body.appendChild(bar);
  let timer: number | null = null;
  let pending: (() => void) | null = null;
  const hide = () => {
    if (timer != null) { window.clearTimeout(timer); timer = null; }
    pending = null;
    bar.hidden = true;
  };
  action.addEventListener('click', (e) => {
    e.stopPropagation();
    const fn = pending;
    hide();
    fn?.();
  });
  dismiss.addEventListener('click', (e) => { e.stopPropagation(); hide(); });
  bar.addEventListener('click', hide);
  return {
    show(message, onUndo, near) {
      // Placement is CSS (fixed, centred near the top of the app); the
      // pointer position callers still pass is no longer used.
      void near; void panel;
      text.textContent = message;
      pending = onUndo;
      bar.hidden = false;
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(hide, UNDO_MS);
    },
    hide,
  };
}

/** Split a leading `_…_` metadata line off a markdown doc body.
 *
 *  Deliberately strict — one whole line, both markers, nothing else on
 *  it — so an author who legitimately opens a doc with an italic
 *  *sentence* (asterisks) or an underscored identifier mid-line is
 *  untouched. Non-markdown formats pass through whole: plain text has
 *  no marker convention to strip, and HTML bodies are sandboxed as-is.
 *
 *  The meta line may sit under ONE leading heading (B2 live-transcript
 *  nit): capture transcripts — live pushes AND the transcript-endpoint
 *  heal path — open `# Title` then `_Live transcript — recording in
 *  progress…_` / `_Recorded …_`, so the pt5 first-line-only rule never
 *  caught the app's own most common meta line and the reader showed
 *  raw underscores mid-meeting. Handled HERE, not by normalizing the
 *  server pushDoc: presentation-only keeps doc.content verbatim (the
 *  downloaded file keeps heading + meta and re-imports identically),
 *  and it heals BOTH data paths at once — a pushDoc-only fix would
 *  regress the subtitle every time docReconcile healed from
 *  GET /transcript, which serves transcript.md byte-for-byte. The
 *  heading stays in `rest`. */
export function splitLeadingMetaLine(
  content: string,
  format: string | undefined,
): { meta: string | null; rest: string } {
  if (format !== 'markdown') return { meta: null, rest: content };
  const head = content.match(/^\s*#{1,6}[ \t][^\n]*\n+/);
  const offset = head ? head[0].length : 0;
  const m = content.slice(offset).match(/^\s*_([^_\n](?:[^\n]*[^_\n])?)_[ \t]*(?:\n+|$)/);
  if (!m) return { meta: null, rest: content };
  return { meta: m[1], rest: content.slice(0, offset) + content.slice(offset + m[0].length) };
}

// ── Capture player strip (§3.6 — trust-but-verify playback) ───────────

/** Live = the pipeline's "(live)" title suffix — the same signal the
 *  glyph's red state uses. The finished push re-titles without it,
 *  which re-renders the reader and the strip appears. */
export function isLiveCaptureDoc(doc: Pick<DocState, 'title'>): boolean {
  return /\(live\)\s*$/.test(doc.title);
}

/** Parse a transcript timestamp token — `[+M:SS]`, `[+H:MM:SS]`,
 *  `[MARK M:SS]`, or a diarized turn's `[M:SS]` — to seconds. */
export function parseTsToken(text: string): number | null {
  const m = text.match(/\[(?:\+|MARK\s+)?(?:(\d+):)?(\d+):(\d{2})\]/);
  if (!m) return null;
  const h = m[1] ? parseInt(m[1], 10) : 0;
  return h * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
}

/** The stored markdown retains every offset for seek, export and ingest. */
export function meetingBlocks(body: string) {
  const blocks: { agent?: boolean; id?: string; name?: string; lines: { time?: string; text: string }[] }[] = [];
  for (const text of body.trim().split(/\r?\n(?:\s*\r?\n|(?=\*{0,2}(?:Speaker \d+|\[\+)))/)) {
    if (!text.trim()) continue;
    const turn = /^(?:\*\*)?(?:([^*\n]+) \()?Speaker (\d+)\)?(?:\*\*)? \[([\d:]+)\]:\s*([\s\S]*)$/.exec(text);
    const agent = /^\*\*([^*\n]+) \(Agent\)\*\* \[([\d:]+)\]:\s*([\s\S]*)$/.exec(text);
    if (agent) {
      const line = { time: agent[2], text: agent[3] };
      const previous = blocks.at(-1);
      if (previous?.agent && previous.name === agent[1]) previous.lines.push(line);
      else blocks.push({ agent: true, name: agent[1], lines: [line] });
      continue;
    }
    const owner = /^(?:\*\*)?You(?:\*\*)? \[([\d:]+)\]:\s*([\s\S]*)$/.exec(text);
    const draft = /^\*\*\[\+([\d:]+)\]\*\*\s*([\s\S]*)$/.exec(text);
    const last = blocks.at(-1);
    if (!turn && !owner && !draft) {
      if (last?.name === '…' && !text.startsWith('**[MARK ')) last.lines.push({ text });
      else blocks.push({ lines: [{ text }] });
      continue;
    }
    const id = turn?.[2];
    const name = turn ? turn[1] || `Speaker ${id}` : owner ? 'You' : '…';
    const line = { time: turn?.[3] ?? owner?.[1] ?? draft![1], text: turn?.[4] ?? owner?.[2] ?? draft![2] };
    if (!last?.agent && last?.name === name && last.id === id) last.lines.push(line);
    else blocks.push({ id, name, lines: [line] });
  }
  return blocks;
}

const speakerColors = ['#16897c', '#477ed6', '#c26b22', '#c14c80', '#759536', '#2e91ae'];

function promptSpeakerName(current: string): Promise<string | null> {
  const dialog = document.createElement('dialog');
  dialog.className = 'meeting-rename';
  dialog.innerHTML = `<form method="dialog">
    <label>Rename speaker<input maxlength="64" placeholder="Clear to reset"></label>
    <button value="save">Save</button>
    <button value="me">This is me</button>
    <button value="cancel">Cancel</button>
  </form>`;
  const input = dialog.querySelector('input')!;
  input.value = current;
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'me' ? 'You' : dialog.returnValue === 'save' ? input.value : null);
    };
    dialog.showModal();
    input.select();
  });
}

function renderMeeting(md: HTMLElement, body: string, capture: string, live: boolean, startedAt?: number) {
  // Keep existing bubble nodes through pass-two corrections and append at the tail.
  const bubbles = Array.from(md.querySelectorAll<HTMLParagraphElement>('p.meeting-bubble'));
  let index = 0;
  let minute = -1;
  const epoch = live ? startedAt ?? Number(/^cap_(\d{13})_/.exec(capture)?.[1] || 0) : 0;
  const nodes: Element[] = [];
  md.classList.add('meeting-transcript');
  for (const { id, name, lines, agent } of meetingBlocks(body)) {
    if (!name) {
      const note = document.createElement('div');
      note.innerHTML = miniMarkdown(lines[0].text);
      nodes.push(note);
      continue;
    }
    const header = document.createElement('div');
    header.className = 'meeting-speaker';
    const color = agent ? '#9961db' : name === 'You' ? 'var(--accent)'
      : id ? speakerColors[Number(id) % speakerColors.length] : 'var(--muted)';
    header.style.setProperty('--speaker', color);
    const named = !!agent || name === 'You' || !!id && name !== `Speaker ${id}`;
    header.classList.toggle('named', named);
    if (id) {
      const button = document.createElement('button');
      button.className = 'doc-speaker';
      button.dataset.speaker = id;
      button.textContent = name;
      button.title = `Rename speaker ${id}`;
      button.onclick = async event => {
        event.stopPropagation();
        const value = await promptSpeakerName(named ? name : '');
        if (value == null || value === name) return;
        try {
          const res = await fetch(apiUrl(`/api/parley/captures/${encodeURIComponent(capture)}`), {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ speaker_names: { [id]: value.trim() } }),
          });
          if (!res.ok) throw Error();
        } catch { toast('Could not rename speaker. Try a short name without special characters.'); }
      };
      header.append(button);
    } else header.append(named ? name : 'Unknown speaker');
    nodes.push(header);
    for (const line of lines) {
      const sentences = line.text.split(/(?<=[.!?。！？])\s+/);
      for (let i = 0; i < sentences.length; i += 3) {
        const p = bubbles[index++] ?? document.createElement('p');
        p.className = 'meeting-bubble';
        p.style.setProperty('--speaker', color);
        p.classList.toggle('named', named);
        p.classList.toggle('pending', live && !id && !named);
        const text = sentences.slice(i, i + 3).join(' ');
        if (p.textContent !== text) p.textContent = text;
        if (line.time) p.dataset.seek = line.time;
        else delete p.dataset.seek;
        const row = p.parentElement ?? document.createElement('div');
        row.className = 'meeting-row';
        if (!p.parentElement) row.append(p);
        row.querySelector('button')?.remove();
        if (line.time && !i) {
          const ms = epoch + (parseTsToken(`[${line.time}]`) ?? 0) * 1000;
          if (minute !== Math.floor(ms / 60000)) {
            minute = Math.floor(ms / 60000);
            const stamp = document.createElement('button');
            stamp.className = 'meeting-time';
            stamp.dataset.seek = line.time;
            stamp.textContent = epoch ? new Date(ms).toTimeString().slice(0, 5) : line.time;
            stamp.disabled = live;
            row.prepend(stamp);
          }
        }
        nodes.push(row);
      }
    }
  }
  // Leave the rows connected when labels change.
  for (const child of Array.from(md.children)) {
    if (!child.classList.contains('meeting-row')) child.remove();
  }
  let cursor = md.firstElementChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextElementSibling;
    else md.insertBefore(node, cursor);
  }
  while (cursor) {
    const next = cursor.nextElementSibling;
    cursor.remove();
    cursor = next;
  }
}

/** Is a block-leading <strong> a SPEAKER label (diarized "**Name**" /
 *  "**Name:**" turn opener) rather than a timestamp/mark token
 *  ("**[+0:45]**", "**[MARK 1:05]**")? Every strong the transcript
 *  renderer emits leads its block, so the bracket is the whole
 *  distinction. Pure — unit-tested. */
export function isSpeakerLead(text: string): boolean {
  const t = (text || '').trimStart();
  return !!t && !t.startsWith('[');
}

/** Tag speaker-leading <strong> runs in a rendered capture transcript
 *  with .doc-speaker (CSS gives them the accent color). Only strongs
 *  that open their block qualify — a mid-sentence **emphasis** in a
 *  transcribed turn must not light up as a speaker. */
export function tagSpeakerLeads(md: HTMLElement): void {
  for (const strong of Array.from(md.querySelectorAll('strong'))) {
    // previousSibling (not previousElementSibling): any preceding node,
    // text included, means the strong is mid-block.
    if (strong.previousSibling) continue;
    if (isSpeakerLead(strong.textContent || '')) strong.classList.add('doc-speaker');
  }
}

/** Tap a transcript line → seek the strip's audio to that moment.
 *  The rendered markdown puts timestamps in <strong> ("**[+0:45]**");
 *  clicks anywhere in a block resolve to the nearest timestamp at or
 *  before it by walking previous siblings. */
export function wireTapToSeek(md: HTMLElement): void {
  md.classList.add('doc-capture-seekable');
  md.addEventListener('click', (ev) => {
    const audio = md.closest('#doc-drawer-body, .pin-drawer-content')
      ?.querySelector('.doc-player-audio') as HTMLAudioElement | null;
    if (!audio) return;
    let node: HTMLElement | null = (ev.target as HTMLElement).closest('button[data-seek], p, li, h1, h2, h3, div');
    while (node && node !== md) {
      const t = parseTsToken(node.dataset?.seek ? `[${node.dataset.seek}]` : node.textContent || '');
      if (t !== null) {
        audio.currentTime = t;
        // Only FOLLOW along if the user is already listening — never
        // START playback from a text click. Regression: clicking
        // transcript text to read/select unexpectedly began playing the
        // recording, and "mainly after playing once" because the first
        // manual play unlocks the autoplay policy, so every later text
        // click's play() then succeeds. Seeking the playhead while
        // paused is harmless (scrubber updates via timeupdate); starting
        // audio from a read-gesture is the surprise.
        if (!audio.paused) void audio.play().catch(() => { /* mid-play seek */ });
        return;
      }
      node = (node.previousElementSibling as HTMLElement | null) ?? null;
    }
  });
}

/** Capture docs (meeting transcripts) get the meeting glyph — the
 *  waveform, the iPhone's mark for a meeting DOCUMENT (spec 2026-12-16;
 *  the ring + dot stays the RECORD action's glyph) — instead of emoji in
 *  the title string. Red only while the capture is LIVE (title carries
 *  the pipeline's "(live)" suffix); neutral once done. Same color rule as
 *  the pill: shape = identity, red = live mic. */
export function appendCaptureGlyph(parent: HTMLElement, doc: Pick<DocState, 'source' | 'title'>): void {
  if (doc.source !== 'capture') return;
  const glyph = document.createElement('span');
  glyph.className = 'doc-capture-glyph' + (isLiveCaptureDoc(doc) ? ' live' : '');
  glyph.setAttribute('aria-hidden', 'true');
  glyph.innerHTML = icon('meetingDoc', { size: 16 });
  parent.appendChild(glyph);
}

/** Kind glyph for any shelf document — doc.text / globe / waveform (spec
 *  2026-12-16 glyph table). Meetings go through appendCaptureGlyph so they
 *  keep its red live state. */
export function appendKindGlyph(parent: HTMLElement, doc: Pick<DocState, 'source' | 'title'> & { format?: string }): void {
  if (doc.source === 'capture') { appendCaptureGlyph(parent, doc); return; }
  const glyph = document.createElement('span');
  glyph.className = 'doc-kind-glyph';
  glyph.setAttribute('aria-hidden', 'true');
  glyph.innerHTML = icon(docKindIcon(doc), { size: 16 });
  parent.appendChild(glyph);
}

function downloadDoc(doc: DocState): void {
  const { name: base, mime } = docFileName(doc);
  const blob = new Blob([doc.content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = base;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

// ── Document header helpers (spec 2026-12-16, "Document header") ─────

interface MenuItem {
  id: string;
  label: string;
  icon: GlyphName;
  danger?: boolean;
  run: () => void;
}

/** The header's ⋯ button and its popover. Closes on an item, a press
 *  outside, or Escape (which it consumes, so the full-screen reader's
 *  Escape doesn't also fire — docFullscreen.ts defers to an open menu). */
function buildMoreMenu(items: MenuItem[]): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'doc-drawer-morewrap';
  const btn = document.createElement('button');
  btn.className = 'doc-drawer-more';
  btn.type = 'button';
  btn.title = 'More';
  btn.setAttribute('aria-label', 'More actions');
  btn.setAttribute('aria-haspopup', 'menu');
  btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = icon('more', { size: 18 });
  const menu = document.createElement('div');
  menu.className = 'doc-drawer-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  const close = () => {
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
  };
  const onOutside = (e: Event) => { if (!wrap.contains(e.target as Node)) close(); };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
    btn.focus({ preventScroll: true });
  };
  for (const it of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.className = 'doc-drawer-menu-item' + (it.danger ? ' danger' : '');
    b.dataset.action = it.id;
    b.innerHTML = icon(it.icon, { size: 16 });
    const label = document.createElement('span');
    label.textContent = it.label;
    b.appendChild(label);
    b.onclick = (e) => { e.stopPropagation(); close(); it.run(); };
    menu.appendChild(b);
  }
  btn.onclick = (e) => {
    e.stopPropagation();
    if (!menu.hidden) { close(); return; }
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    // Anchored to the HEAD's right edge, just under the ⋯ (the head is
    // the positioned box): the ⋯ may sit mid-row in a narrow panel, and a
    // menu hung off it would run past the panel edge.
    const head = wrap.closest('.doc-drawer-header') as HTMLElement | null;
    if (head) {
      const hb = head.getBoundingClientRect();
      const bb = btn.getBoundingClientRect();
      menu.style.top = `${Math.round(bb.bottom - hb.top + 4)}px`;
    }
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
  };
  wrap.append(btn, menu);
  return wrap;
}

/** Rename a meeting (2026-10-09): one action names the meeting AND its
 *  chat (PATCH /captures/{id} rename_session) and marks the chat
 *  user-titled so the pipeline's auto re-title keeps its hands off.
 *  Inline input over the title, not window.prompt (iOS standalone
 *  dialogs are unreliable — 2026-08-18 incident). */
function startRename(titleEl: HTMLElement, titleText: HTMLElement, doc: DocState): void {
  if (titleEl.querySelector('.doc-drawer-title-input')) return;
  const input = document.createElement('input');
  input.className = 'doc-drawer-title-input';
  input.value = doc.title.replace(/\s*\(live\)\s*$/, '');
  input.setAttribute('aria-label', 'Meeting title');
  const restore = () => { input.replaceWith(titleText); };
  const commit = async () => {
    const title = input.value.trim();
    if (!title || title === doc.title) { restore(); return; }
    input.disabled = true;
    try {
      const res = await fetch(apiUrl(`/api/parley/captures/${encodeURIComponent(doc.captureId!)}`), {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, rename_session: true }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // Optimistic: the server's onPatched re-push arrives too, under
      // the same path identity, so this never doubles the doc.
      setDoc({ ...doc, title }, { autoOpen: false });
    } catch (err) {
      window.dispatchEvent(new CustomEvent('parley:pin-error', { detail: { message: `Rename failed: ${(err as Error)?.message || err}` } }));
      restore();
    }
  };
  input.onkeydown = (ke) => {
    if (ke.key === 'Enter') { ke.preventDefault(); void commit(); }
    if (ke.key === 'Escape') { ke.preventDefault(); restore(); }
  };
  input.onblur = () => { if (!input.disabled) void commit(); };
  titleText.replaceWith(input);
  input.focus();
  input.select();
}

function downloadCaptureAudio(doc: DocState): void {
  const slug = doc.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'meeting';
  const a = document.createElement('a');
  a.href = audioUrlFor(doc.captureId!);
  a.download = `${slug}.m4a`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Share is offered only where the browser has a share sheet (phones,
 *  some desktops) — Download covers the rest. */
function canShareDocs(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

/** What to hand the share sheet, best first: the document as a file the
 *  share sheet takes, then the bare text. Chrome's share sheet accepts a
 *  fixed list of extensions and types (chrome/browser/webshare/
 *  share_service_impl.cc: .txt/.text as text/plain, .htm/.html as text/html,
 *  no markdown) and refuses anything else with "NotAllowedError: Permission
 *  denied" — and navigator.canShare() does not check the type, so it cannot
 *  be asked (2026-12-18: every markdown share from desktop Chrome failed this
 *  way). So an HTML or plain-text document goes as its own file, and anything
 *  else (markdown, meeting transcripts, source files) as the same text in a
 *  `.txt`, which reaches AirDrop, Messages, Mail or Notes as a file.
 *  Pure (needs `File`). */
export function shareCandidates(doc: Pick<DocState, 'content' | 'title' | 'format' | 'path'>): ShareData[] {
  const { name } = docFileName(doc as DocState);
  const type = /\.html?$/i.test(name) ? 'text/html' : 'text/plain';
  const shareName = /\.(txt|text|html?)$/i.test(name) ? name : name.replace(/\.[a-z0-9]+$/i, '') + '.txt';
  return [{ files: [new File([doc.content], shareName, { type })], title: doc.title }, { title: doc.title, text: doc.content }];
}

/** One line in the server's client diagnostics (GET /api/parley/diag/client). */
function reportShareFailure(why: string): void {
  try {
    const body = JSON.stringify({
      kind: 'doc-share-failed', detail: why.slice(0, 300),
      ua: navigator.userAgent.slice(0, 160), clientTs: new Date().toISOString(),
    });
    void fetch(apiUrl('/api/parley/diag/client'), { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body }).catch(() => {});
  } catch { /* diagnostics must never throw */ }
}

/** The OS share sheet with the document. ONE navigator.share call, chosen
 *  synchronously with canShare: the call needs the tap's user activation,
 *  which a rejected first attempt would use up (so no try-then-fallback).
 *  Anything but the user closing the sheet says so in a toast — it used to
 *  fail silently into the log (2026-12-16, "Share does nothing"). */
async function shareDoc(doc: DocState): Promise<void> {
  // 2026-12-18: a desktop share failed with nothing to go on (the reason
  // only reached the console). The reason now goes to the server's client
  // diagnostics, and the document lands on the clipboard instead of a dead end.
  const fail = (why: string) => {
    log(`[docs] share failed: ${why}`);
    reportShareFailure(why);
    const copied = typeof navigator.clipboard?.writeText === 'function'
      ? navigator.clipboard.writeText(doc.content).then(() => true, () => false)
      : Promise.resolve(false);
    void copied.then((ok) => toast(ok
      ? 'Could not open the share sheet — copied the document instead.'
      : 'Could not open the share sheet — use Download instead.', ok ? undefined : 'err'));
  };
  let data: ShareData | undefined;
  try {
    const candidates = shareCandidates(doc);
    data = typeof navigator.canShare === 'function'
      ? candidates.find((c) => { try { return navigator.canShare(c); } catch { return false; } })
      : candidates[candidates.length - 1];
  } catch (err) { fail((err as Error)?.message || String(err)); return; }
  if (!data) { fail('no shareable form'); return; }
  try {
    await navigator.share(data);
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') return;   // the user closed the sheet
    fail(`${(err as Error)?.name || ''} ${(err as Error)?.message || err}`);
  }
}

/** Distinct speakers in a rendered transcript, read off the speaker
 *  anchors tagSpeakerLeads marks ("Alex:", "Speaker 0 0:00:"). */
export function countSpeakers(root: HTMLElement): number {
  const names = new Set<string>();
  for (const el of Array.from(root.querySelectorAll('.doc-speaker'))) {
    const name = el.getAttribute('data-speaker') || speakerName(el.textContent || '');
    if (name) names.add(name.toLowerCase());
  }
  return names.size;
}

/** "Alex:" → "Alex"; "Speaker 0 [0:44]:" → "Speaker 0". Pure. */
export function speakerName(text: string): string {
  return text.replace(/\[[^\]]*\]/g, '').replace(/\b\d+:\d{2}(?::\d{2})?\b/g, '').replace(/[:\s]+$/g, '').trim();
}

/** The meta line under a document's title — proportional secondary text,
 *  no chips (spec 2026-12-16):
 *    Meeting · 15 Dec 11:54 · 42:10 · 3 speakers
 *    Markdown · updated 2h ago
 *  The age keeps its own `.doc-drawer-meta` span (it is the one value
 *  that ticks, and doc-timestamp-survives-replay reads it). Pure apart
 *  from the DOM it writes into. */
export function renderMetaLine(
  el: HTMLElement,
  doc: Pick<DocState, 'source' | 'format' | 'path' | 'updatedAt' | 'receivedAt' | 'durationMs'>,
  info: { recordedMeta: string | null; live: boolean; speakers: number },
): void {
  el.replaceChildren();
  const add = (text: string, cls?: string) => {
    if (el.childNodes.length) el.appendChild(document.createTextNode(' · '));
    const span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = text;
    el.appendChild(span);
    return span;
  };
  add(docKindLabel(doc), 'doc-drawer-kind');
  if (doc.source === 'capture') {
    if (info.live) { add('recording now', 'doc-drawer-live'); return; }
    const parts = meetingMetaParts(info.recordedMeta, doc);
    if (parts.when) add(parts.when);
    if (parts.duration) add(parts.duration);
    const n = info.speakers || parts.speakers;
    if (n > 0) add(`${n} speaker${n === 1 ? '' : 's'}`);
    if (info.recordedMeta) el.title = info.recordedMeta;
    return;
  }
  if (el.childNodes.length) el.appendChild(document.createTextNode(' · '));
  el.appendChild(document.createTextNode('updated '));
  const age = document.createElement('span');
  age.className = 'doc-drawer-meta';
  age.textContent = formatRelativeTime(doc.updatedAt);
  el.appendChild(age);
  if (doc.path) el.title = doc.path;
}

/** Date, length and speaker count for a meeting's meta line, from the
 *  transcript's `Recorded 2026-12-15 10:35 · 42:10 · diarized (3
 *  speakers)` line where there is one, else from the doc itself. Pure. */
export function meetingMetaParts(
  recordedMeta: string | null,
  doc: Pick<DocState, 'receivedAt' | 'durationMs'>,
): { when: string; duration: string; speakers: number } {
  let when = '';
  let duration = '';
  let speakers = 0;
  const m = recordedMeta?.match(/Recorded\s+(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (m) {
    const d = new Date(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0);
    when = fmtMeetingWhen(d, !!m[4]);
  } else if (doc.receivedAt) {
    when = fmtMeetingWhen(new Date(doc.receivedAt), true);
  }
  for (const seg of (recordedMeta || '').split('·').map((x) => x.trim())) {
    if (!duration && /^\d+:\d{2}(?::\d{2})?$/.test(seg)) duration = seg;
    const sp = seg.match(/(\d+)\s+speakers?/);
    if (sp) speakers = +sp[1];
  }
  if (!duration && typeof doc.durationMs === 'number' && doc.durationMs > 0) duration = fmtClock(doc.durationMs / 1000);
  return { when, duration, speakers };
}

function fmtMeetingWhen(d: Date, withTime: boolean): string {
  if (Number.isNaN(d.getTime())) return '';
  const day = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  if (!withTime) return day;
  return `${day} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function docFileName(doc: DocState): { name: string; mime: string } {
  const ext = doc.format === 'markdown' ? '.md' : doc.format === 'html' ? '.html' : '.txt';
  const mime = doc.format === 'markdown' ? 'text/markdown'
    : doc.format === 'html' ? 'text/html' : 'text/plain';
  const name = doc.path
    ? (doc.path.split('/').pop() || 'document')
    : (doc.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'document') + ext;
  return { name, mime };
}
