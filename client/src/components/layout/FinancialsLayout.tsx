import { useState } from 'react';
import FinancialsSidebar from './FinancialsSidebar';
import { TopNavbar } from './TopNavbar';

interface FinancialsLayoutProps {
  children: React.ReactNode;
}

export default function FinancialsLayout({ children }: FinancialsLayoutProps) {
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const toggleSidebar = () => {
    setSidebarOpen(!sidebarOpen);
  };

  return (
    <div className="flex h-screen bg-gray-50 overflow-hidden">
      <FinancialsSidebar isOpen={sidebarOpen} onToggle={toggleSidebar} />
      <div className="flex-1 flex flex-col min-w-0">
        <TopNavbar onMenuToggle={toggleSidebar} />
        <div className="flex-1 overflow-y-auto overflow-x-clip min-w-0 max-w-full pb-40 sm:pb-28">
          {children}
        </div>
      </div>
    </div>
  );
}