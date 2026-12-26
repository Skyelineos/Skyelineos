// Materio bridge — CSV import review queue.
//
// Parse + match happen locally; NOTHING is written until a human reviews
// the queue and clicks import. Only checked rows are written. New rows land
// as Proposed (not sent to the client yet); matched rows update spec fields
// only — status, approval history, and purchase authorization are untouched.
import { useMemo, useState } from 'react';
import { FileUp, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/hooks/use-toast';
import type { DesignSelection, DesignerRoom } from '@/lib/designer/portalTypes';
import {
  approvedImportPayloads,
  buildReviewQueue,
  parseMaterioCsv,
  type ReviewQueueEntry,
} from '@/lib/designer/materioCsv';
import { createSelection, updateSelection } from '@/lib/designer/portalService';

interface Props {
  projectId: string;
  /** All project selections (matching is project-wide, not per-room). */
  allSelections: DesignSelection[];
  rooms: DesignerRoom[];
  onClose: () => void;
}

const MATCH_LABEL: Record<ReviewQueueEntry['match'], string> = {
  'exact-sku': 'SKU match — update',
  'same-item': 'Possible match — update',
  'duplicate-in-file': 'Duplicate in file',
  new: 'New',
  error: 'Error',
};

export function MaterioImportDialog({
  projectId,
  allSelections,
  rooms,
  onClose,
}: Props) {
  const { toast } = useToast();
  const [csvText, setCsvText] = useState('');
  const [queue, setQueue] = useState<ReviewQueueEntry[] | null>(null);
  const [approved, setApproved] = useState<Set<number>>(new Set());
  const [unmapped, setUnmapped] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);

  const approvedCount = useMemo(
    () =>
      queue
        ? queue.filter(
            (e) => approved.has(e.row.rowNumber) && e.match !== 'error'
          ).length
        : 0,
    [queue, approved]
  );

  function review(text: string) {
    const parsed = parseMaterioCsv(text);
    if (parsed.fatalError) {
      toast({
        title: 'Could not read that CSV',
        description: parsed.fatalError,
        variant: 'destructive',
      });
      setQueue(null);
      return;
    }
    const q = buildReviewQueue(parsed.rows, allSelections);
    setQueue(q);
    setUnmapped(parsed.unmappedHeaders);
    setApproved(
      new Set(q.filter((e) => e.defaultApproved).map((e) => e.row.rowNumber))
    );
  }

  async function onFile(file: File) {
    const text = await file.text();
    setCsvText(text);
    review(text);
  }

  async function runImport() {
    if (!queue) return;
    const payloads = approvedImportPayloads(queue, approved, rooms);
    if (!payloads.length) return;
    setImporting(true);
    let created = 0;
    let updated = 0;
    const failures: string[] = [];
    for (const payload of payloads) {
      try {
        if (payload.action === 'create') {
          await createSelection(projectId, payload.fields as any, payload.selectionId || undefined);
          created += 1;
        } else if (payload.selectionId) {
          await updateSelection(projectId, payload.selectionId, payload.fields as any);
          updated += 1;
        }
      } catch (e: any) {
        failures.push(
          `${String(payload.fields.itemName || 'row')}: ${e?.message || 'failed'}`
        );
      }
    }
    setImporting(false);
    toast({
      title: `Materio import: ${created} added, ${updated} updated`,
      description: failures.length
        ? `${failures.length} failed — ${failures.slice(0, 3).join('; ')}`
        : 'New items are Proposed and not yet sent to the client.',
      variant: failures.length ? 'destructive' : undefined,
    });
    if (!failures.length) onClose();
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-auto">
        <DialogHeader>
          <DialogTitle>Import from Materio (CSV)</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <p className="text-sm text-gray-500">
            Export a CSV from Materio and drop it here. You will review every
            row before anything is saved — nothing imports on its own.
          </p>
          <label className="flex items-center gap-2 text-sm font-medium text-gray-700 cursor-pointer">
            <FileUp className="w-4 h-4" /> Choose CSV file
            <input
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void onFile(f);
              }}
            />
          </label>
          <Textarea
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            placeholder="…or paste CSV here (header row + one row per selection)"
            rows={4}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!csvText.trim()}
            onClick={() => review(csvText)}
          >
            Review rows
          </Button>

          {unmapped.length > 0 && (
            <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
              Columns we could not map (ignored, not guessed):{' '}
              {unmapped.join(', ')}
            </p>
          )}

          {queue && (
            <div className="space-y-2">
              <p className="text-sm font-medium text-gray-700">
                Review queue — {queue.length} row(s), {approvedCount} approved
                to import
              </p>
              <div className="max-h-80 overflow-auto space-y-2">
                {queue.map((entry) => (
                  <div
                    key={entry.row.rowNumber}
                    className="flex items-start gap-3 rounded-lg border border-gray-200 p-3"
                  >
                    <Checkbox
                      checked={approved.has(entry.row.rowNumber)}
                      disabled={entry.match === 'error'}
                      onCheckedChange={(v) =>
                        setApproved((prev) => {
                          const next = new Set(prev);
                          if (v) next.add(entry.row.rowNumber);
                          else next.delete(entry.row.rowNumber);
                          return next;
                        })
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-gray-900">
                        {entry.row.itemName || '(no name)'}
                        <span className="ml-2 text-xs font-normal text-gray-500">
                          {MATCH_LABEL[entry.match]}
                          {entry.matchedLabel
                            ? ` · ${entry.matchedLabel}`
                            : ''}
                        </span>
                      </p>
                      <p className="text-xs text-gray-500">
                        {[
                          entry.row.room,
                          entry.row.category,
                          entry.row.vendor,
                          entry.row.sku ? `SKU ${entry.row.sku}` : null,
                          entry.row.unitPrice !== null
                            ? `$${entry.row.unitPrice.toLocaleString()}`
                            : 'price unknown',
                          entry.row.leadTimeDays !== null
                            ? `${entry.row.leadTimeDays}d lead`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                      <p className="text-xs text-gray-400 mt-0.5">{entry.note}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!queue || approvedCount === 0 || importing}
            onClick={runImport}
            className="gap-1.5"
          >
            <Upload className="w-4 h-4" />
            {importing
              ? 'Importing…'
              : `Import ${approvedCount} approved row(s)`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
