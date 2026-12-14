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
// The reader carries NO list breadcrumb (field report 2026-08-26: the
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
import { buildPlayerStrip } from '../capturePlayer.ts';
import { miniMarkdown } from '../../util/markdown.ts';
import { stripLeadingTitleHeading } from '../docTitleDedupe.ts';
import { currentDoc, tabOrderDocs, selectDoc, removeDoc, clearDocs, setTabOrder, snapshotDocs, restoreDocs, type DocState, setDoc, listDocs, listGroup, setListGroup, docCount } from '../docStore.ts';
import { toggleDocFullscreen, syncExpandButtons } from '../docFullscreen.ts';
import { loadSortable } from '../sortableLoader.ts';
import { formatRelativeTime } from './common.ts';
import { mountRecentlyDeletedSection } from './recentlyDeleted.ts';
import { closedDocs, type ClosedDocMeta } from '../docStore.ts';
import { reopenClosedDoc, resolveDocArtifact } from '../docShelfSync.ts';
import { externalLinkTarget } from '../../native/externalLinks.ts';
import type { DocShelfSnapshot } from '../docStore.ts';
import { log } from '../../util/log.ts';

export type DocView = 'reader' | 'list';

/** The doc module grows a view handle beyond the host's module contract:
 *  the rail doc-tabs open the READER on a specific doc while the generic
 *  Docs rail button opens the LIST (management home — Clear all lives
 *  there), so callers outside the panel need to aim the next render. */
