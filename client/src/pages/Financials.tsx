import { useRoute } from 'wouter';

import FinancialsLayout from '@/components/layout/FinancialsLayout';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ClientPaymentsTab } from '@/components/accounting/ClientPaymentsTab';
import { SubcontractorPaymentsTab } from '@/components/accounting/SubcontractorPaymentsTab';
import { CashPositionTab } from '@/components/accounting/CashPositionTab';
import { PerProjectAccountingTab } from '@/components/accounting/PerProjectAccountingTab';
import { CostLedgerPanel } from '@/components/accounting/CostLedgerPanel';
import EnhancedFinancialDashboard from '@/components/financial/EnhancedFinancialDashboard';
import CashWipCard from '@/components/financial/CashWipCard';
import CashflowForecastCard from '@/components/financial/CashflowForecastCard';
import { QbExportCard } from '@/components/financial/QbExportCard';
import { QboConnectionCard } from '@/components/settings/QboConnectionCard';
import { ProjectFinanceAgent } from '@/components/finance/ProjectFinanceAgent';

// Only tabs backed by real records are shown. Budget Analysis, Invoices,
// Purchase Orders, and Reports were removed Dec 16, 2026: they called
// endpoints that do not exist, showed invented forecast numbers, or were
// "coming soon" placeholders. Old links to those tabs land on Overview.
export default function Financials() {
  const [, params] = useRoute('/financials/:tab?');
  const currentTab = params?.tab || '';

  const shell = (title: string, subtitle: string, body: React.ReactNode) => (
    <div className="p-4 sm:p-6 space-y-6 max-w-full overflow-x-hidden">
      <div className="flex flex-col gap-2">
        <h1 className="font-heading text-2xl sm:text-3xl font-semibold text-brand-black tracking-tight">{title}</h1>
        <p className="text-sm text-muted-foreground">{subtitle}</p>
      </div>
      {body}
    </div>
  );

  let content: React.ReactNode;
  switch (currentTab) {
    case 'project-agent':
      content = <ProjectFinanceAgent />;
      break;
    case 'cash-flow':
      content = shell(
        'Cash Position',
        'Collected vs paid from records in SkyelineOS — no bank feed, no forecast',
        <CashPositionTab />,
      );
      break;
    case 'payments':
      content = shell(
        'Payments',
        'Client payments received and subcontractor payments made',
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div>
            <h2 className="text-xl font-semibold mb-4">Client Payments</h2>
            <ClientPaymentsTab />
          </div>
          <div>
            <h2 className="text-xl font-semibold mb-4">Subcontractor Payments</h2>
            <SubcontractorPaymentsTab />
          </div>
        </div>,
      );
      break;
    case 'cost-tracking':
      content = shell(
        'Cost Tracking',
        'Per-project accounting from recorded payments, invoices, and POs',
        <div className="space-y-6">
          <CostLedgerPanel />
          <PerProjectAccountingTab />
        </div>,
      );
      break;
    case 'settings':
      content = shell(
        'Financial Settings',
        'Connect accounting tools and configure financial preferences',
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-500 mb-3">Integrations</h2>
          <QboConnectionCard />
        </div>,
      );
      break;
    case '':
    default:
      content = shell(
        'Financial Overview',
        'Sums of records already in SkyelineOS — unknowns are shown as unknown, never as zero',
        <div className="space-y-6">
          <EnhancedFinancialDashboard />
          <CashWipCard />
          <CashflowForecastCard />
          <QbExportCard />
        </div>,
      );
      break;
  }

  return <FinancialsLayout>{content}</FinancialsLayout>;
}
