import {
  pdfDistance,
  pdfPolylineLength,
  pdfPolygonArea,
  realLinearDistance,
  realPolygonArea,
  realPolygonPerimeter,
  formatLinear,
} from '../geometry';
import type { PageCalibration } from '../types';

// 1/4" = 1'-0" at 72 pdf units/inch => 18 pdf units per foot.
const cal: PageCalibration = {
  pdfUnitsPerLinearUnit: 18,
  unit: 'ft',
  anchorA: { x: 0, y: 0 },
  anchorB: { x: 180, y: 0 },
  realDistance: 10,
  calibratedAt: '2026-12-18T00:00:00.000Z',
  calibratedBy: 'test',
};

describe('takeoff geometry', () => {
  it('pdf distance / polyline', () => {
    expect(pdfDistance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
    expect(
      pdfPolylineLength([
        { x: 0, y: 0 },
        { x: 3, y: 4 },
        { x: 3, y: 16 },
      ]),
    ).toBe(17);
  });

  it('linear: 180 pdf units at 18/ft = 10 ft', () => {
    expect(realLinearDistance([{ x: 0, y: 0 }, { x: 180, y: 0 }], cal)).toBeCloseTo(10);
    expect(formatLinear(24.5, 'ft')).toBe(`24'-6"`);
    expect(formatLinear(9.99, 'ft')).toBe(`10'-0"`);
  });

  it('area + perimeter: 180x180 pdf square = 100 sq ft, 40 ft perimeter', () => {
    const sq = [
      { x: 0, y: 0 },
      { x: 180, y: 0 },
      { x: 180, y: 180 },
      { x: 0, y: 180 },
    ];
    expect(pdfPolygonArea(sq)).toBe(32400);
    expect(realPolygonArea(sq, cal)).toBeCloseTo(100);
    expect(realPolygonPerimeter(sq, cal)).toBeCloseTo(40);
  });
});