export interface DocModule extends RightDrawerModule {
  setView(v: DocView): void;
  getView(): DocView;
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
  // Temporary Undo after a close / clear-all (field nit 2026-10-22). An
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
  // Reading position per doc (field 2026-11-03: "retain the scroll
  // position when I switch docs"). The reader re-renders into the body on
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
  const restoreScroll = (docId: string): void => {
    const target = scrollPos.get(docId) ?? 0;
    const started = performance.now();
    restoringUntil = started + RESTORE_MS;
    const apply = (): void => {
      if (shownDocId !== docId || lastUserInput > started) { restoringUntil = 0; return; }
      const el = scroller();
      if (el.scrollTop !== target) el.scrollTop = target;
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
    // (field UX nit 2026-07-07: "Close" there implied closing the view
    // but removed the doc). Reader view: header action hidden; removal
    // lives in the doc's own header row as a trash icon beside Download.
    // List view: "Clear all" is fine — it sits directly above the rows
    // it acts on.
    if (ctx.clearButton) {
      ctx.clearButton.hidden = !doc || view !== 'list';
      ctx.clearButton.textContent = 'Clear all';
      ctx.clearButton.setAttribute('aria-label', 'Clear all documents');
      ctx.clearButton.setAttribute('title', 'Clear all');
    }
    rememberScroll();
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
    restoreScroll(doc.id);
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
    seg.setAttribute('aria-label', 'Group artifacts by');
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
      appendCaptureGlyph(title, d);
      title.appendChild(document.createTextNode(d.title));
      const meta = document.createElement('span');
      meta.className = 'doc-shelf-item-meta';
      const chip = d.format === 'markdown' ? 'md' : d.format === 'html' ? 'html' : 'txt';
      meta.textContent = `${chip} · ${formatRelativeTime(d.updatedAt)}`;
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
      close.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
      close.setAttribute('aria-label', `Remove "${d.title}"`);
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
    caret.textContent = '›';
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
      appendCaptureGlyph(title, { source: c.source, title: c.title });
      title.appendChild(document.createTextNode(c.title));
      const meta = document.createElement('span');
      meta.className = 'recently-deleted-item-meta';
      const chip = c.format === 'markdown' ? 'md' : c.format === 'html' ? 'html' : 'txt';
      meta.textContent = `${chip} · closed ${formatRelativeTime(c.closedAt)}`;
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
    const hasStrip = doc.source === 'capture' && !!doc.captureId && !isLiveCaptureDoc(doc);
    // ONE sticky head, two lines (design pass 2026-11-06, field nit: "I
    // have to scroll all the way to the top to close it … that header
    // looks cobbled together"). Before this the title+✕ row scrolled
    // away while a separate action row stuck, and the document's own
    // heading repeated the title underneath — four rows of chrome.
    //   line 1  .doc-drawer-title    title · (✎ on captures) · ✕
    //   line 2  .doc-drawer-actions  format tag · file · age · [chat] [expand] [download]
    // Every control is the same 28 px icon button; the identity text is
    // quiet mono. The head is the body's FIRST child so it sticks as a
    // unit — in the panel and inside the full-screen column alike.
    const header = document.createElement('div');
    header.className = 'doc-drawer-header';
    const actions = document.createElement('div');
    actions.className = 'doc-drawer-actions';

    // No `‹ All docs (n)` breadcrumb here (field report 2026-08-26):
    // it navigated to the list "in the current tab" with no rail tint
    // change, so it read as a stateless jump. The Docs rail button is
    // the list entry (pins/drawer.ts aims the view before the host
    // toggle), and when the rail is cramped the tab strip's "+N"
    // overflow chip opens the list too — the breadcrumb only duplicated
    // them. The reader instead offers "Open chat" (companion session).
    const openChat = doc.chatId ? document.createElement('button') : null;
    if (openChat) {
      openChat.className = 'doc-drawer-openchat';
      openChat.type = 'button';
      openChat.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z"/></svg>';
      openChat.setAttribute('aria-label', 'Open the companion chat session');
      openChat.title = 'Open chat';
      openChat.onclick = () => {
        // Show in chat: land on the document's card where there is one
        // (the place in the conversation where it was shown / recorded);
        // just the chat otherwise.
        void resolveDocArtifact(doc).then((ref) => {
          if (ref) opts.onOpenChat?.(ref.chatId, ref.artifactId);
          else opts.onOpenChat?.(doc.chatId!, null);
        });
        // Mobile: the main view is what the user asked for — same
        // close-on-drill the pin jump uses (pins.ts).
        if (window.innerWidth < 700) ctx.close();
      };
    }

    // Identity line: format tag · file name · age. `.doc-drawer-meta`
    // stays the age alone (doc-timestamp-survives-replay reads it).
    const ident = document.createElement('span');
    ident.className = 'doc-drawer-ident';
    const tag = document.createElement('span');
    tag.className = 'doc-drawer-tag';
    tag.textContent = doc.format === 'markdown' ? 'md' : doc.format === 'html' ? 'html' : 'txt';
    ident.appendChild(tag);
    const base = (doc.path || '').split('/').filter(Boolean).pop() || '';
    if (base) {
      const file = document.createElement('span');
      file.className = 'doc-drawer-file';
      file.textContent = base;
      file.title = doc.path || '';
      ident.appendChild(file);
    }
    const meta = document.createElement('span');
    meta.className = 'doc-drawer-meta';
    meta.textContent = formatRelativeTime(doc.updatedAt);
    if (doc.path) meta.title = doc.path;
    ident.appendChild(meta);
    actions.appendChild(ident);
    if (openChat) actions.appendChild(openChat);

    // Download — single file, filename from the path basename else a
    // slugified title, mime by format. No zip/PDF by design.
    const dl = document.createElement('button');
    dl.className = 'doc-drawer-download';
    dl.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 2v8.5"/><path d="M4.5 7.5 8 11l3.5-3.5"/><path d="M2.5 13.5h11"/></svg>';
    dl.setAttribute('aria-label', 'Download document');
    dl.setAttribute('title', 'Download');
    dl.onclick = () => downloadDoc(doc);

    // Full screen (2026-11-03, docFullscreen.ts): the DOCUMENT, not the
    // panel, in a reading column; Esc or the same glyph brings it back.
    const exp = document.createElement('button');
    exp.className = 'doc-drawer-expand';
    exp.type = 'button';
    exp.innerHTML = '<svg class="glyph-expand" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4"/><path d="M13.5 2.5 9 7"/><path d="M6.5 13.5h-4v-4"/><path d="M2.5 13.5 7 9"/></svg>'
      + '<svg class="glyph-collapse" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 6.5h-4v-4"/><path d="M9.5 6.5 14 2"/><path d="M2.5 9.5h4v4"/><path d="M6.5 9.5 2 14"/></svg>';
    exp.onclick = () => { toggleDocFullscreen(); };
    actions.appendChild(exp);
    if (!hasStrip) actions.appendChild(dl);

    // Close-from-shelf — ✕ NEXT TO the doc's own actions so its scope
    // (this document) is unmistakable; never in the drawer header. An ✕,
    // NOT a trash can (field nit 2026-07-07): closing only removes the
    // shelf entry — the file on disk is untouched and the agent can
    // re-display it — so a deletion glyph over-promises destruction.
    // Matches the ✕ the list rows already use.
    const rm = document.createElement('button');
    rm.className = 'doc-drawer-remove';
    rm.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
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
      // Close timing probe (field 2026-10-27: "took a while to refresh the
      // thing underneath"): sync work, then time to the next painted frame.
      const sync = performance.now() - t0;
      requestAnimationFrame(() => requestAnimationFrame(() => log(`[docs] close → next doc painted: sync ${sync.toFixed(1)} ms, paint +${(performance.now() - t0).toFixed(1)} ms, docs=${listDocs().length}`)));
    };

    // Option B (UX-pass point 4, approved direction 2026-08-25): ONE
    // action cluster, not two stacked icon rows. Close lives on the
    // title row (scope: this document — same ✕ the list rows use); on
    // capture docs the nav row below goes text-only and every remaining
    // action, downloads included, lives in the player strip. Non-capture
    // docs have no strip, so the nav row keeps their download icon.
    const titleEl = document.createElement('div');
    titleEl.className = 'doc-drawer-title';
    const titleText = document.createElement('span');
    titleText.className = 'doc-drawer-title-text';
    appendCaptureGlyph(titleText, doc);
    titleText.appendChild(document.createTextNode(doc.title));
    titleEl.appendChild(titleText);
    if (doc.source === 'capture' && doc.captureId) {
      // Rename (2026-10-09): one ✎ names the meeting AND its chat
      // (PATCH /captures/{id} rename_session) and marks the chat
      // user-titled so the pipeline's auto re-title keeps its hands off.
      // Inline input, not window.prompt (iOS standalone dialogs are
      // unreliable — 2026-08-18 incident).
      const rename = document.createElement('button');
      rename.className = 'doc-drawer-rename';
      rename.textContent = '✎';
      rename.title = 'Rename this meeting (and its chat)';
      rename.setAttribute('aria-label', rename.title);
      rename.onclick = (e) => {
        e.stopPropagation();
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
      };
      titleEl.appendChild(rename);
    }
    titleEl.appendChild(rm);
    header.appendChild(titleEl);
    header.appendChild(actions);
    // First child of the body: the head sticks as one unit (CSS
    // position: sticky on .doc-drawer-header).
    opts.body.appendChild(header);

    // A leading `_…_` line is METADATA wearing markdown italics —
    // captureTranscribe mints `_Recorded 2026-08-18 10:35 · 1:34:39 ·
    // diarized_` as the transcript's first line. miniMarkdown renders
    // only *asterisk* italics on purpose (underscore italics would
    // corrupt every snake_case identifier in a transcript), so the line
    // reached the reader with its markers showing (UX-pass point 5:
    // "raw markdown markers in chrome"). Lift it out of the body and
    // render it as a styled subtitle. Presentation-only: downloadDoc
    // still writes doc.content verbatim, so the file keeps its meta
    // line and re-imports identically.
    const { meta: docMeta, rest: docBody } = splitLeadingMetaLine(doc.content, doc.format);
    if (docMeta) {
      const sub = document.createElement('div');
      sub.className = 'doc-drawer-subtitle';
      sub.textContent = docMeta;
      opts.body.appendChild(sub);
    }

    syncExpandButtons();

    // Player strip — capture transcripts only (§3.6): stream the
    // stitched audio, tap a transcript timestamp to seek. This is the
    // trust-but-verify feature: STT/diarization errors cluster in
    // exactly the sentences that matter ("did she say 15 or 50?").
    // NOT while live (field bug 2026-07-09): playback exists once the
    // capture is terminal — the endpoint 409s until then, which the
    // native <audio> controls render as a scary "Error".
    if (hasStrip) {
      // The strip's <audio> engine outlives this render (capturePlayer
      // engine cache) — switching docs and back keeps buffered audio,
      // position and duration.
      opts.body.appendChild(buildPlayerStrip(doc, { downloadTranscript: () => downloadDoc(doc) }));
    }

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
      frame.srcdoc = doc.content;
      opts.body.appendChild(frame);
    } else if (doc.format === 'markdown') {
      const md = document.createElement('div');
      md.className = 'doc-drawer-content';
      // The head already names the document; an agent-written doc that
      // opens with `# <same title>` would print it twice (design pass
      // 2026-11-06). Presentation-only — downloadDoc writes doc.content.
      md.innerHTML = miniMarkdown(stripLeadingTitleHeading(docBody, doc.title));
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
  }

