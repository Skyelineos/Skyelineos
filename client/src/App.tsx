import { Switch, Route, Redirect } from 'wouter';
import { queryClient } from './lib/queryClient';
import { QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from '@/components/ui/toaster';
import { useAuth } from '@/auth/AuthContext';
import { ThemeProvider } from '@/contexts/ThemeContext';
import { UserPreferencesProvider } from '@/contexts/UserPreferencesContext';
import { AdminViewProvider } from '@/contexts/AdminViewContext';
import { ConfirmProvider } from '@/hooks/use-confirm';
import { BrandingProvider } from '@/contexts/BrandingContext';
// Firebase sign-in page imported below
import { NotificationCenter } from '@/components/notifications/NotificationCenter';
import { PushNotificationPrompt } from '@/components/notifications/PushNotificationPrompt';
import { QuickExpenseFAB } from '@/components/expenses/QuickExpenseFAB';
import { FeedbackButton } from '@/components/FeedbackButton';
import OnboardingTour from '@/components/OnboardingTour';
import { EnvironmentBanner } from '@/components/layout/EnvironmentBanner';
import ProtectedRoute from '@/auth/ProtectedRoute';
import { RoleGuard } from '@/components/auth/RoleGuard';
import { RoleBasedRedirect } from '@/components/auth/RoleBasedRedirect';
import { NavigationHandler } from '@/components/navigation/NavigationHandler';
import { MinimalSpinner } from '@/components/layout/MinimalSpinner';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { AppErrorBoundary } from '@/components/common/AppErrorBoundary';
import { PageLoader } from '@/components/common/PageLoader';
import { useState, Suspense, useEffect, lazy } from 'react';
import { usePerformanceOptimizations } from '@/hooks/usePerformanceOptimizations';

// Lazy imports for optimal bundle splitting
const Dashboard = lazy(() => import('@/pages/Dashboard'));
const Projects = lazy(() => import('@/pages/Projects'));
const ProjectDetail = lazy(() => import('@/pages/ProjectDetail'));
const ProjectOverview = lazy(() => import('@/pages/ProjectOverview'));
const ProjectDesigner = lazy(() => import('@/pages/ProjectDesigner'));
const ProjectSetup = lazy(() => import('@/pages/ProjectSetup'));
const Onboarding = lazy(() => import('@/pages/Onboarding'));
const ProjectEstimates = lazy(() => import('@/pages/ProjectEstimates'));
const ProjectBids = lazy(() => import('@/pages/ProjectBids'));
const ProjectSchedule = lazy(() => import('@/pages/ProjectSchedule'));
const ProjectBudget = lazy(() => import('@/pages/ProjectBudget'));
const ProjectDocuments = lazy(() => import('@/pages/ProjectDocuments'));
const ProjectPhotos = lazy(() => import('@/pages/ProjectPhotos'));
const Schedule = lazy(() => import('@/pages/Schedule'));
const GlobalSchedule = lazy(() => import('@/pages/GlobalSchedule'));
const Financials = lazy(() => import('@/pages/Financials'));
const Messages = lazy(() => import('@/pages/Messages'));
const Notifications = lazy(() => import('@/pages/Notifications'));
const CommunicationCenter = lazy(() => import('@/pages/CommunicationCenter'));
const Settings = lazy(() => import('@/pages/Settings'));
const Contacts = lazy(() => import('@/pages/Contacts'));
const Contracts = lazy(() => import('@/pages/Contracts'));
const AdminPortal = lazy(() => import('@/pages/AdminPortal'));
const SkyelineClientPortal = lazy(() => import('@/pages/SkyelineClientPortal'));
const SubcontractorPortal = lazy(() => import('@/pages/SubcontractorPortal'));
const DesignerPortal = lazy(() => import('@/pages/DesignerPortal'));
const SignIn = lazy(() => import('@/pages/SignIn'));
const BidRespond = lazy(() => import('@/pages/BidRespond'));
const TradeProgressSubmit = lazy(() => import('@/pages/TradeProgressSubmit'));
const AdminLinkQueue = lazy(() => import('@/pages/AdminLinkQueue'));
const NotFound = lazy(() => import('@/pages/not-found'));
const NotAuthorized = lazy(() => import('@/pages/NotAuthorized'));
const Unauthorized = lazy(() => import('@/pages/Unauthorized'));
const AuthTestPage = lazy(() => import('@/tests/AuthTestPage'));
const QuickAuthTests = lazy(() => import('@/tests/QuickAuthTests'));
const Sales = lazy(() => import('@/pages/Sales'));
const Marketing = lazy(() => import('@/pages/Marketing'));
const EstimateBuilder = lazy(() => import('@/pages/EstimateBuilder'));
const UserManagement = lazy(() => import('@/pages/UserManagement'));
const HiringHR = lazy(() => import('@/pages/HiringHR'));
const ProjectDesign = lazy(() => import('@/pages/ProjectDesign'));
const ProjectTakeoff = lazy(() => import('@/pages/ProjectTakeoff'));
// MVP AUDIT (2026-07-04): moved to future-features/pages/. Non-MVP for a
// custom-home builder. Re-enable by moving back and un-commenting the routes.
// const Subscriptions = lazy(() => import('@/pages/Subscriptions'));
// const ApiStorage = lazy(() => import('@/pages/ApiStorage'));
// const StyleLibraryAdmin = lazy(() => import('@/pages/StyleLibraryAdmin'));
const LearnMore = lazy(() => import('@/pages/LearnMore'));
// const Giveaway = lazy(() => import('@/pages/Giveaway'));
const GuestFeedback = lazy(() => import('@/pages/GuestFeedback'));
const SmsPrivacy = lazy(() => import('@/pages/SmsPrivacy'));
const SmsTerms = lazy(() => import('@/pages/SmsTerms'));
const Bills = lazy(() => import('@/pages/Bills'));
const AccountsPayable = lazy(() => import('@/pages/AccountsPayable'));
const InvoiceReviewQueue = lazy(() => import('@/pages/InvoiceReviewQueue'));
const ProposalSign = lazy(() => import('@/pages/ProposalSign'));
// MVP AUDIT: moved to future-features/pages/ContentStudio.tsx
// const ContentStudio = lazy(() => import('@/pages/ContentStudio'));
const SiteLog = lazy(() => import('@/pages/SiteLog'));
const Tasks = lazy(() => import('@/pages/Tasks'));
const DailyDigest = lazy(() => import('@/pages/DailyDigest'));
const ChangeOrders = lazy(() => import('@/pages/ChangeOrders'));
const Timesheet = lazy(() => import('@/pages/Timesheet'));
const Safety = lazy(() => import('@/pages/Safety'));
const GlobalDocuments = lazy(() => import('@/pages/GlobalDocuments'));
const Catalogs = lazy(() => import('@/pages/Catalogs'));
const CostCodes = lazy(() => import('@/pages/CostCodes'));
const LearnedRates = lazy(() => import('@/pages/LearnedRates'));
const Reports = lazy(() => import('@/pages/Reports'));
const Expenses = lazy(() => import('@/pages/Expenses'));
const CommsLog = lazy(() => import('@/pages/CommsLog'));
// MVP AUDIT: moved to future-features/pages/
// const DesignBoard = lazy(() => import('@/pages/DesignBoard'));
const Templates = lazy(() => import('@/pages/Templates'));
// const Playbook = lazy(() => import('@/pages/Playbook'));
// const SocialMedia = lazy(() => import('@/pages/SocialMedia'));
// const Automations = lazy(() => import('@/pages/Automations'));
const MasterTaskLibrary = lazy(() => import('@/pages/MasterTaskLibrary'));
const TaskListLibrary = lazy(() => import('@/pages/TaskListLibrary'));
const ProjectBuildPlan = lazy(() => import('@/pages/ProjectBuildPlan'));
const ProjectCloseout = lazy(() => import('@/pages/ProjectCloseout'));
const ImportCenter = lazy(() => import('@/pages/ImportCenter'));
const ProjectTasks = lazy(() => import('@/pages/ProjectTasks'));
const ProjectChangeOrders = lazy(() => import('@/pages/ProjectChangeOrders'));
const ProjectRFIs = lazy(() => import('@/pages/ProjectRFIs'));
const ProjectCommunications = lazy(
  () => import('@/pages/ProjectCommunications')
);
const ProjectSiteLog = lazy(() => import('@/pages/ProjectSiteLog'));
const ProjectBills = lazy(() => import('@/pages/ProjectBills'));
const ProjectWalkthroughs = lazy(() => import('@/pages/ProjectWalkthroughs'));
const ProjectMoveInBinder = lazy(() => import('@/pages/ProjectMoveInBinder'));
const Tools = lazy(() => import('@/pages/Tools'));
const LumberTakeoff = lazy(() => import('@/pages/LumberTakeoff'));
const BidCompareTool = lazy(() => import('@/pages/BidCompareTool'));
const ToolCalculator = lazy(() => import('@/pages/ToolCalculator'));
// MVP AUDIT: moved to future-features/pages/
// const IngestionLab = lazy(() => import('@/pages/IngestionLab'));
// const AiInbox = lazy(() => import('@/pages/AiInbox'));

function Router() {
  // Initialize performance optimizations for faster loading
  usePerformanceOptimizations();

  return (
    <Switch>
      <Route path="/">
        <ProtectedRoute>
          <RoleBasedRedirect />
        </ProtectedRoute>
      </Route>

      <Route path="/sign-in">
        <Suspense fallback={<MinimalSpinner title="Loading Sign In" />}>
          <SignIn />
        </Suspense>
      </Route>

      {/* Public magic-link bid response landing — no auth wrapper.
          BidRespond manages its own signed-in / not-signed-in / verified states. */}
      <Route path="/bid/respond/:token">
        <Suspense fallback={<MinimalSpinner title="Loading bid request" />}>
          <BidRespond />
        </Suspense>
      </Route>

      {/* Public proposal e-sign — no auth wrapper; the single-use token
          is the auth (GET/POST /api/proposals/sign/:token). /sign/:token
          is an alias for links issued before the canonical path. */}
      <Route path="/progress/:token">
        <Suspense fallback={<MinimalSpinner title="Loading progress update" />}>
          <TradeProgressSubmit />
        </Suspense>
      </Route>
      <Route path="/proposals/sign/:token">
        <Suspense fallback={<MinimalSpinner title="Loading proposal" />}>
          <ProposalSign />
        </Suspense>
      </Route>
      <Route path="/sign/:token">
        <Suspense fallback={<MinimalSpinner title="Loading proposal" />}>
          <ProposalSign />
        </Suspense>
      </Route>

      {/* Public lead-capture form — no auth. Behind the model-home QR sign.
          Submissions hit /api/leads/public-intake → land in Sales/CRM. */}
      <Route path="/learn-more">
        <Suspense fallback={<MinimalSpinner title="Loading" />}>
          <LearnMore />
        </Suspense>
      </Route>

      {/* Public SMS Privacy Policy + Terms — no auth. Linked from the Twilio
          A2P 10DLC campaign registration; carriers fetch these URLs to verify
          the required SMS disclosures. */}
      {/* Public guest feedback form — no auth required */}
      <Route path="/feedback">
        <Suspense fallback={<MinimalSpinner title="Loading" />}>
          <GuestFeedback />
        </Suspense>
      </Route>

      <Route path="/sms-privacy">
        <Suspense fallback={<MinimalSpinner title="Loading" />}>
          <SmsPrivacy />
        </Suspense>
      </Route>

      <Route path="/sms-terms">
        <Suspense fallback={<MinimalSpinner title="Loading" />}>
          <SmsTerms />
        </Suspense>
      </Route>

      {/* MVP AUDIT: Giveaway page moved to future-features/. */}
      {/*
      <Route path="/giveaway">
        <Suspense fallback={<MinimalSpinner title="Loading" />}>
          <Giveaway />
        </Suspense>
      </Route>
      */}

      {/* Staff link review queue — sub-to-contact link resolution. D-012-h. */}
      <Route path="/admin/link-queue">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading link queue" />}>
              <AdminLinkQueue />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/dashboard">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Dashboard" />}>
              <Dashboard />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Projects" />}>
              <Projects />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* Project Setup Wizard — guided multi-step project creation. The
          plain `/projects/setup` route starts a fresh draft; the
          `:draftId` variant resumes an in-progress draft. */}
      <Route path="/projects/setup">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Project Setup" />}
            >
              <ProjectSetup />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>
      <Route path="/projects/setup/:draftId">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Project Setup" />}
            >
              <ProjectSetup />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* Onboarding v1 — staff-only setup checklist (admin/gc, mirrors
          isGCOnly() in firestore.rules). Not multi-tenancy. */}
      <Route path="/onboarding">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Onboarding" />}>
              <Onboarding />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Project" />}>
              <ProjectDetail />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/overview">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Overview" />}>
              <ErrorBoundary>
                <ProjectOverview />
              </ErrorBoundary>
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/estimates">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Estimates" />}>
              <ProjectEstimates />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/takeoff">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager', 'designer']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Takeoff" />}>
              <ProjectTakeoff />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/designer">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={[
              'admin',
              'gc',
              'projectManager',
              'designer',
              'client',
            ]}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Designer Portal" />}
            >
              <ErrorBoundary>
                <ProjectDesigner />
              </ErrorBoundary>
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/tools">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Tools" />}>
              <Tools />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/tools/bid-compare">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Bid Leveling" />}>
              <BidCompareTool />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>
      <Route path="/tools/concrete">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Concrete Calculator" />}
            >
              <ToolCalculator mode="concrete" />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/tools/tile">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Tile Calculator" />}
            >
              <ToolCalculator mode="tile" />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/tools/millwork">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Millwork Takeoff" />}
            >
              <ToolCalculator mode="millwork" />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/tools/lumber">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Lumber Takeoff" />}
            >
              <LumberTakeoff />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/tools/lumber/:projectId">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Lumber Takeoff" />}
            >
              <LumberTakeoff />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/tools/lumber/:projectId/:takeoffId">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Lumber Takeoff" />}
            >
              <LumberTakeoff />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* MVP AUDIT (2026-07-04): admin/marketing routes moved to future-features/.
          Restore by un-comment + moving page files back.
      <Route path="/subscriptions"> ... <Subscriptions /> ... </Route>
      <Route path="/api-storage"> ... <ApiStorage /> ... </Route>
      <Route path="/admin/ingestion-lab"> ... <IngestionLab /> ... </Route>
      <Route path="/admin/ai-inbox"> ... <AiInbox /> ... </Route>
      <Route path="/admin/style-library"> ... <StyleLibraryAdmin /> ... </Route>
      */}

      <Route path="/master-tasks">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin']} showNotAuthorized>
            <Suspense
              fallback={<MinimalSpinner title="Loading Master Task Library" />}
            >
              <MasterTaskLibrary />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/task-library">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin']} showNotAuthorized>
            <Suspense
              fallback={<MinimalSpinner title="Loading Task List Library" />}
            >
              <TaskListLibrary />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/bills">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Bills" />}>
              <Bills />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/ap">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Accounts Payable" />}>
              <AccountsPayable />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* AI invoice review queue — approve/reject/edit before anything
          becomes a payable. Admin/GC only, matching the API. */}
      <Route path="/ap/review-queue">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Invoice Review" />}>
              <InvoiceReviewQueue />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/expenses">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Expenses" />}>
              <Expenses />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* MVP AUDIT: Content Studio moved to future-features/.
      <Route path="/content-studio"> ... <ContentStudio /> ... </Route>
      */}

      <Route path="/projects/:id/bids">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Bids" />}>
              <ProjectBids />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/schedule">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Schedule" />}>
              <ProjectSchedule />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/budget">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Budget" />}>
              <ProjectBudget />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/documents">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Documents" />}>
              <ProjectDocuments />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/photos">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Photos" />}>
              <ProjectPhotos />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/design">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Design Snapshot" />}
            >
              <ProjectDesign />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/tasks">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Tasks" />}>
              <ProjectTasks />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/build-plan">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Build Plan" />}>
              <ProjectBuildPlan />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/closeout">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Closeout" />}>
              <ProjectCloseout />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/change-orders">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Change Orders" />}
            >
              <ProjectChangeOrders />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/rfis">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager', 'designer']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading RFIs" />}>
              <ProjectRFIs />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/communications">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Communication" />}
            >
              <ProjectCommunications />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/site-log">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Site Log" />}>
              <ProjectSiteLog />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/bills">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Bills" />}>
              <ProjectBills />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/walkthroughs">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Walkthroughs" />}
            >
              <ProjectWalkthroughs />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/projects/:id/move-in-binder">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Move-in Binder" />}
            >
              <ProjectMoveInBinder />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/schedule">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Schedule" />}>
              <Schedule />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/global-schedule">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Global Schedule" />}
            >
              <GlobalSchedule />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* Retired wave22: legacy timeline was fake (NaN project, dead
          endpoints). Canonical schedule is /schedule + project gantt. */}
      <Route path="/timeline">
        <Redirect to="/schedule" />
      </Route>

      <Route path="/financials/:tab?">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Financials" />}>
              <Financials />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/estimates">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Estimates" />}>
              <EstimateBuilder />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/hiring">
        <ProtectedRoute><RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
          <Suspense fallback={<MinimalSpinner title="Loading Hiring" />}><HiringHR /></Suspense>
        </RoleGuard></ProtectedRoute>
      </Route>
      <Route path="/users">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Users" />}>
              <UserManagement />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/messages">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={[
              'admin',
              'gc',
              'projectManager',
              'designer',
              'subcontractor',
              'client',
            ]}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Messages" />}>
              <Messages />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* Own notification inbox. ProjectActivityFeed's "All
          notifications" button has always pointed here; the route
          itself was missing and fell through to the catch-all. */}
      <Route path="/notifications">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={[
              'admin',
              'gc',
              'projectManager',
              'designer',
              'subcontractor',
              'client',
            ]}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Notifications" />}>
              <Notifications />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/communications">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Communication Center" />}
            >
              <CommunicationCenter />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/settings">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Settings" />}>
              <ErrorBoundary>
                <Settings />
              </ErrorBoundary>
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/contacts">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Contacts" />}>
              <Contacts />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/contracts">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Contracts" />}>
              <Contracts />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/admin-portal">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin']} showNotAuthorized>
            <Suspense
              fallback={<MinimalSpinner title="Loading Admin Portal" />}
            >
              <AdminPortal />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/client-portal">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'client']} showNotAuthorized>
            <Suspense
              fallback={<MinimalSpinner title="Loading Client Portal" />}
            >
              <SkyelineClientPortal />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>
      {/* Explicit single-segment tab route — guaranteed to match the emailed
          CTA shape '/client-portal/estimates' on wouter 3.x. The portal's
          internal currentTab derivation reads urlParts[2] regardless of how
          the route matched, so '/client-portal/<anything>' renders the
          correct tab inside SkyelineClientPortal. */}
      <Route path="/client-portal/:tab">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'client']} showNotAuthorized>
            <Suspense
              fallback={<MinimalSpinner title="Loading Client Portal" />}
            >
              <SkyelineClientPortal />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>
      <Route path="/client-portal/:tab*">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'client']} showNotAuthorized>
            <Suspense
              fallback={<MinimalSpinner title="Loading Client Portal" />}
            >
              <SkyelineClientPortal />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/subcontractor-portal">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'sub', 'subcontractor']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Subcontractor Portal" />}
            >
              <SubcontractorPortal />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>
      <Route path="/subcontractor-portal/:tab*">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'sub', 'subcontractor']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Subcontractor Portal" />}
            >
              <SubcontractorPortal />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* Bare /designer-portal — mirrors the explicit bare routes used
          by /client-portal and /subcontractor-portal. Without this, wouter's
          `:tab*` doesn't match the empty path and "My Projects" 404s. */}
      <Route path="/designer-portal">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'designer']} showNotAuthorized>
            <Suspense
              fallback={<MinimalSpinner title="Loading Designer Portal" />}
            >
              <DesignerPortal />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>
      <Route path="/designer-portal/:tab*">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'designer']} showNotAuthorized>
            <Suspense
              fallback={<MinimalSpinner title="Loading Designer Portal" />}
            >
              <DesignerPortal />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* Legacy portal login called dead /api/portal-login; real auth is /sign-in */}
      <Route path="/portal-login">
        <Redirect to="/sign-in" />
      </Route>

      {import.meta.env.DEV && (
        <Route path="/auth-test">
          <Suspense fallback={<MinimalSpinner title="Loading Auth Tests" />}>
            <AuthTestPage />
          </Suspense>
        </Route>
      )}

      {import.meta.env.DEV && (
        <Route path="/quick-tests">
          <Suspense fallback={<MinimalSpinner title="Loading Quick Tests" />}>
            <QuickAuthTests />
          </Suspense>
        </Route>
      )}

      <Route path="/unauthorized">
        <Suspense fallback={<MinimalSpinner title="Loading" />}>
          <Unauthorized />
        </Suspense>
      </Route>

      <Route path="/not-authorized">
        <Suspense fallback={<MinimalSpinner title="Loading" />}>
          <NotAuthorized />
        </Suspense>
      </Route>

      <Route path="/sales">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Sales" />}>
              <Sales />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* In-app marketing v1: staff-only planning (campaigns, content
          calendar, post drafts). Admin/GC only to match firestore.rules
          isGCOnly() on marketingCampaigns/marketingContent — PM excluded. */}
      <Route path="/marketing">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Marketing" />}>
              <Marketing />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/site-log">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Site Log" />}>
              <SiteLog />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/tasks">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Tasks" />}>
              <Tasks />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/daily">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Daily Digest" />}
            >
              <DailyDigest />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/change-orders">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense
              fallback={<MinimalSpinner title="Loading Change Orders" />}
            >
              <ChangeOrders />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/documents">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={[
              'admin',
              'gc',
              'projectManager',
              'designer',
              'subcontractor',
              'client',
            ]}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Documents" />}>
              <GlobalDocuments />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/timesheet">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Timesheet" />}>
              <Timesheet />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/safety">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Safety" />}>
              <Safety />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/catalogs">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager', 'designer']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Catalogs" />}>
              <Catalogs />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/cost-codes">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Cost Codes" />}>
              <CostCodes />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* Learned rates — price book from awarded/manual bids, human-approved
          only. Staff-only admin/gc (PM excluded, mirrors firestore.rules
          learnedRates isGCOnly). */}
      <Route path="/learned-rates">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Learned Rates" />}>
              <LearnedRates />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* /finance redirects to canonical /financials — old duplicate page. */}
      <Route path="/finance">
        <Redirect to="/financials" />
      </Route>

      <Route path="/reports">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Reports" />}>
              <Reports />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route path="/comms-log">
        <ProtectedRoute>
          <RoleGuard
            allowedRoles={['admin', 'gc', 'projectManager']}
            showNotAuthorized
          >
            <Suspense fallback={<MinimalSpinner title="Loading Comms Log" />}>
              <CommsLog />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* MVP AUDIT: Design Board moved to future-features/.
      <Route path="/design-board"> ... <DesignBoard /> ... </Route>
      */}

      <Route path="/templates">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense fallback={<MinimalSpinner title="Loading Templates" />}>
              <Templates />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      {/* MVP AUDIT (2026-07-04): moved to future-features/.
      <Route path="/social-media"> ... <SocialMedia /> ... </Route>
      <Route path="/automations"> ... <Automations /> ... </Route>
      <Route path="/playbook"> ... <Playbook /> ... </Route>
      */}

      <Route path="/import-center">
        <ProtectedRoute>
          <RoleGuard allowedRoles={['admin', 'gc']} showNotAuthorized>
            <Suspense
              fallback={<MinimalSpinner title="Loading Import Center" />}
            >
              <ImportCenter />
            </Suspense>
          </RoleGuard>
        </ProtectedRoute>
      </Route>

      <Route>
        <Suspense fallback={<MinimalSpinner title="Loading" />}>
          <NotFound />
        </Suspense>
      </Route>
    </Switch>
  );
}

