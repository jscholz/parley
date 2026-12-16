// Kept apart from common.ts: it reaches into the session drawer, and
// common.ts is imported by modules whose unit tests run without a DOM.
import { getTitleForChat } from '../../sessionDrawer.ts';
import { chatLabelFor } from './common.ts';

/** The chat's title for a shelf card (pins, activity), from the session
 *  drawer's cached list — the same source the drawer rows and the
 *  notification banner use. Activity cards showed the raw id slug
 *  ("ux-main", audit 2026-12-16) because they skipped this lookup.
 *  Falls back to the id slug until the list has loaded; callers
 *  re-render on `parley:sessions-cached`. */
export function chatTitleFor(chatId: string): string {
  return getTitleForChat(chatId) || chatLabelFor(chatId);
}