  return {
    id: 'doc',
    // "Artifacts" (2026-11-07): what lands here is broader than documents
    // — transcripts, memos, anything the agent displays — and it is the
    // word people know from other coding agents.
    title: 'Artifacts',
    count: docCount,
    panel: opts.panel,
    toggleIds: ['btn-doc-drawer-rail'],
    // View aim for out-of-panel callers (rail tabs → reader on a doc,
    // generic Docs button / "+N" chip → list). State-only: the caller's
    // host.select('doc') triggers the render that shows it.
    setView: (v: DocView) => { setViewState(v); },
    getView: () => view,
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
   *  centred on it (field 2026-10-27: "too far away … make it close to
   *  cursor"). Without it (Clear all, a close from another device) it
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
  dismiss.textContent = '✕';
  bar.append(text, action, dismiss);
  // Floating pop-up (2026-10-26: "what I wanted was a pop-up that hovers,
  // and can be dismissed by clicking it"). 2026-11-07: "it's not centred,
  // it overwrites text a person would want to look at … centred and
  // higher up in the overall app rather than in the right column" — so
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
    let node: HTMLElement | null = (ev.target as HTMLElement).closest('p, li, h1, h2, h3, div');
    while (node && node !== md) {
      const t = parseTsToken(node.textContent || '');
      if (t !== null) {
        audio.currentTime = t;
        // Only FOLLOW along if the user is already listening — never
        // START playback from a text click. Field 2026-08-14: clicking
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

/** Capture docs (meeting transcripts) get the record glyph — ring +
 *  filled dot, the feature's mark everywhere it appears — instead of
 *  emoji in the title string. Red only while the capture is LIVE
 *  (title carries the pipeline's "(live)" suffix); neutral once done.
 *  Same color rule as the pill: shape = identity, red = live mic. */
export function appendCaptureGlyph(parent: HTMLElement, doc: Pick<DocState, 'source' | 'title'>): void {
  if (doc.source !== 'capture') return;
  const glyph = document.createElement('span');
  glyph.className = 'doc-capture-glyph' + (isLiveCaptureDoc(doc) ? ' live' : '');
  glyph.setAttribute('aria-hidden', 'true');
  glyph.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none"/></svg>';
  parent.appendChild(glyph);
}

function downloadDoc(doc: DocState): void {
  const ext = doc.format === 'markdown' ? '.md' : doc.format === 'html' ? '.html' : '.txt';
  const mime = doc.format === 'markdown' ? 'text/markdown'
    : doc.format === 'html' ? 'text/html' : 'text/plain';
  const base = doc.path
    ? (doc.path.split('/').pop() || 'document')
    : (doc.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'document') + ext;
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
