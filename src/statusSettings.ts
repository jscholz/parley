/**
 * @fileoverview Settings › Integrations — ONE status surface (2026-10-26,
 * docs/INTEGRATIONS_PANE_PLAN.md): the agent's integrations (MCP servers,
 * chat platforms, model providers, credentialed plugins, user-made custom
 * ones) and its system health checks, both from the /v1/health extension.
 * Items carrying `integration` metadata go in the Integrations group; the
 * rest are the system checks that used to be Settings › Health.
 *
 * Same refresh policy as agentSettings.ts: load() on panel open and close.
 * A stale digest (>30h) is flagged, because the daily cron not running is
 * exactly the kind of silent failure this section exists to show.
 */
import * as backend from './backend.ts';
import { miniMarkdown } from './util/markdown.ts';
import {
  type HealthCheck, type IntegrationFlow, type CatalogEntry, agoText, isStale, reportLines, worstTone,
  splitStatus, kindLabel, connectedText, attentionOrder, integrationSummary,
} from './healthModel.ts';
import { runItemAction, runCatalogAdd } from './integrationFlows.ts';
import { pickIntegration } from './integrationPicker.ts';
import { safeBrowserUrl } from './util/safeUrl.ts';
import { confirmDialog } from './confirmDialog.ts';

let checks: HealthCheck[] = [];

