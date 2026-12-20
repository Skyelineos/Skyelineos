/**
 * @jest-environment node
 *
 * Tools calculators (wave29): concrete / tile / millwork pure math.
 * No emulator, no Firestore. (Root jest testMatch covers
 * __tests__/*.test.ts(x) under client/src as of wave29.)
 */
import { describe, test, expect } from '@jest/globals';
import {
  calculateConcrete,
  calculateTile,
  calculateMillwork,
  type ConcreteInput,
  type TileInput,
  type MillworkInput,
} from '../calculators';

const concreteBase: ConcreteInput = {
  slabLengthFt: 10,
  slabWidthFt: 10,
  slabThicknessIn: 4,
  footingLengthFt: 0,
  footingHeightIn: 12,
  footingWidthIn: 24,
  wastePct: 0,
  rebarSpacingAcrossWidthIn: 12,
  rebarSpacingAcrossLengthIn: 12,
  lapAllowancePct: 0,
};

describe('calculateConcrete', () => {
  test('slab 10x10x4in: exact yards, bags, rebar grid', () => {
    const r = calculateConcrete(concreteBase);
    // 10 * 10 * (4/12) = 33.333 cu ft = 1.2346 cu yd
    expect(r.slabCubicFeet).toBeCloseTo(33.3333, 3);
    expect(r.footingCubicFeet).toBe(0);
    expect(r.cubicYardsExact).toBeCloseTo(1.2346, 3);
    expect(r.cubicYardsWithWaste).toBeCloseTo(1.2346, 3);
    expect(r.orderYards).toBe(1.5); // rounded up to nearest 0.5
    expect(r.bags60Lb).toBe(75); // ceil(33.333 / 0.45)
    expect(r.bags80Lb).toBe(56); // ceil(33.333 / 0.60)
    // 12in spacing on 10ft: floor(120/12)+1 = 11 bars each way, 10ft each
    expect(r.rebarBarsAlongLength).toBe(11);
    expect(r.rebarBarsAlongWidth).toBe(11);
    expect(r.rebarLinearFeet).toBe(220);
    expect(r.rebarLinearFeetWithLap).toBe(220);
    expect(r.rebarSticks20Ft).toBe(11);
  });

  test('waste and lap allowance scale yards, bags, and rebar', () => {
    const r = calculateConcrete({ ...concreteBase, wastePct: 10, lapAllowancePct: 10 });
    expect(r.cubicYardsWithWaste).toBeCloseTo(1.2346 * 1.1, 3);
    expect(r.orderYards).toBe(1.5);
    expect(r.bags80Lb).toBe(62); // ceil(36.667 / 0.60) = ceil(61.11)
    expect(r.rebarLinearFeetWithLap).toBeCloseTo(242, 6);
    expect(r.rebarSticks20Ft).toBe(13); // ceil(242 / 20)
  });

  test('footing/wall only: 100ft x 12in x 24in, no slab rebar', () => {
    const r = calculateConcrete({
      ...concreteBase,
      slabLengthFt: 0,
      footingLengthFt: 100,
    });
    expect(r.slabCubicFeet).toBe(0);
    expect(r.footingCubicFeet).toBe(200); // 100 * 1 * 2
    expect(r.cubicYardsExact).toBeCloseTo(7.4074, 3);
    expect(r.orderYards).toBe(7.5);
    expect(r.rebarLinearFeet).toBe(0);
    expect(r.rebarSticks20Ft).toBe(0);
  });

  test('slab + footing add together; exact half-yard does not round up', () => {
    const both = calculateConcrete({ ...concreteBase, footingLengthFt: 100 });
    expect(both.totalCubicFeet).toBeCloseTo(233.3333, 3);

    // 20.25ft x 12in x 24in = 40.5 cu ft = exactly 1.5 cu yd
    const exact = calculateConcrete({
      ...concreteBase,
      slabLengthFt: 0,
      footingLengthFt: 20.25,
    });
    expect(exact.cubicYardsExact).toBeCloseTo(1.5, 9);
    expect(exact.orderYards).toBe(1.5);
  });

  test('asymmetric rebar spacing counts each direction separately', () => {
    const r = calculateConcrete({
      ...concreteBase,
      slabLengthFt: 20,
      slabWidthFt: 10,
      rebarSpacingAcrossWidthIn: 24, // bars along length: floor(120/24)+1 = 6
      rebarSpacingAcrossLengthIn: 18, // bars along width: floor(240/18)+1 = 14
    });
    expect(r.rebarBarsAlongLength).toBe(6);
    expect(r.rebarBarsAlongWidth).toBe(14);
    expect(r.rebarLinearFeet).toBe(6 * 20 + 14 * 10);
  });

  test('invalid inputs throw instead of faking a number', () => {
    expect(() => calculateConcrete({ ...concreteBase, slabLengthFt: -1 })).toThrow(RangeError);
    expect(() => calculateConcrete({ ...concreteBase, slabWidthFt: NaN })).toThrow(RangeError);
    expect(() => calculateConcrete({ ...concreteBase, wastePct: Infinity })).toThrow(RangeError);
    expect(() => calculateConcrete({ ...concreteBase, wastePct: 101 })).toThrow(RangeError);
    expect(() => calculateConcrete({ ...concreteBase, lapAllowancePct: -5 })).toThrow(RangeError);
    expect(() =>
      calculateConcrete({ ...concreteBase, rebarSpacingAcrossWidthIn: 0 })
    ).toThrow(RangeError);
    // Nothing entered at all
    expect(() =>
      calculateConcrete({ ...concreteBase, slabLengthFt: 0, footingLengthFt: 0 })
    ).toThrow(RangeError);
    // Partial slab: length given, width missing
    expect(() => calculateConcrete({ ...concreteBase, slabWidthFt: 0 })).toThrow(RangeError);
    // Partial footing: length given, height missing
    expect(() =>
      calculateConcrete({ ...concreteBase, footingLengthFt: 50, footingHeightIn: 0 })
    ).toThrow(RangeError);
  });
});

