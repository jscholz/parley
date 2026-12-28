import { jobPreview } from '../../notifications/job.ts';
import type { RightDrawerModule, RightDrawerModuleContext } from '../host.ts';
import { miniMarkdown } from '../../util/markdown.ts';
import { approvalPreview } from '../../notifications/approvalText.ts';
import {
  clearDismissible as clearDismissibleActivity,
  dismissActivity,
  listActivity,
  refreshFromServer,
  markRead,
  type ActivityItem,
} from '../../notifications/activityStore.ts';
import { formatRelativeTime } from './common.ts';
import { chatTitleFor } from './chatTitle.ts';
import { icon } from '../../ui/icons.ts';
import { renderRunningGroup } from '../../background/runningGroup.ts';

export type ActivityOpenHandler = (chatId: string, msgId: string | null) => boolean | Promise<boolean | void> | void;
export type ApprovalActionHandler = (chatId: string, action: 'approve' | 'approve_session' | 'deny', msgId: string | null) => void | Promise<void>;

export function createActivityModule(opts: {
  panel: HTMLElement;
  list: HTMLElement;
  empty: HTMLElement;
  onOpen?: ActivityOpenHandler | null;
  onApprovalAction?: ApprovalActionHandler | null;
  onSelect?: () => void;
}): RightDrawerModule {
  let lastCtx: RightDrawerModuleContext | null = null;
  // Ephemeral "Running" group (src/background/runningGroup.ts) above the
  // inbox; an "Earlier" heading separates the two while both show.
  const running = document.createElement('div');
  running.className = 'activity-running';
  running.hidden = true;
  const earlier = document.createElement('div');
  earlier.className = 'activity-sec activity-sec-earlier';
  earlier.textContent = 'Earlier';
  earlier.hidden = true;
  opts.panel.insertBefore(earlier, opts.panel.firstChild);
  opts.panel.insertBefore(running, earlier);
  const paintRunning = () => {
    const any = renderRunningGroup(running, (chatId) => {
      if (opts.onOpen) void Promise.resolve(opts.onOpen(chatId, null));
    });
    const inbox = listActivity().length;
    earlier.hidden = !any || inbox === 0;
    if (inbox === 0) opts.empty.hidden = any;
  };
  const render = (ctx: RightDrawerModuleContext) => {
    void refreshFromServer();
    paint(ctx);
  };
  const paint = (ctx: RightDrawerModuleContext) => {
    lastCtx = ctx;
    const items = listActivity();
    paintRunning();
    opts.list.innerHTML = '';
    const clearable = items.some((item) => item.kind !== 'approval' || !!item.resolved);
    if (ctx.clearButton) {
      ctx.clearButton.hidden = !clearable;
      ctx.clearButton.textContent = 'Clear';
      ctx.clearButton.setAttribute('aria-label', 'Clear activity');
      ctx.clearButton.setAttribute('title', 'Clear activity');
    }
    if (items.length === 0) {
      // While background work shows in Running, "No activity." would
      // contradict it — the inbox is simply empty.
      opts.empty.hidden = !running.hidden;
      opts.list.hidden = true;
      return;
    }
    opts.empty.hidden = true;
    opts.list.hidden = false;
    for (const item of items) opts.list.appendChild(renderActivityItem(item, opts));
  };
  // Cards name their chat by title; when the session list (re)loads after
  // the cards painted, re-render so a fallback id slug becomes the title
  // (same contract as the Pins captions, Regression).
  window.addEventListener('parley:sessions-cached', () => {
    if (lastCtx && !opts.panel.hidden) paint(lastCtx);
  });
  // Background work changed in some chat: repaint only the Running group
  // (the inbox is untouched, so no unread/attention side effects).
  window.addEventListener('parley:background-changed', () => {
    if (!opts.panel.hidden) paintRunning();
  });
  return {
    id: 'activity',
    title: 'Activity',
    panel: opts.panel,
    toggleIds: ['btn-activity-drawer-rail'],
    render,
    onClear: () => { clearDismissibleActivity(); },
    onSelect: () => { opts.onSelect?.(); },
  };
}

