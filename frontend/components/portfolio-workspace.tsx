"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, useEffect, useState, type ReactNode } from "react";
import type { PortfolioDetail } from "../lib/api";
import { IconDashboard, IconDividends, IconForecast, IconImport, IconItems, IconTransactions } from "./icons";
import { Dashboard } from "./dashboard";
import { PortfolioItems } from "./portfolio-items";
import { PortfolioUpdatesProvider, type PortfolioTab } from "./portfolio-updates";
import { TransactionDraftProvider } from "./transaction-draft";
import { Transactions } from "./transactions";
import { CSVImport } from "./csv-import";
import { Dividends } from "./dividends";
import { Forecast } from "./forecast";

const tabs: { path: PortfolioTab; label: string; short?: string; Icon: (props: { size?: number }) => ReactNode }[] = [
  { path: "dashboard", label: "Dashboard", Icon: IconDashboard },
  { path: "transactions", label: "Transactions", short: "Trades", Icon: IconTransactions },
  { path: "dividends", label: "Dividends", Icon: IconDividends },
  { path: "import", label: "Import/Export", short: "CSV", Icon: IconImport },
  { path: "items", label: "Manage items", short: "Items", Icon: IconItems },
  { path: "forecast", label: "Forecast", Icon: IconForecast },
];

export function PortfolioPanels({ portfolio, activeTab }: { portfolio: PortfolioDetail; activeTab: PortfolioTab }) {
  const id = String(portfolio.id);
  // The Forecast panel mounts the first time its tab opens (so nothing is requested before), then stays mounted like the others.
  const [forecastOpened, setForecastOpened] = useState(activeTab === "forecast");
  if (activeTab === "forecast" && !forecastOpened) setForecastOpened(true);
  // Keep the panels mounted and load their data once. Switching tabs only changes visibility.
  return <PortfolioUpdatesProvider activeTab={activeTab}><TransactionDraftProvider>
    <div hidden={activeTab !== "dashboard"} aria-label="Dashboard view"><Dashboard id={id} /></div>
    <div hidden={activeTab !== "transactions"} aria-label="Transactions view"><Transactions id={id} /></div>
    <div hidden={activeTab !== "dividends"} aria-label="Dividends view"><Suspense fallback={null}><Dividends id={id} /></Suspense></div>
    <div hidden={activeTab !== "import"} aria-label="Import/Export view"><CSVImport id={id} name={portfolio.name} /></div>
    <div hidden={activeTab !== "items"} aria-label="Manage items view"><PortfolioItems initial={portfolio} /></div>
    <div hidden={activeTab !== "forecast"} aria-label="Forecast view">{forecastOpened && <Forecast id={id} />}</div>
  </TransactionDraftProvider></PortfolioUpdatesProvider>;
}

export function PortfolioWorkspace({ portfolio, children }: { portfolio: PortfolioDetail; children: ReactNode }) {
  const pathname = usePathname();
  const routeTab = tabs.find(tab => pathname.endsWith(`/${tab.path}`))?.path ?? "dashboard";
  const [activeTab, setActiveTab] = useState<PortfolioTab>(routeTab);
  // URL changes also cover browser back/forward and navigation after a commit.
  useEffect(() => { setActiveTab(routeTab); }, [routeTab]);
  return <>
    <nav className="portfolio-tabs" aria-label="Portfolio">{tabs.map(tab => <Link
      key={tab.path}
      href={`/portfolios/${portfolio.id}/${tab.path}`}
      prefetch={true}
      scroll={false}
      aria-current={activeTab === tab.path ? "page" : undefined}
      onNavigate={() => setActiveTab(tab.path)}
      aria-label={tab.label}
      data-testid={`tab-${tab.path}`}
    ><tab.Icon size={20} /><span className="tab-label" data-short={tab.short}>{tab.label}</span></Link>)}</nav>
    <PortfolioPanels key={portfolio.id} portfolio={portfolio} activeTab={activeTab} />
    {children}
  </>;
}
