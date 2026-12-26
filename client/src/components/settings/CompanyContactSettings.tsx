// Settings → Company: writer for settings/companyInfo, the doc
// SubTodayFeed reads for "Who you're reporting to". Before wave31
// nothing wrote it, so subs always saw the empty state. Rules already
// allow GC/admin write + active-signed-in read on settings/{id};
// PMs can open Settings, so the form is disabled for them.

import { useEffect, useState } from 'react';
import { settingsDocId } from '../../lib/settingsDoc';
import { doc, onSnapshot, setDoc, serverTimestamp } from 'firebase/firestore';
import { db, auth } from '@/lib/firebase';
import { useAuth } from '@/hooks/use-auth';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import { Phone } from 'lucide-react';
import {
  EMPTY_COMPANY_CONTACT,
  companyContactFromDoc,
  companyContactPayload,
  validateCompanyContact,
  type CompanyContact,
} from '@/lib/companyContact';

export function CompanyContactSettings() {
  const { toast } = useToast();
  const { user } = useAuth();
  const canEdit = user?.role === 'admin' || user?.role === 'gc';
  const [contact, setContact] = useState<CompanyContact>({ ...EMPTY_COMPANY_CONTACT });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    const unsub = onSnapshot(doc(db, 'settings', settingsDocId('companyInfo')), (snap) => {
      if (!dirty) setContact(companyContactFromDoc(snap.data()));
      setLoading(false);
    }, () => setLoading(false));
    return () => unsub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const set = (key: keyof CompanyContact) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setContact(c => ({ ...c, [key]: e.target.value }));
    setDirty(true);
  };

  const errors = validateCompanyContact(contact);

  const save = async () => {
    if (errors.length) return;
    setSaving(true);
    try {
      await setDoc(doc(db, 'settings', settingsDocId('companyInfo')), {
        ...companyContactPayload(contact),
        updatedAt: serverTimestamp(),
        updatedBy: auth.currentUser?.uid || null,
      }, { merge: true });
      setDirty(false);
      toast({ title: 'Company contact saved', description: 'Subs now see this in their portal.' });
    } catch (e: any) {
      toast({ title: 'Save failed', description: e?.message || '', variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="bg-gray-50">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Phone className="h-5 w-5" style={{ color: '#C9A96E' }} />
          Company Contact
        </CardTitle>
        <CardDescription>
          Shown to subcontractors as “Who you're reporting to” in their portal.
          Leave a field blank to hide it.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div className="text-sm text-gray-400">Loading…</div>
        ) : (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="gc-name">Contact name</Label>
              <Input id="gc-name" value={contact.gcName} onChange={set('gcName')}
                placeholder="Skyeline Homes" disabled={!canEdit} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="gc-phone">Phone</Label>
                <Input id="gc-phone" type="tel" value={contact.gcPhone} onChange={set('gcPhone')}
                  placeholder="(555) 555-0100" disabled={!canEdit} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="gc-email">Email</Label>
                <Input id="gc-email" type="email" value={contact.gcEmail} onChange={set('gcEmail')}
                  placeholder="office@company.com" disabled={!canEdit} />
              </div>
            </div>
            {!canEdit && (
              <p className="text-xs text-gray-500">Only an admin or GC can change company contact info.</p>
            )}
            {dirty && errors.map(err => (
              <p key={err} className="text-sm text-red-600">{err}</p>
            ))}
            <Button onClick={save} disabled={!canEdit || saving || !dirty || errors.length > 0}
              style={{ backgroundColor: '#C9A96E', color: '#141414' }}>
              {saving ? 'Saving…' : 'Save contact'}
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}