function renderActivityItem(item: ActivityItem, opts: {
  onOpen?: ActivityOpenHandler | null;
  onApprovalAction?: ApprovalActionHandler | null;
}): HTMLElement {
  const li = document.createElement('li');
  li.className = 'activity-drawer-item';
  li.classList.toggle('activity-approval', item.kind === 'approval');
  li.classList.toggle('activity-unread', !item.read && !item.resolved);
  li.classList.toggle('activity-resolved', !!item.resolved);
  li.dataset.activityId = item.id;

  const meta = document.createElement('div');
  meta.className = 'activity-item-meta';
  const title = document.createElement('span');
  title.className = 'activity-item-title';
  title.textContent = item.title;
  const when = document.createElement('span');
  when.className = 'activity-item-time';
  when.textContent = formatRelativeTime(item.createdAt);
  when.title = new Date(item.createdAt).toLocaleString();
  const state = document.createElement('span');
  state.className = 'activity-item-read-state';
  state.textContent = item.kind === 'approval' && !item.resolved
    ? 'Action needed'
    : (!item.read && !item.resolved ? 'New' : 'Read');
  meta.appendChild(title);
  meta.appendChild(state);
  meta.appendChild(when);

  const body = document.createElement('div');
  body.className = 'activity-item-body';
  body.innerHTML = miniMarkdown(activityPreview(item));
  li.appendChild(meta);
  li.appendChild(body);

  if (item.kind === 'approval' && !item.resolved && item.chatId) {
    const actions = document.createElement('div');
    actions.className = 'activity-item-actions';
    for (const [label, action] of [['Approve', 'approve'], ['Session', 'approve_session'], ['Deny', 'deny']] as const) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.onclick = (e) => {
        e.stopPropagation();
        // Don't locally dismiss — the user_message echo from sending the
        // slash command flows through backendEvents.handleUserMessage,
        // which calls resolveApprovalsForChat with the right outcome.
        // The row STAYS in the tray, just transitions to resolved with
        // the outcome pill (a3177a3's local-dismiss tightening reversed,
        // 2026-05-28).
        void opts.onApprovalAction?.(item.chatId!, action, item.messageId || null);
      };
      actions.appendChild(btn);
    }
    li.appendChild(actions);
  } else if (item.resolved) {
    const state = document.createElement('div');
    state.className = 'activity-item-state';
    state.dataset.resolution = item.resolved;
    // Clear-at-a-glance pill labels — these are the strings the user
    // reads in the tray to know "what happened to this approval." The
    // smokes (activity-approval-resolves-with-outcome,
    // -auto-dismisses-on-real-reply, -stale-auto-dismiss) assert on the
    // exact text; if changed, update those too.
    const LABELS: Record<string, string> = {
      approved: '✓ Approved',
      approved_session: '✓ Approved (session)',
      denied: '✗ Denied',
      dismissed: 'Dismissed',
      stale: 'Stale',
    };
    state.textContent = LABELS[item.resolved] || item.resolved.replace('_', ' ');
    li.appendChild(state);
  }

  const footer = document.createElement('div');
  footer.className = 'activity-item-footer';
  const chat = document.createElement('span');
  chat.className = 'pin-item-chat';
  chat.textContent = item.chatId ? chatTitleFor(item.chatId) : 'No chat';
  if (item.chatId) chat.title = chat.textContent;
  const dismiss = document.createElement('button');
  dismiss.className = 'pin-item-unpin-btn activity-item-dismiss';
  dismiss.type = 'button';
  dismiss.title = 'Dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss activity');
  dismiss.innerHTML = icon('close', { size: 16 });
  dismiss.onclick = (e) => { e.stopPropagation(); dismissActivity(item.id); };
  footer.appendChild(chat);
  footer.appendChild(dismiss);
  li.appendChild(footer);

  li.onclick = () => {
    markRead(item.id);
    if (item.chatId && opts.onOpen) {
      void Promise.resolve(opts.onOpen(item.chatId, item.messageId || null))
        .then((ok) => { if (ok === false) dismissActivity(item.id); });
    }
  };
  return li;
}

function activityPreview(item: ActivityItem): string {
  let body = item.body || '';
  if (item.kind === 'approval') body = approvalPreview(body);
  else if (item.kind === 'cron') {
    body = jobPreview(body, item.job);
  }
  return body.length > 500 ? body.slice(0, 497) + '...' : body;
}

