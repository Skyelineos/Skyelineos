import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'wouter';
import { AppLayout } from '@/components/layout/AppLayout';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { ArrowLeft, Calculator, Check, Copy, Printer } from 'lucide-react';
import {
  calculateConcrete,
  calculateMillwork,
  calculateTile,
} from '@/lib/tools/calculators';

/**
 * Standalone material calculators (concrete / tile / millwork takeoff).
 * Pure client-side math from @/lib/tools/calculators — no Firestore reads
 * or writes, nothing saved. Results update live as inputs change; invalid
 * input shows the calculator's error instead of a made-up number.
 */

export type ToolMode = 'concrete' | 'tile' | 'millwork';

interface FieldDef {
  key: string;
  label: string;
  suffix: string;
  step?: string;
  hint?: string;
  /** Blank optional fields are treated as 0 (e.g. an unused section). */
  optional?: boolean;
}

interface ModeDef {
  title: string;
  blurb: string;
  fields: FieldDef[];
  defaults: Record<string, string>;
  assumptions: string[];
}

const MODES: Record<ToolMode, ModeDef> = {
  concrete: {
    title: 'Concrete Calculator',
    blurb: 'Slab and footing/wall yardage, bag equivalents, and a rebar grid takeoff.',
    fields: [
      { key: 'slabLengthFt', label: 'Slab length', suffix: 'ft', hint: '0 = no slab' },
      { key: 'slabWidthFt', label: 'Slab width', suffix: 'ft', optional: true },
      { key: 'slabThicknessIn', label: 'Slab thickness', suffix: 'in', optional: true },
      { key: 'footingLengthFt', label: 'Footing / wall length', suffix: 'ft', hint: '0 = no footing/wall' },
      { key: 'footingHeightIn', label: 'Footing / wall height', suffix: 'in', optional: true },
      { key: 'footingWidthIn', label: 'Footing / wall width', suffix: 'in', optional: true },
      { key: 'wastePct', label: 'Waste / overbreak', suffix: '%' },
      {
        key: 'rebarSpacingAcrossWidthIn',
        label: 'Rebar spacing — bars along length',
        suffix: 'in o.c.',
        hint: 'Spaced across the slab width',
      },
      {
        key: 'rebarSpacingAcrossLengthIn',
        label: 'Rebar spacing — bars along width',
        suffix: 'in o.c.',
        hint: 'Spaced across the slab length',
      },
      { key: 'lapAllowancePct', label: 'Rebar lap allowance', suffix: '%' },
    ],
    defaults: {
      slabLengthFt: '20',
      slabWidthFt: '20',
      slabThicknessIn: '4',
      footingLengthFt: '0',
      footingHeightIn: '12',
      footingWidthIn: '24',
      wastePct: '10',
      rebarSpacingAcrossWidthIn: '18',
      rebarSpacingAcrossLengthIn: '18',
      lapAllowancePct: '10',
    },
    assumptions: [
      'Order yards = exact volume + waste, rounded UP to the nearest 0.5 yd.',
      'Bag equivalents use approximate yields: 60 lb bag ≈ 0.45 cu ft, 80 lb bag ≈ 0.60 cu ft, applied to the with-waste volume.',
      'Rebar grid is figured on the slab footprint only (not the footing), with a bar at each edge, then one every spacing increment. Edge cover is ignored, which slightly overstates bar length.',
      'Estimating aid only — confirm yardage, mix, and rebar size/spacing against the plans and engineer before ordering.',
    ],
  },
  tile: {
    title: 'Tile Calculator',
    blurb: 'Tile, box, grout, and thinset quantities from area, tile size, and joint.',
    fields: [
      {
        key: 'areaSqft',
        label: 'Area (direct)',
        suffix: 'sq ft',
        optional: true,
        hint: 'Leave blank to use length x width below',
      },
      { key: 'lengthFt', label: 'Length', suffix: 'ft', optional: true },
      { key: 'widthFt', label: 'Width', suffix: 'ft', optional: true },
      { key: 'openingsSqft', label: 'Openings to subtract', suffix: 'sq ft' },
      { key: 'tileWidthIn', label: 'Tile width', suffix: 'in' },
      { key: 'tileHeightIn', label: 'Tile height', suffix: 'in' },
      { key: 'groutJointIn', label: 'Grout joint', suffix: 'in', step: '0.0625' },
      { key: 'wastePct', label: 'Waste / cuts', suffix: '%' },
      { key: 'tilesPerBox', label: 'Tiles per box', suffix: 'tiles', step: '1' },
      {
        key: 'thinsetCoverageSqftPerBag',
        label: 'Thinset coverage per 50 lb bag',
        suffix: 'sq ft/bag',
      },
    ],
    defaults: {
      areaSqft: '',
      lengthFt: '10',
      widthFt: '10',
      openingsSqft: '0',
      tileWidthIn: '12',
      tileHeightIn: '12',
      groutJointIn: '0.125',
      wastePct: '10',
      tilesPerBox: '10',
      thinsetCoverageSqftPerBag: '75',
    },
    assumptions: [
      'Each tile is figured as a module of (tile + one grout joint) in each direction; tiles needed = net area / module, plus waste, rounded up.',
      'Grout pounds are an approximation: ((tile W + tile H) / (tile W x tile H)) x joint x 10 x net area, plus waste — assumes roughly a 3/8 in. deep joint and normal mixing loss. Confirm against the grout manufacturer’s coverage chart before ordering.',
      'Thinset bags = net area plus waste, divided by your coverage-per-bag input (default 75 sq ft per 50 lb bag), rounded up.',
      'Pattern layout (diagonal, herringbone, borders, bullnose) is not figured — raise the waste % for complex patterns.',
    ],
  },
  millwork: {
    title: 'Millwork Takeoff',
    blurb: 'Cabinet box, door, drawer-front, and trim quantities from run lengths.',
    fields: [
      { key: 'baseRunLf', label: 'Base cabinet run', suffix: 'LF' },
      { key: 'upperRunLf', label: 'Upper cabinet run', suffix: 'LF' },
      { key: 'tallRunLf', label: 'Tall cabinet run', suffix: 'LF' },
      { key: 'avgCabinetWidthIn', label: 'Average cabinet width', suffix: 'in' },
      { key: 'fillerPct', label: 'Filler allowance', suffix: '% of run' },
    ],
    defaults: {
      baseRunLf: '12',
      upperRunLf: '10',
      tallRunLf: '3',
      avgCabinetWidthIn: '30',
      fillerPct: '5',
    },
    assumptions: [
      'This is a quantity takeoff only — no 3D layout and no client material picker.',
      'Boxes per run = run LF x 12 / average cabinet width, rounded UP (a partial box still has to be built).',
      'Doors: 2 per base box, 2 per upper box, 2 per tall box.',
      'Drawer fronts: 3 per base box (typical 3-drawer base); uppers and talls get none. Adjust if the kitchen is mostly door bases.',
      'Crown LF = upper + tall runs. Toe-kick LF = base + tall runs. Filler LF = filler % of the total run.',
      'Hardware, hinges, pulls, end panels, and countertops are not counted.',
    ],
  },
};

