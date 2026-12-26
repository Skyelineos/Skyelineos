import { useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Upload, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { authFetch } from '@/lib/authFetch';
import { useToast } from '@/hooks/use-toast';

interface ContactImportModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface ImportResult {
  created: number;
  skippedDuplicates: number;
  errors: Array<{ line: number; error: string }>;
}

// Wave 25-B: this modal used to POST to a route that did not exist,
// without an auth token, and reload the page on any 200. It now calls
// the real GC/admin CSV import endpoint with authFetch and reports the
// server's actual created / skipped-duplicate / row-error counts.
// Excel files are not parsed — the copy says CSV only.
export default function ContactImportModal({ open, onOpenChange }: ContactImportModalProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setResult(null);
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.csv')) {
      toast({
        title: 'CSV only',
        description: 'Save the spreadsheet as a CSV file, then import that.',
        variant: 'destructive',
      });
      e.target.value = '';
      setSelectedFile(null);
      return;
    }
    setSelectedFile(file);
  };

  const handleImport = async () => {
    if (!selectedFile) return;
    setIsUploading(true);
    setResult(null);
    try {
      const formData = new FormData();
      formData.append('file', selectedFile);
      const response = await authFetch('/api/contacts/import', {
        method: 'POST',
        body: formData,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data?.error || `Import failed (${response.status})`);
      }
      setResult({
        created: data.created ?? 0,
        skippedDuplicates: data.skippedDuplicates ?? 0,
        errors: Array.isArray(data.errors) ? data.errors : [],
      });
      setSelectedFile(null);
      queryClient.invalidateQueries({ queryKey: ['/api/contacts'] });
    } catch (error: any) {
      toast({
        title: 'Import failed',
        description: error?.message || 'Could not import contacts.',
        variant: 'destructive',
      });
    } finally {
      setIsUploading(false);
    }
  };

  const handleClose = () => {
    setSelectedFile(null);
    setResult(null);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Import Contacts</DialogTitle>
          <DialogDescription>
            Upload a CSV file to import contacts. Columns: name (or firstName/lastName),
            email, phone, company, role (client, subcontractor, vendor, designer), trade.
            Contacts whose email already exists are skipped, not duplicated.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="file">Select CSV File</Label>
            <Input
              id="file"
              type="file"
              accept=".csv,text/csv"
              onChange={handleFileChange}
            />
          </div>

          {selectedFile && (
            <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
              <div className="flex items-center space-x-2">
                <Upload className="h-4 w-4 text-gray-600" />
                <span className="text-sm font-medium">{selectedFile.name}</span>
                <span className="text-xs text-gray-500">
                  ({Math.round(selectedFile.size / 1024)}KB)
                </span>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSelectedFile(null)}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          )}

          {result && (
            <div className="p-3 bg-gray-50 rounded-lg text-sm space-y-1" role="status">
              <p>
                Imported {result.created} contact{result.created === 1 ? '' : 's'}
                {result.skippedDuplicates > 0
                  ? `, skipped ${result.skippedDuplicates} duplicate${result.skippedDuplicates === 1 ? '' : 's'}`
                  : ''}
                .
              </p>
              {result.errors.length > 0 && (
                <ul className="text-red-600 text-xs space-y-0.5 max-h-32 overflow-y-auto">
                  {result.errors.map((e, i) => (
                    <li key={i}>Line {e.line}: {e.error}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="flex justify-end space-x-2">
            <Button variant="outline" onClick={handleClose}>
              {result ? 'Done' : 'Cancel'}
            </Button>
            <Button
              onClick={handleImport}
              disabled={!selectedFile || isUploading}
            >
              {isUploading ? 'Importing...' : 'Import'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
