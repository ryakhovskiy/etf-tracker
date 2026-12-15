"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

export type PortfolioTab = "dashboard" | "transactions" | "dividends" | "import" | "items" | "forecast";
const PortfolioUpdatesContext = createContext({
  revision: 0,
  changed: () => {},
  /** Counts finished dividend syncs, so views that show dividend data (Forecast) can refresh without a full revision bump. */
  dividendSyncs: 0,
  dividendsSynced: () => {},
  activeTab: "dashboard" as PortfolioTab,
});

export function PortfolioUpdatesProvider({ activeTab, children }: { activeTab: PortfolioTab; children: ReactNode }) {
  const [revision, setRevision] = useState(0);
  const changed = useCallback(() => setRevision(value => value + 1), []);
  const [dividendSyncs, setDividendSyncs] = useState(0);
  const dividendsSynced = useCallback(() => setDividendSyncs(value => value + 1), []);
  return <PortfolioUpdatesContext.Provider value={{ revision, changed, activeTab, dividendSyncs, dividendsSynced }}>{children}</PortfolioUpdatesContext.Provider>;
}

export const usePortfolioUpdates = () => useContext(PortfolioUpdatesContext);