const tileBase: TileInput = {
  areaSqft: 100,
  openingsSqft: 0,
  tileWidthIn: 12,
  tileHeightIn: 12,
  groutJointIn: 0,
  wastePct: 0,
  tilesPerBox: 10,
};

describe('calculateTile', () => {
  test('100 sqft, 12x12 tile, no joint/waste: 100 tiles, 10 boxes', () => {
    const r = calculateTile(tileBase);
    expect(r.grossAreaSqft).toBe(100);
    expect(r.netAreaSqft).toBe(100);
    expect(r.tilesExact).toBe(100);
    expect(r.tilesNeeded).toBe(100);
    expect(r.boxesNeeded).toBe(10);
    expect(r.groutLbs).toBe(0); // butt joint
    expect(r.groutBags25Lb).toBe(0);
    expect(r.thinsetBags50Lb).toBe(2); // ceil(100 / 75 default coverage)
  });

  test('grout joint shrinks tile count; waste rounds tiles and boxes up', () => {
    const r = calculateTile({ ...tileBase, groutJointIn: 0.125, wastePct: 10 });
    // module = 12.125^2 / 144 = 1.02094 sqft; exact = 97.95; x1.10 = 107.7 -> 108
    expect(r.tilesExact).toBeCloseTo(97.95, 1);
    expect(r.tilesNeeded).toBe(108);
    expect(r.boxesNeeded).toBe(11); // ceil(108 / 10)
    // grout: 100 * (24/144) * 0.125 * 10 * 1.10 = 22.92 lb
    expect(r.groutLbs).toBeCloseTo(22.9167, 3);
    expect(r.groutBags25Lb).toBe(1);
    expect(r.thinsetBags50Lb).toBe(2); // ceil(110 / 75)
  });

  test('length x width minus openings; direct area overrides LxW', () => {
    const byDims = calculateTile({
      ...tileBase,
      areaSqft: 0,
      lengthFt: 10,
      widthFt: 12,
      openingsSqft: 20,
    });
    expect(byDims.grossAreaSqft).toBe(120);
    expect(byDims.netAreaSqft).toBe(100);
    expect(byDims.tilesNeeded).toBe(100);

    const directWins = calculateTile({
      ...tileBase,
      areaSqft: 50,
      lengthFt: 10,
      widthFt: 12,
    });
    expect(directWins.grossAreaSqft).toBe(50);
    expect(directWins.tilesNeeded).toBe(50);
  });

  test('smaller tile + custom thinset coverage', () => {
    const r = calculateTile({
      ...tileBase,
      tileWidthIn: 6,
      tileHeightIn: 6,
      groutJointIn: 0.125,
      tilesPerBox: 20,
      thinsetCoverageSqftPerBag: 50,
    });
    // module = 6.125^2 / 144 = 0.2605 sqft; exact = 383.8 -> 384 tiles
    expect(r.tilesNeeded).toBe(384);
    expect(r.boxesNeeded).toBe(20); // ceil(384 / 20) = ceil(19.2)
    // grout: 100 * (12/36) * 0.125 * 10 = 41.67 lb -> 2 bags
    expect(r.groutLbs).toBeCloseTo(41.6667, 3);
    expect(r.groutBags25Lb).toBe(2);
    expect(r.thinsetBags50Lb).toBe(2); // ceil(100 / 50)
  });

  test('invalid inputs throw', () => {
    expect(() => calculateTile({ ...tileBase, areaSqft: -10 })).toThrow(RangeError);
    expect(() => calculateTile({ ...tileBase, tileWidthIn: 0 })).toThrow(RangeError);
    expect(() => calculateTile({ ...tileBase, groutJointIn: NaN })).toThrow(RangeError);
    expect(() => calculateTile({ ...tileBase, wastePct: 150 })).toThrow(RangeError);
    expect(() => calculateTile({ ...tileBase, tilesPerBox: 2.5 })).toThrow(RangeError);
    expect(() => calculateTile({ ...tileBase, tilesPerBox: 0 })).toThrow(RangeError);
    expect(() =>
      calculateTile({ ...tileBase, thinsetCoverageSqftPerBag: 0 })
    ).toThrow(RangeError);
    // Openings eat the whole area
    expect(() => calculateTile({ ...tileBase, openingsSqft: 100 })).toThrow(RangeError);
    expect(() => calculateTile({ ...tileBase, openingsSqft: 120 })).toThrow(RangeError);
    // No area and no dimensions
    expect(() => calculateTile({ ...tileBase, areaSqft: 0 })).toThrow(RangeError);
    expect(() =>
      calculateTile({ ...tileBase, areaSqft: 0, lengthFt: 10, widthFt: 0 })
    ).toThrow(RangeError);
  });
});