async function getAdapter(): Promise<any> {
  const mod: any = await import('./proxyClient.ts');
  return (backend as any).adapter ?? mod.proxyClientAdapter;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

async function runCheck(c: HealthCheck, card: HTMLElement, btn: HTMLButtonElement, busyLabel: string) {
  card.classList.add('cron-job-busy');
  btn.textContent = busyLabel;
  try {
    const adapter = await getAdapter();
    const fresh: HealthCheck = await adapter.runHealth(c.id);
    checks = checks.map((x) => (x.id === fresh.id ? fresh : x));
    renderCard(fresh, card, 'ran just now');
  } catch (e: any) {
    renderCard(c, card, `run failed: ${e?.message ?? e}`);
  } finally {
    card.classList.remove('cron-job-busy');
  }
}

/* ── Row anatomy (2026-12-15, "Claude-style" pass) ───────────────────────
 * One compact row per item, a hairline between rows:
 *
 *   ● name  Kind                                  [Reconnect] [Test] [Docs]
 *     connected · account · tested 2h ago   Report ⌄  Setup ⌄
 *     ┌ report / setup open BELOW the row, aligned with the name ┐
 *
 * The status is a coloured dot (its word stays in the DOM for assistive
 * tech and the smokes, [data-role="status"]). The report and setup notes
 * are inline toggles on the meta line, not rows of their own. A row is
 * re-rendered in place after Test / Run now; a panel the user opened stays
 * open across that. */
let panelSeq = 0;

function statusDot(c: HealthCheck): HTMLElement {
  const tone = worstTone(c.worst);
  const word = c.worst.toLowerCase();
  const dot = el('span', `status-dot status-dot-${tone}`);
  dot.dataset.role = 'status';
  dot.title = word;
  dot.appendChild(el('span', 'visually-hidden', word));
  return dot;
}

/** A text toggle on the meta line ("Report ⌄") that shows `panel` below
 *  the row. aria-expanded carries the state; the panel is [hidden]. */
function panelToggle(label: string, role: string, panel: HTMLElement, open: boolean): HTMLButtonElement {
  const btn = el('button', 'status-toggle');
  btn.type = 'button';
  btn.dataset.role = role;
  panel.id = `status-panel-${++panelSeq}`;
  btn.setAttribute('aria-controls', panel.id);
  btn.append(document.createTextNode(label), el('span', 'status-toggle-chev'));
  const set = (on: boolean) => { btn.setAttribute('aria-expanded', String(on)); panel.hidden = !on; panel.classList.toggle('open', on); };
  set(open);
  btn.onclick = () => set(btn.getAttribute('aria-expanded') !== 'true');
  return btn;
}

/** Whether the row's panel of this kind was open before a re-render. */
function wasOpen(card: HTMLElement, role: string): boolean | undefined {
  const b = card.querySelector<HTMLElement>(`[data-role="${role}"]`);
  return b ? b.getAttribute('aria-expanded') === 'true' : undefined;
}

function reportPanel(c: HealthCheck): HTMLElement {
  const panel = el('div', 'health-report status-panel');
  const body = el('div', 'health-report-body');
  for (const line of reportLines(c.report)) {
    body.appendChild(el('div', `health-line health-line-${line.kind}`, line.text));
  }
  panel.appendChild(body);
  return panel;
}

/** Build the shared skeleton and return its slots. */
function rowSkeleton(card: HTMLElement, c: HealthCheck) {
  card.innerHTML = '';
  card.dataset.healthCheck = c.id;
  card.dataset.worst = c.worst;
  card.dataset.tone = worstTone(c.worst);
  const main = el('div', 'status-row-main row-text');
  const title = el('div', 'status-row-title cron-job-head');
  title.appendChild(el('span', 'status-row-name cron-job-title', c.name));
  const sub = el('div', 'status-row-sub');
  main.append(title, sub);
  const controls = el('div', 'cron-job-controls status-row-actions');
  card.append(statusDot(c), main, controls);
  return { main, title, sub, controls };
}

function renderIntegrationCard(c: HealthCheck, card: HTMLElement, notice?: string) {
  const integ = c.integration!;
  const reportWasOpen = wasOpen(card, 'report-toggle');
  const setupWasOpen = wasOpen(card, 'setup-toggle');
  const { main, title, sub, controls } = rowSkeleton(card, c);
  card.dataset.kind = integ.kind;
  card.dataset.connected = connectedText(c);
  const tag = el('span', `int-kind int-kind-${integ.kind}`, kindLabel(integ.kind));
  tag.dataset.role = 'kind';
  title.appendChild(tag);

  const bits: string[] = [connectedText(c)];
  if (integ.account) bits.push(integ.account);
  // No probe exists for this kind (status is read from configuration):
  // say so instead of offering a greyed-out Test.
  bits.push(c.last_run_at ? `tested ${agoText(c.last_run_at)}` : (c.can_run ? 'not tested yet' : 'status from configuration'));
  const meta = el('span', 'cron-job-meta', bits.join(' · '));
  meta.dataset.role = 'meta';
  sub.appendChild(meta);
  if (integ.description) main.appendChild(el('div', 'hint int-desc', integ.description));

  // Agent-declared actions first (Connect / Reconnect …), then Test, Docs.
  for (const a of integ.actions || []) {
    const btn = el('button', 'cron-btn' + (a.danger ? ' cron-btn-danger' : ' cron-btn-primary'), a.label);
    btn.type = 'button'; btn.dataset.role = 'action'; btn.dataset.action = a.id; btn.dataset.flow = a.flow;
    btn.onclick = () => { void runAction(c, card, a.id, a.flow); };
    controls.appendChild(btn);
  }
  if (c.can_run) {
    const test = el('button', 'cron-btn' + (integ.actions?.length ? '' : ' cron-btn-primary'), 'Test');
    test.type = 'button'; test.dataset.role = 'run';
    test.title = 'Connect and check this integration now';
    test.onclick = () => { void runCheck(c, card, test, 'Testing…'); };
    controls.appendChild(test);
  }
  const docs = safeBrowserUrl(integ.docs_url);
  if (docs) {
    const a = el('a', 'cron-btn', 'Docs');
    a.href = docs; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.dataset.role = 'docs';
    controls.appendChild(a);
  } else if (integ.docs_url) {
    // Not a link we open (javascript:, file:, a custom scheme …): shown as inert text.
    const t = el('span', 'hint int-docs-text', `Docs: ${integ.docs_url}`);
    t.dataset.role = 'docs-text';
    controls.appendChild(t);
  }

  const toggles = el('span', 'status-row-toggles');
  sub.appendChild(toggles);
  if (integ.setup_markdown) {
    const setup = el('div', 'int-setup status-panel');
    const body = el('div', 'int-setup-body');
    body.innerHTML = miniMarkdown(integ.setup_markdown);
    setup.appendChild(body);
    toggles.appendChild(panelToggle('Setup', 'setup-toggle', setup, setupWasOpen ?? integ.connected === false));
    card.appendChild(setup);
  }
  const report = reportPanel(c);
  toggles.appendChild(panelToggle('Report', 'report-toggle', report, reportWasOpen ?? (c.worst === 'FAIL' || c.worst === 'CRASHED')));
  card.appendChild(report);
  if (notice) card.appendChild(el('div', 'hint cron-job-notice', notice));
}

/** A flow-driven action (Connect → browser sign-in → poll). The card shows
 *  progress with a Cancel while it waits, then reloads the whole list so
 *  the item reflects the agent's view. */
async function runAction(c: HealthCheck, card: HTMLElement, actionId: string, flow: string) {
  if (flow === 'confirm') {
    const a = c.integration?.actions?.find((x) => x.id === actionId);
    const ok = await confirmDialog({ title: `${a?.label || actionId} ${c.name}?`, body: (a as any)?.message || '', confirmLabel: a?.label || actionId, danger: !!a?.danger });
    if (!ok) return;
  }
  card.classList.add('cron-job-busy-soft');
  card.querySelectorAll('[data-role="flow"]').forEach((n) => n.remove());   // one notice per card
  let cancel: (() => void) | null = null;
  const notice = el('div', 'hint cron-job-notice int-flow');
  notice.dataset.role = 'flow';
  const text = el('span', '', flow === 'oauth' ? 'Opening the sign-in…' : 'Working…');
  if (flow === 'confirm') card.classList.add('int-removing');
  const cancelBtn = el('button', 'cron-btn int-flow-cancel', 'Cancel'); cancelBtn.type = 'button';
  cancelBtn.onclick = () => { cancel?.(); text.textContent = 'Cancelling…'; };
  notice.append(text, cancelBtn);
  card.appendChild(notice);
  for (const b of card.querySelectorAll<HTMLButtonElement>('.cron-job-controls button')) b.disabled = true;
  try {
    const result: IntegrationFlow = await runItemAction(c.id, actionId, {
      onUpdate: (f) => { text.textContent = flowText(f); },
      onCancelable: (fn) => { cancel = fn; },
    });
    if (result.status === 'done') {
      text.textContent = result.message || 'Done.';
      await load();
      return;
    }
    const outcome = result.status === 'cancelled' ? 'Cancelled.' : `Failed: ${result.error || 'unknown error'}`;
    text.textContent = outcome;
    cancelBtn.remove();
    card.classList.remove('cron-job-busy-soft', 'int-removing');
    for (const b of card.querySelectorAll<HTMLButtonElement>('.cron-job-controls button')) b.disabled = b.dataset.role === 'run' ? !c.can_run : false;
    if (result.status === 'error') {
      // The agent recorded the failure on the item; reload so the pill and
      // report agree, then keep the outcome visible on the fresh card.
      await load();
      noteOnCard(c.id, outcome);
    }
  } catch (e: any) {
    text.textContent = `Failed: ${e?.message ?? e}`;
    cancelBtn.remove();
    card.classList.remove('cron-job-busy-soft', 'int-removing');
    for (const b of card.querySelectorAll<HTMLButtonElement>('.cron-job-controls button')) b.disabled = b.dataset.role === 'run' ? !c.can_run : false;
  }
}

function noteOnCard(id: string, text: string) {
  const card = document.querySelector<HTMLElement>(`#integrations-host .integration-card[data-health-check="${CSS.escape(id)}"]`);
  if (!card) return;
  card.querySelectorAll('[data-role="flow"]').forEach((n) => n.remove());
  const notice = el('div', 'hint cron-job-notice int-flow', text);
  notice.dataset.role = 'flow';
  card.appendChild(notice);
}

function flowText(f: IntegrationFlow): string {
  switch (f.status) {
    case 'starting': return 'Starting…';
    case 'waiting': return f.kind === 'oauth' ? 'Waiting for you to finish signing in with the provider…' : (f.message || 'Installing…');
    case 'done': return f.message || 'Done.';
    case 'error': return `Failed: ${f.error || 'unknown error'}`;
    case 'cancelled': return 'Cancelled.';
    default: return f.status;
  }
}

async function addIntegration(btn: HTMLButtonElement, status: HTMLElement) {
  const adapter = await getAdapter();
  btn.disabled = true;
  status.textContent = 'Loading the catalog…';
  let payload: { data: CatalogEntry[] } | null = null;
  try { payload = await adapter.healthCatalog?.(); } catch { payload = null; }
  if (!payload || !Array.isArray(payload.data)) payload = { data: [] };   // no catalog: the picker still offers Custom
  status.textContent = '';
  btn.disabled = false;
  const pick = await pickIntegration(payload.data);
  if (!pick) return;
  btn.disabled = true;
  if (pick.custom) {
    status.textContent = `Registering ${pick.custom.label || pick.custom.name}…`;
    try {
      const item: HealthCheck = await adapter.healthCustomAdd(pick.custom);
      status.textContent = `${item.name} registered${item.can_run ? ' — press Test to check it.' : '.'}`;
      await load();
    } catch (e: any) {
      status.textContent = `Could not register: ${e?.message ?? e}`;
    } finally {
      btn.disabled = false;
    }
    return;
  }
  const entry = pick.entry!;
  status.textContent = `Adding ${entry.name}…`;
  try {
    const result = await runCatalogAdd(entry.provider, pick.env, { onUpdate: (f) => { status.textContent = `${entry.name}: ${flowText(f)}`; } });
    status.textContent = result.status === 'done' ? (result.message || `${entry.name} added.`) : `${entry.name}: ${flowText(result)}`;
    await load();
  } catch (e: any) {
    status.textContent = `Could not add ${entry.name}: ${e?.message ?? e}`;
  } finally {
    btn.disabled = false;
  }
}

let addWired = false;
function wireAdd(group: HTMLElement) {
  if (addWired) return;
  const btn = group.querySelector<HTMLButtonElement>('[data-role="int-add"]');
  const status = group.querySelector<HTMLElement>('[data-role="int-add-status"]');
  if (!btn || !status) return;
  addWired = true;
  btn.onclick = () => { void addIntegration(btn, status); };
}

function renderSystemCard(c: HealthCheck, card: HTMLElement, notice?: string) {
  const reportWasOpen = wasOpen(card, 'report-toggle');
  const { sub, controls } = rowSkeleton(card, c);
  const stale = isStale(c.last_run_at);
  const meta = el('span', 'cron-job-meta',
    `last run ${agoText(c.last_run_at)} · ${c.counts.fail} fail · ${c.counts.warn} warn · ${c.counts.ok} ok`);
  meta.dataset.role = 'meta';
  if (stale) meta.appendChild(el('span', 'status-row-alert', ' · STALE — the daily run may not be firing'));
  sub.appendChild(meta);

  const run = el('button', 'cron-btn cron-btn-primary', 'Run now');
  run.type = 'button'; run.dataset.role = 'run'; run.disabled = !c.can_run;
  run.title = c.can_run ? 'Re-run this check now (takes up to a few minutes)' : 'Read-only here';
  run.onclick = () => { void runCheck(c, card, run, 'Running…'); };
  controls.appendChild(run);

  const report = reportPanel(c);
  const toggles = el('span', 'status-row-toggles');
  toggles.appendChild(panelToggle('Report', 'report-toggle', report, reportWasOpen ?? c.worst !== 'OK'));
  sub.appendChild(toggles);
  card.appendChild(report);
  if (notice) card.appendChild(el('div', 'hint cron-job-notice', notice));
}

function renderCard(c: HealthCheck, card: HTMLElement, notice?: string) {
  if (c.integration) renderIntegrationCard(c, card, notice);
  else renderSystemCard(c, card, notice);
}

function setPlaceholder(group: HTMLElement, text: string) {
  const ph = group.querySelector<HTMLElement>('[data-health-placeholder]');
  if (ph) { ph.textContent = text; ph.hidden = false; ph.style.display = ''; }
}
function hidePlaceholder(group: HTMLElement) {
  const ph = group.querySelector<HTMLElement>('[data-health-placeholder]');
  if (ph) { ph.hidden = true; ph.style.display = 'none'; }
}

export async function load() {
  const intHost = document.getElementById('integrations-host');
  const intGroup = document.getElementById('settings-group-integrations');
  const sysHost = document.getElementById('health-checks-host');
  const sysGroup = document.getElementById('settings-group-health');
  if (!intHost || !intGroup || !sysHost || !sysGroup) return;
  const adapter = await getAdapter();
  if (!adapter?.listHealth) return;
  let payload: { data: HealthCheck[] } | null;
  try { payload = await adapter.listHealth(); } catch { return; }
  const summary = intGroup.querySelector<HTMLElement>('[data-role="int-summary"]');
  if (payload === null) {
    setPlaceholder(intGroup, 'This agent does not report its integrations.');
    setPlaceholder(sysGroup, 'This agent does not expose health checks.');
    intHost.innerHTML = ''; sysHost.innerHTML = '';
    if (summary) summary.textContent = '';
    return;
  }
  checks = payload.data;
  const { integrations, system } = splitStatus(checks);
  wireAdd(intGroup);

  intHost.innerHTML = '';
  if (integrations.length === 0) {
    setPlaceholder(intGroup, 'No integrations found. Ask your agent to connect one, or to register something you built (see the note below).');
  } else {
    hidePlaceholder(intGroup);
    for (const c of [...integrations].sort(attentionOrder)) {
      const card = el('div', 'status-row health-check integration-card');
      renderCard(c, card);
      intHost.appendChild(card);
    }
  }
  if (summary) {
    const s = integrationSummary(integrations);
    summary.textContent = s.total === 0 ? ''
      : `${s.total} integration${s.total === 1 ? '' : 's'} · ${s.attention ? `${s.attention} need${s.attention === 1 ? 's' : ''} attention` : 'all healthy'}${s.unknown ? ` · ${s.unknown} untested` : ''}`;
  }

  sysHost.innerHTML = '';
  if (system.length === 0) {
    setPlaceholder(sysGroup, 'No health checks configured.');
  } else {
    hidePlaceholder(sysGroup);
    for (const c of system) {
      const card = el('div', 'status-row health-check');
      renderCard(c, card);
      sysHost.appendChild(card);
    }
  }
  try { window.dispatchEvent(new CustomEvent('health-checks-loaded', { detail: { count: checks.length, integrations: integrations.length } })); } catch {}
}
