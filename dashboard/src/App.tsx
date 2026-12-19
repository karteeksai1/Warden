import React, { lazy, Suspense, useState, useEffect } from "react";
import { Navbar, type TabKey } from "./components/Navbar.js";
import { LiveFeed } from "./components/LiveFeed.js";
import { ApprovalsQueue } from "./components/ApprovalsQueue.js";
import { ServersTools } from "./components/ServersTools.js";
import { SecurityEvents } from "./components/SecurityEvents.js";
import { SessionReplay } from "./components/SessionReplay.js";
import { api } from "./services/api.js";

const Analytics = lazy(() => import("./components/Analytics.js").then((module) => ({ default: module.Analytics })));

const VALID_TABS: TabKey[] = [
  "live-feed",
  "approvals",
  "servers-tools",
  "security-events",
  "analytics",
  "session-replay"
];

function getInitialTab(): TabKey {
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const tabParam = params.get("tab") as TabKey;
    if (tabParam && VALID_TABS.includes(tabParam)) {
      return tabParam;
    }
    const hash = window.location.hash.replace("#", "") as TabKey;
    if (hash && VALID_TABS.includes(hash)) {
      return hash;
    }
  }
  return "live-feed";
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabKey>(getInitialTab);
  const [pendingApprovalsCount, setPendingApprovalsCount] = useState(0);
  const [securityAlertsCount, setSecurityAlertsCount] = useState(0);
  const [isLiveConnected, setIsLiveConnected] = useState(false);
  const [operatorKey, setOperatorKey] = useState(api.getOperatorKey());

  const handleSelectTab = (tab: TabKey) => {
    setActiveTab(tab);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("tab", tab);
      window.history.pushState({}, "", url.toString());
    }
  };

  const checkStatus = async () => {
    const health = await api.checkGatewayHealth();
    setIsLiveConnected(health.online);

    const [approvals, events] = await Promise.all([
      api.getApprovals().then((value) => ({ status: "fulfilled" as const, value })).catch(() => ({ status: "rejected" as const })),
      api.getSecurityEvents().then((value) => ({ status: "fulfilled" as const, value })).catch(() => ({ status: "rejected" as const }))
    ]);
    setPendingApprovalsCount(approvals.status === "fulfilled" ? approvals.value.filter((a) => a.status === "pending").length : 0);
    setSecurityAlertsCount(events.status === "fulfilled" ? events.value.filter((e) => e.severity === "CRITICAL" || e.severity === "HIGH").length : 0);
  };

  const saveOperatorKey = () => {
    api.setOperatorKey(operatorKey);
    void checkStatus();
  };

  useEffect(() => {
    checkStatus();
    const interval = setInterval(checkStatus, 10000);

    const onPopState = () => {
      setActiveTab(getInitialTab());
    };
    window.addEventListener("popstate", onPopState);

    return () => {
      clearInterval(interval);
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans">
      <Navbar
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        pendingApprovalsCount={pendingApprovalsCount}
        securityAlertsCount={securityAlertsCount}
        isLiveConnected={isLiveConnected}
        onRefresh={checkStatus}
        operatorKey={operatorKey}
        onOperatorKeyChange={setOperatorKey}
        onSaveOperatorKey={saveOperatorKey}
      />

      {api.isDemoMode() && (
        <div role="status" className="bg-amber-950/80 border-b border-amber-700 px-4 py-2 text-center text-xs font-semibold text-amber-200">
          DEMO MODE — sample data is displayed and gateway write actions are disabled.
        </div>
      )}

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {activeTab === "live-feed" && <LiveFeed />}
        {activeTab === "approvals" && <ApprovalsQueue />}
        {activeTab === "servers-tools" && <ServersTools />}
        {activeTab === "security-events" && <SecurityEvents />}
        {activeTab === "analytics" && (
          <Suspense fallback={<div role="status" className="py-12 text-center text-slate-400">Loading analytics…</div>}>
            <Analytics />
          </Suspense>
        )}
        {activeTab === "session-replay" && <SessionReplay />}
      </main>

      <footer className="border-t border-slate-900 bg-slate-950/80 py-4 text-center text-xs text-slate-500 font-mono">
        <div className="max-w-7xl mx-auto px-4 flex flex-col sm:flex-row items-center justify-between gap-2">
          <span>Warden MCP Gateway v0.1.0 • Enterprise Agent Governance & Security</span>
          <span>
            Mode:{" "}
            <span className={isLiveConnected ? "text-emerald-400 font-semibold" : "text-amber-400 font-semibold"}>
              {isLiveConnected ? "Live Connected" : "Local Mock Fallback"}
            </span>
          </span>
        </div>
      </footer>
    </div>
  );
};

export default App;
