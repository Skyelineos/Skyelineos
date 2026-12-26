import { useEffect, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useBranding, type Branding } from '@/contexts/BrandingContext';
import { useToast } from '@/hooks/use-toast';
import { CheckCircle2, Palette } from 'lucide-react';

const fields: Array<[keyof Branding, string, string]> = [
  ['companyName','Company name','Acme Custom Homes'], ['tagline','Tagline','Built around your family'],
  ['contactEmail','Client contact email','hello@acmehomes.com'], ['contactPhone','Client contact phone','(555) 555-5555'],
  ['website','Website','https://acmehomes.com'], ['address','Business address','123 Main St, City, ST'],
];
export function BuilderSetupSettings() {
  const { branding, logoUrl, saveBranding, isLoading } = useBranding();
  const { toast } = useToast();
  const [form, setForm] = useState<Partial<Branding>>({});
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (branding) setForm(branding); }, [branding]);
  const set = (k: keyof Branding, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const save = async (finish: boolean) => {
    setSaving(true);
    try {
      const { companyName, tagline, primaryColor, secondaryColor, accentColor, contactEmail, contactPhone, website, address, clientWelcome } = form;
      await saveBranding({ companyName, tagline, contactEmail, contactPhone, website, address, clientWelcome,
        ...(primaryColor ? { primaryColor } : {}), ...(secondaryColor ? { secondaryColor } : {}),
        ...(accentColor ? { accentColor } : {}), setupComplete: finish || !!form.setupComplete });
      toast({ title: finish ? 'Setup complete' : 'Branding saved', description: 'Saved to your company login. Clients and subs in your company see this brand.' });
    } catch (e: any) { toast({ title: 'Save failed', description: e.message, variant: 'destructive' }); }
    finally { setSaving(false); }
  };
  if (isLoading) return <Card><CardContent className="p-6">Loading your company setup…</CardContent></Card>;
  return <Card className="bg-gray-50"><CardHeader>
    <CardTitle className="flex items-center gap-2"><Palette className="h-5 w-5"/>Builder setup</CardTitle>
    <CardDescription>Your logo, colors, and client-facing details — stored under your company login, separate from every other builder.</CardDescription>
  </CardHeader><CardContent className="space-y-6">
    {form.setupComplete && <p className="flex gap-2 text-sm text-green-700"><CheckCircle2 className="h-4 w-4"/>Setup complete. You can change branding any time.</p>}
    <div className="grid gap-4 md:grid-cols-2">
      {fields.map(([k,label,ph]) => <div key={k} className="space-y-2"><Label htmlFor={`setup-${k}`}>{label}</Label>
        <Input id={`setup-${k}`} value={String(form[k] || '')} placeholder={ph} onChange={(e)=>set(k,e.target.value)}/></div>)}
    </div>
    <div className="grid gap-4 sm:grid-cols-3">
      {([['primaryColor','Primary'],['secondaryColor','Secondary'],['accentColor','Accent']] as const).map(([k,label]) =>
        <div key={k} className="space-y-2"><Label htmlFor={`setup-${k}`}>{label} color</Label>
          <div className="flex gap-2"><input id={`setup-${k}`} type="color" className="h-10 w-14 rounded border bg-white p-1"
            value={String(form[k] || '#C9A96E')} onChange={(e)=>set(k,e.target.value)}/>
          <Input value={String(form[k] || '')} onChange={(e)=>set(k,e.target.value)} aria-label={`${label} hex`}/></div></div>)}
    </div>
    <div className="space-y-2"><Label htmlFor="setup-welcome">Client welcome message</Label>
      <textarea id="setup-welcome" className="min-h-24 w-full rounded-md border bg-white p-3" maxLength={600}
        value={form.clientWelcome || ''} onChange={(e)=>set('clientWelcome',e.target.value)}
        placeholder="Welcome to your project portal. Here you can follow progress, selections, and payments."/></div>
    <div className="overflow-hidden rounded-xl border bg-white" aria-label="Client portal preview">
      <div className="flex items-center gap-3 p-4" style={{background:form.primaryColor||'#C9A96E'}}>
        {logoUrl ? <img src={logoUrl} alt="" className="h-10 max-w-32 rounded bg-white object-contain p-1"/> : null}
        <div className="text-white"><p className="font-semibold">{form.companyName || 'Your Company'}</p><p className="text-sm opacity-90">{form.tagline}</p></div>
      </div><div className="p-4"><p className="font-medium">Client portal preview</p>
      <p className="text-sm text-gray-600">{form.clientWelcome || 'Your welcome message will appear here.'}</p>
      <p className="mt-2 text-sm" style={{color:form.secondaryColor}}>{form.contactEmail} {form.contactPhone}</p></div>
    </div>
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" disabled={saving} onClick={()=>save(false)}>Save branding</Button>
      <Button disabled={saving || !form.companyName?.trim()} onClick={()=>save(true)}>Finish setup</Button>
    </div>
  </CardContent></Card>;
}