function AppContent() {
  const { loading } = useAuth();

  // Top-level boot gate: the whole app waits here until Firebase auth resolves.
  // This gate sits ABOVE the Router, so ProtectedRoute's own 8s stuck-escape is
  // never reached while we're here. Mirror that pattern so a hung auth/profile
  // load can't pin users on the bare "Loading......" spinner forever. After 10s
  // of continuous loading, offer reload / hard-reset instead of an infinite spin.
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    if (!loading) {
      setStuck(false);
      return;
    }
    const t = setTimeout(() => setStuck(true), 10000);
    return () => clearTimeout(t);
  }, [loading]);

  if (loading) {
    if (!stuck) {
      return <PageLoader title="Loading Skyeline" />;
    }
    return (
      <div className="flex items-center justify-center min-h-screen p-6">
        <div className="flex flex-col items-center space-y-4 max-w-sm text-center">
          <div className="w-6 h-6 border-2 border-gray-300 border-t-blue-500 rounded-full animate-spin" />
          <p className="text-sm text-gray-600">Still loading…</p>
          <p className="text-xs text-amber-700">
            This is taking longer than expected — authentication or a cached
            session may be stuck. Try reloading, or reset site data and sign in
            again.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              className="px-3 py-1.5 rounded border border-gray-300 bg-white text-gray-800 text-sm hover:bg-gray-50"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
            <button
              type="button"
              className="px-3 py-1.5 rounded border border-amber-400 bg-amber-50 text-amber-900 text-sm hover:bg-amber-100"
              onClick={async () => {
                try {
                  localStorage.clear();
                  sessionStorage.clear();
                  const dbs = (indexedDB as any).databases
                    ? await (indexedDB as any).databases()
                    : [];
                  for (const d of dbs) {
                    if (d?.name) indexedDB.deleteDatabase(d.name);
                  }
                } catch {
                  /* best-effort cleanup */
                }
                window.location.href = '/sign-in';
              }}
            >
              Reset &amp; sign in
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <NavigationHandler />
      <Router />
      <NotificationCenter />
      <PushNotificationPrompt />
      <QuickExpenseFAB />
      <FeedbackButton />
      <OnboardingTour />
    </>
  );
}

export default function App() {
  return (
    // Top-level error boundary. Catches lazy-chunk load failures (stale
    // bundle hashes after a deploy), runtime exceptions inside any route,
    // and presents a recoverable UI with Reload + Go home buttons instead
    // of a blank screen. Per-route ErrorBoundaries continue to live below
    // for component-level isolation.
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <UserPreferencesProvider>
            <BrandingProvider>
              <AdminViewProvider>
                <ConfirmProvider>
                  <EnvironmentBanner />
                  <AppContent />
                  <Toaster />
                </ConfirmProvider>
              </AdminViewProvider>
            </BrandingProvider>
          </UserPreferencesProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </AppErrorBoundary>
  );
}