function fmt(n: number, digits = 2): string {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

type Row = [label: string, value: string];

function computeRows(mode: ToolMode, v: Record<string, number>): Row[] {
  if (mode === 'concrete') {
    const r = calculateConcrete({
      slabLengthFt: v.slabLengthFt,
      slabWidthFt: v.slabWidthFt,
      slabThicknessIn: v.slabThicknessIn,
      footingLengthFt: v.footingLengthFt,
      footingHeightIn: v.footingHeightIn,
      footingWidthIn: v.footingWidthIn,
      wastePct: v.wastePct,
      rebarSpacingAcrossWidthIn: v.rebarSpacingAcrossWidthIn,
      rebarSpacingAcrossLengthIn: v.rebarSpacingAcrossLengthIn,
      lapAllowancePct: v.lapAllowancePct,
    });
    return [
      ['Slab volume', `${fmt(r.slabCubicFeet)} cu ft`],
      ['Footing / wall volume', `${fmt(r.footingCubicFeet)} cu ft`],
      ['Exact volume', `${fmt(r.cubicYardsExact, 3)} cu yd`],
      ['Volume with waste', `${fmt(r.cubicYardsWithWaste, 3)} cu yd`],
      ['Order quantity (nearest 0.5 yd up)', `${fmt(r.orderYards, 1)} cu yd`],
      ['60 lb bag equivalent', `${r.bags60Lb} bags`],
      ['80 lb bag equivalent', `${r.bags80Lb} bags`],
      ['Rebar bars along length', `${r.rebarBarsAlongLength}`],
      ['Rebar bars along width', `${r.rebarBarsAlongWidth}`],
      ['Rebar grid', `${fmt(r.rebarLinearFeet, 1)} LF`],
      ['Rebar with lap allowance', `${fmt(r.rebarLinearFeetWithLap, 1)} LF`],
      ['Rebar 20 ft sticks', `${r.rebarSticks20Ft}`],
    ];
  }
  if (mode === 'tile') {
    const r = calculateTile({
      areaSqft: v.areaSqft,
      lengthFt: v.lengthFt,
      widthFt: v.widthFt,
      openingsSqft: v.openingsSqft,
      tileWidthIn: v.tileWidthIn,
      tileHeightIn: v.tileHeightIn,
      groutJointIn: v.groutJointIn,
      wastePct: v.wastePct,
      tilesPerBox: v.tilesPerBox,
      thinsetCoverageSqftPerBag: v.thinsetCoverageSqftPerBag,
    });
    return [
      ['Gross area', `${fmt(r.grossAreaSqft, 1)} sq ft`],
      ['Net area (after openings)', `${fmt(r.netAreaSqft, 1)} sq ft`],
      ['Tiles before waste', fmt(r.tilesExact, 1)],
      ['Tiles needed (with waste)', `${r.tilesNeeded}`],
      ['Boxes needed', `${r.boxesNeeded}`],
      ['Grout (approx., with waste)', `${fmt(r.groutLbs, 1)} lb`],
      ['Grout 25 lb bags', `${r.groutBags25Lb}`],
      ['Thinset 50 lb bags', `${r.thinsetBags50Lb}`],
    ];
  }
  const r = calculateMillwork({
    baseRunLf: v.baseRunLf,
    upperRunLf: v.upperRunLf,
    tallRunLf: v.tallRunLf,
    avgCabinetWidthIn: v.avgCabinetWidthIn,
    fillerPct: v.fillerPct,
  });
  return [
    ['Base boxes', `${r.baseBoxes}`],
    ['Upper boxes', `${r.upperBoxes}`],
    ['Tall boxes', `${r.tallBoxes}`],
    ['Total boxes', `${r.totalBoxes}`],
    ['Base doors (2/box)', `${r.baseDoors}`],
    ['Upper doors (2/box)', `${r.upperDoors}`],
    ['Tall doors (2/box)', `${r.tallDoors}`],
    ['Total doors', `${r.totalDoors}`],
    ['Drawer fronts (3/base box)', `${r.drawerFronts}`],
    ['Crown molding (upper + tall)', `${fmt(r.crownLf, 1)} LF`],
    ['Toe-kick (base + tall)', `${fmt(r.toeKickLf, 1)} LF`],
    ['Filler', `${fmt(r.fillerLf)} LF`],
    ['Total run', `${fmt(r.totalRunLf, 1)} LF`],
  ];
}

export default function ToolCalculator({ mode }: { mode: ToolMode }) {
  const def = MODES[mode];
  const [raw, setRaw] = useState<Record<string, string>>(def.defaults);
  const [copyStatus, setCopyStatus] = useState<string>('');
  const summaryRef = useRef<HTMLTextAreaElement>(null);

  // Reset inputs if the route switches mode without unmounting.
  useEffect(() => {
    setRaw(MODES[mode].defaults);
    setCopyStatus('');
  }, [mode]);

  const { rows, error } = useMemo<{ rows: Row[]; error: string | null }>(() => {
    const values: Record<string, number> = {};
    for (const f of def.fields) {
      const text = (raw[f.key] ?? '').trim();
      values[f.key] = text === '' && f.optional ? 0 : Number(text);
    }
    try {
      return { rows: computeRows(mode, values), error: null };
    } catch (e) {
      return { rows: [], error: e instanceof Error ? e.message : 'Check the inputs.' };
    }
  }, [def, mode, raw]);

  const summary = useMemo(() => {
    if (error) return '';
    const inputLines = def.fields
      .map((f) => `${f.label}: ${(raw[f.key] ?? '').trim() || '—'} ${f.suffix}`)
      .join('\n');
    const resultLines = rows.map(([label, value]) => `${label}: ${value}`).join('\n');
    const assumptionLines = def.assumptions.map((a) => `- ${a}`).join('\n');
    return `${def.title}\n\nInputs\n${inputLines}\n\nResults\n${resultLines}\n\nAssumptions\n${assumptionLines}`;
  }, [def, error, raw, rows]);

  useEffect(() => {
    setCopyStatus('');
  }, [summary]);

  async function copySummary() {
    if (!summary) return;
    try {
      await navigator.clipboard.writeText(summary);
      setCopyStatus('Copied.');
    } catch {
      // Clipboard API unavailable (permissions / insecure context): fall back
      // to selecting the summary text so the user can copy it manually.
      const el = summaryRef.current;
      if (el) {
        el.focus();
        el.select();
        let ok = false;
        try {
          ok = document.execCommand('copy');
        } catch {
          ok = false;
        }
        setCopyStatus(ok ? 'Copied.' : 'Summary selected — press Ctrl/Cmd+C to copy.');
      }
    }
  }

  return (
    <AppLayout>
      <div className="min-h-screen" style={{ backgroundColor: '#F8F7F4' }}>
        <div className="border-b bg-white">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6">
            <Link
              href="/tools"
              className="inline-flex items-center gap-1 text-sm font-medium min-h-[44px] print:hidden"
              style={{ color: '#8B6F3F' }}
            >
              <ArrowLeft className="w-4 h-4" /> All tools
            </Link>
            <div className="flex items-center gap-3">
              <Calculator className="w-6 h-6" style={{ color: '#C9A96E' }} />
              <h1 className="text-2xl sm:text-3xl font-heading font-semibold" style={{ color: '#141414' }}>
                {def.title}
              </h1>
            </div>
            <p className="text-sm text-gray-600 mt-1 max-w-2xl">{def.blurb}</p>
          </div>
        </div>

        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
          <Card>
            <CardContent className="p-5">
              <h2 className="text-base font-heading font-semibold mb-4" style={{ color: '#141414' }}>
                Inputs
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {def.fields.map((f) => (
                  <label key={f.key} className="block">
                    <span className="block text-sm font-medium text-gray-700 mb-1">
                      {f.label} <span className="text-gray-400 font-normal">({f.suffix})</span>
                    </span>
                    <input
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step={f.step ?? 'any'}
                      value={raw[f.key] ?? ''}
                      onChange={(e) => setRaw((prev) => ({ ...prev, [f.key]: e.target.value }))}
                      className="w-full h-11 min-h-[44px] rounded-md border border-gray-300 px-3 text-base bg-white focus:outline-none focus:ring-2"
                      aria-label={`${f.label} in ${f.suffix}`}
                    />
                    {f.hint && <span className="block text-xs text-gray-500 mt-1">{f.hint}</span>}
                  </label>
                ))}
              </div>
              <div className="mt-5">
                <h3 className="text-sm font-semibold text-gray-700 mb-2">Assumptions</h3>
                <ul className="list-disc pl-5 space-y-1 text-sm text-gray-600">
                  {def.assumptions.map((a) => (
                    <li key={a}>{a}</li>
                  ))}
                </ul>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="p-5">
              <h2 className="text-base font-heading font-semibold mb-4" style={{ color: '#141414' }}>
                Results
              </h2>
              {error ? (
                <p
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 text-red-800 text-sm px-3 py-3"
                >
                  {error}
                </p>
              ) : (
                <dl>
                  {rows.map(([label, value]) => (
                    <div
                      key={label}
                      className="flex items-baseline justify-between gap-4 py-2 border-b border-gray-100 last:border-0"
                    >
                      <dt className="text-sm text-gray-600">{label}</dt>
                      <dd className="text-base font-semibold text-right" style={{ color: '#141414' }}>
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}

              <div className="flex flex-wrap items-center gap-3 mt-5 print:hidden">
                <Button
                  type="button"
                  onClick={copySummary}
                  disabled={!!error}
                  className="min-h-[44px]"
                >
                  {copyStatus === 'Copied.' ? (
                    <Check className="w-4 h-4 mr-2" />
                  ) : (
                    <Copy className="w-4 h-4 mr-2" />
                  )}
                  Copy summary
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => window.print()}
                  className="min-h-[44px]"
                >
                  <Printer className="w-4 h-4 mr-2" />
                  Print
                </Button>
                {copyStatus && (
                  <span className="text-sm text-gray-600" role="status">
                    {copyStatus}
                  </span>
                )}
              </div>

              {!error && (
                <textarea
                  ref={summaryRef}
                  readOnly
                  value={summary}
                  rows={10}
                  aria-label="Calculation summary"
                  className="mt-4 w-full rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700 print:hidden"
                  onFocus={(e) => e.target.select()}
                />
              )}
              <p className="text-xs text-gray-500 mt-3">
                Nothing is saved — this calculator runs in your browser only. Copy or print the
                summary to keep it.
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
    </AppLayout>
  );
}
