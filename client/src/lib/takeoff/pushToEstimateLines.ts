// Takeoff → estimate line conversion (UX audit P0-10, Dec 17 2026).
// Pure half of the push: measurement items become estimate line items, and
// re-pushing the same measurement updates its line instead of duplicating it.

export interface TakeoffPushItem {
  description: string;
  qty: number;
  unit: string;
  trade?: string;
  sourceMeasurementId: string;
}

export interface TakeoffEstimateLine {
  id: string;
  trade: string;
  description: string;
  qty: number;
  unit: string;
  unitCost: number;
  subCost: number;
  total: number;
  lineStatus: 'inc';
  takeoffMeasurementId: string;
  source: 'takeoff';
  [key: string]: unknown;
}

/** Deterministic line id per measurement — the dedupe key on re-push. */
export function takeoffLineId(sourceMeasurementId: string): string {
  return `takeoff-${sourceMeasurementId}`;
}

export function takeoffItemsToEstimateLines(
  items: TakeoffPushItem[],
): TakeoffEstimateLine[] {
  return items
    .filter((i) => i.sourceMeasurementId && Number.isFinite(i.qty))
    .map((i) => ({
      id: takeoffLineId(i.sourceMeasurementId),
      trade: i.trade || '',
      description: i.description?.trim() || 'Takeoff measurement',
      qty: i.qty,
      unit: i.unit || 'ea',
      // Quantity only — pricing is the estimator's job, never invented here.
      unitCost: 0,
      subCost: 0,
      total: 0,
      lineStatus: 'inc' as const,
      takeoffMeasurementId: i.sourceMeasurementId,
      source: 'takeoff' as const,
    }));
}

export interface MergeResult<T> {
  lineItems: T[];
  added: number;
  updated: number;
}

/**
 * Merge takeoff lines into an estimate's existing lineItems. A line whose
 * takeoffMeasurementId (or deterministic id) already exists gets its qty /
 * unit / description refreshed in place — preserving any unitCost the
 * estimator already entered, with total recomputed from that cost.
 */
export function mergeTakeoffLines<T extends Record<string, any>>(
  existing: T[],
  incoming: TakeoffEstimateLine[],
): MergeResult<T> {
  const lineItems = [...existing];
  let added = 0;
  let updated = 0;

  for (const line of incoming) {
    const idx = lineItems.findIndex(
      (l) =>
        l?.takeoffMeasurementId === line.takeoffMeasurementId ||
        l?.id === line.id,
    );
    if (idx === -1) {
      lineItems.push(line as unknown as T);
      added += 1;
    } else {
      const prev = lineItems[idx];
      const unitCost = typeof prev.unitCost === 'number' ? prev.unitCost : 0;
      lineItems[idx] = {
        ...prev,
        description: prev.description?.trim() ? prev.description : line.description,
        qty: line.qty,
        unit: line.unit,
        trade: prev.trade || line.trade,
        total: Math.round(line.qty * unitCost * 100) / 100,
        takeoffMeasurementId: line.takeoffMeasurementId,
        source: prev.source || 'takeoff',
      };
      updated += 1;
    }
  }

  return { lineItems, added, updated };
}
