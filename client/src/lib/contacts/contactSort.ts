/**
 * Contact sorting/grouping (extracted from pages/Contacts.tsx, Dec 17,
 * 2026 smoke-test round, so the sort-by-trade ship is unit-testable).
 *
 * Behavior is the page's original comparator, with one fix: trade
 * grouping is case-insensitive. 'Framing' and 'framing' used to sort
 * adjacently but render as two section headers with split counts;
 * they are now one group (header shows the first contact's label).
 */

export interface SortableContact {
  name?: string;
  email?: string;
  company?: string;
  trade?: string;
  trades?: string[];
}

export type ContactSort = 'name' | 'company' | 'trade';

// All trade labels on a contact (`trades[]` is source of truth, `trade` legacy).
export const contactTrades = (contact: SortableContact): string[] => {
  const arr = Array.isArray(contact.trades)
    ? contact.trades
        .filter((t) => typeof t === 'string' && t.trim())
        .map((t) => t.trim())
    : [];
  if (arr.length > 0) return arr;
  return contact.trade && contact.trade.trim() ? [contact.trade.trim()] : [];
};

// Primary trade used for sorting/grouping. Contacts with no trade (clients,
// team, uncategorized subs) group last under "No Trade".
export const NO_TRADE_LABEL = 'No Trade / Uncategorized';
export const primaryTrade = (contact: SortableContact): string =>
  contactTrades(contact)[0] || NO_TRADE_LABEL;

/** Case-insensitive group identity for the primary trade. */
export const primaryTradeKey = (contact: SortableContact): string =>
  primaryTrade(contact).toLowerCase();

const byName = (a: SortableContact, b: SortableContact): number =>
  String(a.name || a.email || '')
    .toLowerCase()
    .localeCompare(String(b.name || b.email || '').toLowerCase());

export function compareContacts(
  a: SortableContact,
  b: SortableContact,
  sortBy: ContactSort,
): number {
  if (sortBy === 'company') {
    // Contacts with no company sort last.
    if (!a.company && b.company) return 1;
    if (a.company && !b.company) return -1;
    const cmp = String(a.company || '')
      .toLowerCase()
      .localeCompare(String(b.company || '').toLowerCase());
    return cmp !== 0 ? cmp : byName(a, b);
  }
  if (sortBy === 'trade') {
    const aTrade = primaryTrade(a);
    const bTrade = primaryTrade(b);
    // "No Trade" group always last.
    if (aTrade === NO_TRADE_LABEL && bTrade !== NO_TRADE_LABEL) return 1;
    if (bTrade === NO_TRADE_LABEL && aTrade !== NO_TRADE_LABEL) return -1;
    const cmp = aTrade.toLowerCase().localeCompare(bTrade.toLowerCase());
    if (cmp !== 0) return cmp;
    const companyCmp = String(a.company || a.name || '')
      .toLowerCase()
      .localeCompare(String(b.company || b.name || '').toLowerCase());
    return companyCmp !== 0 ? companyCmp : byName(a, b);
  }
  return byName(a, b);
}

/** Sorted copy; the input array is never mutated. */
export function sortContacts<T extends SortableContact>(
  contacts: readonly T[],
  sortBy: ContactSort,
): T[] {
  return [...contacts].sort((a, b) => compareContacts(a, b, sortBy));
}

/**
 * Trade group sizes for the grouped (sort-by-trade) section headers,
 * keyed by primaryTradeKey so case variants share one count.
 */
export function tradeGroupCounts(
  contacts: readonly SortableContact[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const contact of contacts) {
    const key = primaryTradeKey(contact);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}
