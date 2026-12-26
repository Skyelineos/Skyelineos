/**
 * Pure material calculators for the Tools pages (concrete / tile / millwork).
 *
 * Validation contract (all three calculators):
 * - Every numeric input must be finite. NaN / Infinity / non-numbers throw.
 * - Negative dimensions, runs, areas, and percentages throw a RangeError
 *   naming the offending field. Nothing is silently clamped, and an unknown
 *   or missing quantity is never replaced with a made-up number — the caller
 *   (the page) shows the error and no result.
 * - Waste / lap / filler percentages must be between 0 and 100 inclusive.
 * - A concrete section (slab or footing/wall) is "off" when its length is 0;
 *   its other dimensions are then ignored. If the length is > 0, every other
 *   dimension of that section must be > 0.
 * - At least one section / run must be > 0, otherwise there is nothing to
 *   calculate and the function throws instead of returning fake zeros.
 *
 * These are estimating aids, not engineering. Assumptions that affect the
 * numbers are documented on each result and shown in the UI.
 */

function assertFinite(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number.`);
  }
  return value;
}

function assertNonNegative(name: string, value: number): number {
  assertFinite(name, value);
  if (value < 0) {
    throw new RangeError(`${name} cannot be negative.`);
  }
  return value;
}

function assertPositive(name: string, value: number): number {
  assertFinite(name, value);
  if (value <= 0) {
    throw new RangeError(`${name} must be greater than 0.`);
  }
  return value;
}

function assertPercent(name: string, value: number): number {
  assertNonNegative(name, value);
  if (value > 100) {
    throw new RangeError(`${name} cannot be more than 100%.`);
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Concrete                                                            */
/* ------------------------------------------------------------------ */

export interface ConcreteInput {
  /** Slab length in feet. 0 turns the slab section off. */
  slabLengthFt: number;
  slabWidthFt: number;
  slabThicknessIn: number;
  /** Footing / wall run length in feet. 0 turns the section off. */
  footingLengthFt: number;
  footingHeightIn: number;
  footingWidthIn: number;
  /** Extra concrete for waste / overbreak / uneven subgrade, percent. */
  wastePct: number;
  /**
   * Rebar grid spacing (inches) for bars running along the slab length
   * (spaced across the width) and bars running along the slab width
   * (spaced across the length). Grid is computed on the slab footprint only.
   */
  rebarSpacingAcrossWidthIn: number;
  rebarSpacingAcrossLengthIn: number;
  /** Extra rebar for laps / splices, percent. */
  lapAllowancePct: number;
}

export interface ConcreteResult {
  slabCubicFeet: number;
  footingCubicFeet: number;
  totalCubicFeet: number;
  /** Exact volume before waste. */
  cubicYardsExact: number;
  /** Volume after the waste percentage. */
  cubicYardsWithWaste: number;
  /** Order quantity: with-waste yards rounded UP to the nearest 0.5 yd. */
  orderYards: number;
  /** Bag equivalents for the with-waste volume (see yields below). */
  bags60Lb: number;
  bags80Lb: number;
  rebarBarsAlongLength: number;
  rebarBarsAlongWidth: number;
  /** Grid linear feet before lap allowance. */
  rebarLinearFeet: number;
  /** Grid linear feet including lap allowance. */
  rebarLinearFeetWithLap: number;
  /** 20 ft sticks needed for the with-lap linear feet (rounded up). */
  rebarSticks20Ft: number;
}

/**
 * Approximate cured yields for bagged concrete mix (manufacturer-typical):
 * a 60 lb bag yields ~0.45 cu ft and an 80 lb bag ~0.60 cu ft.
 */
export const BAG_YIELD_CUBIC_FEET = { lb60: 0.45, lb80: 0.6 } as const;

export function calculateConcrete(input: ConcreteInput): ConcreteResult {
  const slabLengthFt = assertNonNegative('Slab length', input.slabLengthFt);
  const slabWidthFt = assertNonNegative('Slab width', input.slabWidthFt);
  const slabThicknessIn = assertNonNegative('Slab thickness', input.slabThicknessIn);
  const footingLengthFt = assertNonNegative('Footing/wall length', input.footingLengthFt);
  const footingHeightIn = assertNonNegative('Footing/wall height', input.footingHeightIn);
  const footingWidthIn = assertNonNegative('Footing/wall width', input.footingWidthIn);
  const wastePct = assertPercent('Waste', input.wastePct);
  const spacingAcrossWidth = assertPositive(
    'Rebar spacing across width',
    input.rebarSpacingAcrossWidthIn
  );
  const spacingAcrossLength = assertPositive(
    'Rebar spacing across length',
    input.rebarSpacingAcrossLengthIn
  );
  const lapAllowancePct = assertPercent('Lap allowance', input.lapAllowancePct);

  if (slabLengthFt === 0 && footingLengthFt === 0) {
    throw new RangeError('Enter a slab length or a footing/wall length greater than 0.');
  }
  if (slabLengthFt > 0) {
    assertPositive('Slab width', slabWidthFt);
    assertPositive('Slab thickness', slabThicknessIn);
  }
  if (footingLengthFt > 0) {
    assertPositive('Footing/wall height', footingHeightIn);
    assertPositive('Footing/wall width', footingWidthIn);
  }

  const slabCubicFeet =
    slabLengthFt > 0 ? slabLengthFt * slabWidthFt * (slabThicknessIn / 12) : 0;
  const footingCubicFeet =
    footingLengthFt > 0
      ? footingLengthFt * (footingHeightIn / 12) * (footingWidthIn / 12)
      : 0;
  const totalCubicFeet = slabCubicFeet + footingCubicFeet;
  const cubicYardsExact = totalCubicFeet / 27;
  const cubicYardsWithWaste = cubicYardsExact * (1 + wastePct / 100);
  const orderYards = Math.ceil(cubicYardsWithWaste * 2) / 2;

  const cubicFeetWithWaste = totalCubicFeet * (1 + wastePct / 100);
  const bags60Lb = Math.ceil(cubicFeetWithWaste / BAG_YIELD_CUBIC_FEET.lb60);
  const bags80Lb = Math.ceil(cubicFeetWithWaste / BAG_YIELD_CUBIC_FEET.lb80);

  // Rebar grid on the slab footprint. A bar is placed at each edge, then one
  // every `spacing` inches: count = floor(spanIn / spacing) + 1. Edge cover
  // is ignored (documented in the UI), which slightly overstates bar length
  // and is the safe direction for ordering.
  let rebarBarsAlongLength = 0;
  let rebarBarsAlongWidth = 0;
  let rebarLinearFeet = 0;
  if (slabLengthFt > 0) {
    rebarBarsAlongLength = Math.floor((slabWidthFt * 12) / spacingAcrossWidth) + 1;
    rebarBarsAlongWidth = Math.floor((slabLengthFt * 12) / spacingAcrossLength) + 1;
    rebarLinearFeet =
      rebarBarsAlongLength * slabLengthFt + rebarBarsAlongWidth * slabWidthFt;
  }
  const rebarLinearFeetWithLap = rebarLinearFeet * (1 + lapAllowancePct / 100);
  const rebarSticks20Ft =
    rebarLinearFeetWithLap > 0 ? Math.ceil(rebarLinearFeetWithLap / 20) : 0;

  return {
    slabCubicFeet,
    footingCubicFeet,
    totalCubicFeet,
    cubicYardsExact,
    cubicYardsWithWaste,
    orderYards,
    bags60Lb,
    bags80Lb,
    rebarBarsAlongLength,
    rebarBarsAlongWidth,
    rebarLinearFeet,
    rebarLinearFeetWithLap,
    rebarSticks20Ft,
  };
}

/* ------------------------------------------------------------------ */
/* Tile                                                                */
/* ------------------------------------------------------------------ */

export interface TileInput {
  /**
   * Direct area in sq ft. When > 0 it is used as the gross area and
   * length/width are ignored. When 0 (or omitted), gross area is
   * lengthFt x widthFt.
   */
  areaSqft?: number;
  lengthFt?: number;
  widthFt?: number;
  /** Openings / untiled area to subtract, sq ft. */
  openingsSqft: number;
  tileWidthIn: number;
  tileHeightIn: number;
  /** Grout joint width in inches. 0 = butt joint (grout estimate is 0). */
  groutJointIn: number;
  wastePct: number;
  tilesPerBox: number;
  /** Thinset coverage per 50 lb bag, sq ft. Defaults to 75. */
  thinsetCoverageSqftPerBag?: number;
}

export interface TileResult {
  grossAreaSqft: number;
  netAreaSqft: number;
  /** Tiles before waste (tile module includes one grout joint). */
  tilesExact: number;
  /** Tiles to buy: exact x (1 + waste), rounded up. */
  tilesNeeded: number;
  boxesNeeded: number;
  /** Approximate grout weight including waste. See GROUT_FACTOR note. */
  groutLbs: number;
  groutBags25Lb: number;
  thinsetBags50Lb: number;
}

export const DEFAULT_THINSET_COVERAGE_SQFT_PER_BAG = 75;

/**
 * Grout estimate factor. Grout lbs per sq ft is approximated as:
 *
 *   ((tileWidthIn + tileHeightIn) / (tileWidthIn * tileHeightIn))
 *     * groutJointIn * GROUT_FACTOR
 *
 * The first term is joint length per unit area; GROUT_FACTOR (10) folds in
 * an assumed ~3/8 in. joint depth, cured grout density, and normal mixing /
 * cleanup loss. It lands in the same range as manufacturer coverage charts
 * (e.g. 12x12 tile, 1/8 in. joint -> ~0.21 lb/sq ft) but it is an estimate:
 * always confirm against the actual grout manufacturer's chart before
 * ordering.
 */
export const GROUT_FACTOR = 10;

export function calculateTile(input: TileInput): TileResult {
  const areaSqft = assertNonNegative('Area', input.areaSqft ?? 0);
  const lengthFt = assertNonNegative('Length', input.lengthFt ?? 0);
  const widthFt = assertNonNegative('Width', input.widthFt ?? 0);
  const openingsSqft = assertNonNegative('Openings', input.openingsSqft);
  const tileWidthIn = assertPositive('Tile width', input.tileWidthIn);
  const tileHeightIn = assertPositive('Tile height', input.tileHeightIn);
  const groutJointIn = assertNonNegative('Grout joint', input.groutJointIn);
  const wastePct = assertPercent('Waste', input.wastePct);
  const tilesPerBox = assertPositive('Tiles per box', input.tilesPerBox);
  if (!Number.isInteger(tilesPerBox)) {
    throw new RangeError('Tiles per box must be a whole number.');
  }
  const thinsetCoverage = assertPositive(
    'Thinset coverage per bag',
    input.thinsetCoverageSqftPerBag ?? DEFAULT_THINSET_COVERAGE_SQFT_PER_BAG
  );

  let grossAreaSqft: number;
  if (areaSqft > 0) {
    grossAreaSqft = areaSqft;
  } else {
    if (lengthFt === 0 || widthFt === 0) {
      throw new RangeError(
        'Enter an area greater than 0, or a length and width greater than 0.'
      );
    }
    grossAreaSqft = lengthFt * widthFt;
  }
  if (openingsSqft >= grossAreaSqft) {
    throw new RangeError('Openings must be smaller than the gross area.');
  }
  const netAreaSqft = grossAreaSqft - openingsSqft;

  // Each tile occupies a module of (tile + one joint) in each direction.
  const moduleSqft = ((tileWidthIn + groutJointIn) * (tileHeightIn + groutJointIn)) / 144;
  const tilesExact = netAreaSqft / moduleSqft;
  const tilesNeeded = Math.ceil(tilesExact * (1 + wastePct / 100));
  const boxesNeeded = Math.ceil(tilesNeeded / tilesPerBox);

  const groutLbsPerSqft =
    ((tileWidthIn + tileHeightIn) / (tileWidthIn * tileHeightIn)) *
    groutJointIn *
    GROUT_FACTOR;
  const groutLbs = netAreaSqft * groutLbsPerSqft * (1 + wastePct / 100);
  const groutBags25Lb = groutLbs > 0 ? Math.ceil(groutLbs / 25) : 0;

  const thinsetBags50Lb = Math.ceil(
    (netAreaSqft * (1 + wastePct / 100)) / thinsetCoverage
  );

  return {
    grossAreaSqft,
    netAreaSqft,
    tilesExact,
    tilesNeeded,
    boxesNeeded,
    groutLbs,
    groutBags25Lb,
    thinsetBags50Lb,
  };
}

/* ------------------------------------------------------------------ */
/* Millwork                                                            */
/* ------------------------------------------------------------------ */

export interface MillworkInput {
  baseRunLf: number;
  upperRunLf: number;
  tallRunLf: number;
  /** Average cabinet box width in inches (e.g. 30). */
  avgCabinetWidthIn: number;
  /** Filler as a percent of the total run. Defaults to 5. */
  fillerPct?: number;
}

export interface MillworkResult {
  baseBoxes: number;
  upperBoxes: number;
  tallBoxes: number;
  totalBoxes: number;
  baseDoors: number;
  upperDoors: number;
  tallDoors: number;
  totalDoors: number;
  /** Drawer fronts: base boxes only, 3 per box (see assumptions). */
  drawerFronts: number;
  /** Crown molding linear feet: upper + tall runs. */
  crownLf: number;
  /** Toe-kick linear feet: base + tall runs. */
  toeKickLf: number;
  /** Filler linear feet: fillerPct of the total run. */
  fillerLf: number;
  totalRunLf: number;
}

/**
 * Millwork takeoff assumptions (also shown in the UI):
 * - Boxes per run = ceil(run LF x 12 / average cabinet width). A partial
 *   box still has to be ordered/built, so it rounds up.
 * - Doors: 2 per base box, 2 per upper box, 2 per tall box.
 * - Drawer fronts: 3 per base box (typical 3-drawer base); uppers and
 *   talls get none. If the kitchen is mostly door bases, this overstates
 *   drawer fronts and understates nothing else — adjust before ordering.
 * - Crown runs over uppers + talls; toe-kick runs under bases + talls.
 * - Filler is fillerPct (default 5%) of the total run.
 * This is a quantity takeoff only — no 3D layout, no client picker, no
 * hardware / hinge / pull counts.
 */
export function calculateMillwork(input: MillworkInput): MillworkResult {
  const baseRunLf = assertNonNegative('Base run', input.baseRunLf);
  const upperRunLf = assertNonNegative('Upper run', input.upperRunLf);
  const tallRunLf = assertNonNegative('Tall run', input.tallRunLf);
  const avgCabinetWidthIn = assertPositive(
    'Average cabinet width',
    input.avgCabinetWidthIn
  );
  const fillerPct = assertPercent('Filler', input.fillerPct ?? 5);

  const totalRunLf = baseRunLf + upperRunLf + tallRunLf;
  if (totalRunLf === 0) {
    throw new RangeError('Enter at least one run (base, upper, or tall) greater than 0.');
  }

  const boxesFor = (runLf: number) =>
    runLf === 0 ? 0 : Math.ceil((runLf * 12) / avgCabinetWidthIn);

  const baseBoxes = boxesFor(baseRunLf);
  const upperBoxes = boxesFor(upperRunLf);
  const tallBoxes = boxesFor(tallRunLf);

  const baseDoors = baseBoxes * 2;
  const upperDoors = upperBoxes * 2;
  const tallDoors = tallBoxes * 2;

  return {
    baseBoxes,
    upperBoxes,
    tallBoxes,
    totalBoxes: baseBoxes + upperBoxes + tallBoxes,
    baseDoors,
    upperDoors,
    tallDoors,
    totalDoors: baseDoors + upperDoors + tallDoors,
    drawerFronts: baseBoxes * 3,
    crownLf: upperRunLf + tallRunLf,
    toeKickLf: baseRunLf + tallRunLf,
    fillerLf: (totalRunLf * fillerPct) / 100,
    totalRunLf,
  };
}
