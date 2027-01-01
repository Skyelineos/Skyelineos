import { useRoute } from 'wouter';
import { ProjectLayout } from '@/components/layout/ProjectLayout';
import BudgetTab from '@/components/budget/BudgetTab';
import { useOptimizedProject } from '@/hooks/useOptimizedProjects';
import { ProjectDetailSkeleton } from '@/components/projects/ProjectSkeleton';
import { TradeDrawsPanel } from '@/components/draws/TradeDrawsPanel';
import { TradeProgressPanel } from '@/components/tradeProgress/TradeProgressPanel';
import DrawSchedulePanel from '@/components/expenses/DrawSchedulePanel';
import InternalBudgetBaselinePanel from '@/components/budget/InternalBudgetBaselinePanel';

export default function ProjectBudget() {
  const [, params] = useRoute('/projects/:id/budget');
  const projectId = params?.id;

  const { project: transformedProject, isLoading, error } = useOptimizedProject(projectId);

  if (isLoading) {
    return (
      <ProjectLayout projectId={projectId!} projectName="Loading...">
        <div className="p-3 sm:p-6 min-w-0 max-w-full overflow-x-clip">
          <ProjectDetailSkeleton />
        </div>
      </ProjectLayout>
    );
  }

  if (error || !transformedProject) {
    return (
      <ProjectLayout projectId={projectId!} projectName="Project Not Found">
        <div className="p-3 sm:p-6 min-w-0 max-w-full overflow-x-clip">
          <div className="text-center">
            <h2 className="text-2xl font-bold text-red-600 mb-2">Project Not Found</h2>
            <p className="text-gray-600 mb-4">
              The project you're looking for doesn't exist or may have been deleted.
            </p>
          </div>
        </div>
      </ProjectLayout>
    );
  }

  return (
    <ProjectLayout projectId={projectId!} projectName={transformedProject.name}>
      <div className="p-6 space-y-6">
        {/* Bi-monthly draw schedule — expenses + invoices rolled up twice a month */}
        <DrawSchedulePanel projectId={projectId!} projectName={transformedProject.name} />
        {/* Internal Budget Baseline — staff-only placeholder slots,
            never billable / never a client allowance (GC/admin edit,
            PM see-not-edit, everyone else sees nothing) */}
        <InternalBudgetBaselinePanel projectId={projectId!} />
        {/* Budget snapshot + per-trade draws (new — driven by signed contract budget) */}
        <TradeProgressPanel projectId={projectId!} />
        <TradeDrawsPanel projectId={projectId!} />
        {/* Legacy BudgetTab kept for backward compatibility with existing data */}
        <BudgetTab projectId={projectId!} />
      </div>
    </ProjectLayout>
  );
}