const millworkBase: MillworkInput = {
  baseRunLf: 12,
  upperRunLf: 10,
  tallRunLf: 3,
  avgCabinetWidthIn: 30,
};

describe('calculateMillwork', () => {
  test('12/10/3 LF at 30in avg width: boxes ceil, doors, drawers, trim', () => {
    const r = calculateMillwork(millworkBase);
    expect(r.baseBoxes).toBe(5); // ceil(144/30) = ceil(4.8)
    expect(r.upperBoxes).toBe(4); // 120/30
    expect(r.tallBoxes).toBe(2); // ceil(36/30) = ceil(1.2)
    expect(r.totalBoxes).toBe(11);
    expect(r.baseDoors).toBe(10);
    expect(r.upperDoors).toBe(8);
    expect(r.tallDoors).toBe(4);
    expect(r.totalDoors).toBe(22);
    expect(r.drawerFronts).toBe(15); // 3 per base box
    expect(r.crownLf).toBe(13); // upper + tall
    expect(r.toeKickLf).toBe(15); // base + tall
    expect(r.totalRunLf).toBe(25);
    expect(r.fillerLf).toBeCloseTo(1.25, 9); // 5% default
  });

  test('single run type and custom filler percent', () => {
    const r = calculateMillwork({
      baseRunLf: 0,
      upperRunLf: 6,
      tallRunLf: 0,
      avgCabinetWidthIn: 36,
      fillerPct: 10,
    });
    expect(r.baseBoxes).toBe(0);
    expect(r.upperBoxes).toBe(2);
    expect(r.tallBoxes).toBe(0);
    expect(r.totalDoors).toBe(4);
    expect(r.drawerFronts).toBe(0);
    expect(r.crownLf).toBe(6);
    expect(r.toeKickLf).toBe(0);
    expect(r.fillerLf).toBeCloseTo(0.6, 9);
  });

  test('exact-fit run does not add a phantom box', () => {
    const r = calculateMillwork({
      baseRunLf: 10,
      upperRunLf: 0,
      tallRunLf: 0,
      avgCabinetWidthIn: 24,
    });
    expect(r.baseBoxes).toBe(5); // 120/24 exactly
  });

  test('invalid inputs throw', () => {
    expect(() => calculateMillwork({ ...millworkBase, baseRunLf: -1 })).toThrow(RangeError);
    expect(() => calculateMillwork({ ...millworkBase, upperRunLf: NaN })).toThrow(RangeError);
    expect(() => calculateMillwork({ ...millworkBase, avgCabinetWidthIn: 0 })).toThrow(
      RangeError
    );
    expect(() => calculateMillwork({ ...millworkBase, avgCabinetWidthIn: Infinity })).toThrow(
      RangeError
    );
    expect(() => calculateMillwork({ ...millworkBase, fillerPct: 101 })).toThrow(RangeError);
    expect(() =>
      calculateMillwork({ baseRunLf: 0, upperRunLf: 0, tallRunLf: 0, avgCabinetWidthIn: 30 })
    ).toThrow(RangeError);
  });
});
