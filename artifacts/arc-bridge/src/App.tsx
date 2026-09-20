import { lazy, Suspense } from "react";
import { Router as WouterRouter, useLocation } from "wouter";
import MainnetPreparationPage from "@/pages/MainnetPreparationPage";
import { IS_MAINNET } from "@/lib/network";
import { MAINNET_RELEASE } from "@workspace/arc-relay-sdk/mainnet";

const TestnetApp = lazy(() => import("./TestnetApp"));
const MainnetBridgePage = lazy(() => import("./pages/BridgePage"));

function MainnetRouter() {
  const [location] = useLocation();
  const bridgeLive = MAINNET_RELEASE.features.bridge.enabled && MAINNET_RELEASE.features.relay.enabled;
  if (bridgeLive && location === "/") {
    return <Suspense fallback={<div className="min-h-screen bg-[#0C1220]" />}><MainnetBridgePage /></Suspense>;
  }
  return (
    <MainnetPreparationPage area={
      location.endsWith("/yield") ? "yield" :
      location.endsWith("/paymaster") ? "paymaster" :
      location.endsWith("/refuel") ? "refuel" :
      location.endsWith("/portfolio") ? "portfolio" :
      location.endsWith("/ecosystem") ? "ecosystem" :
      location.endsWith("/developers") ? "developers" :
      "bridge"
    } />
  );
}

function App() {
  return (
    <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
      {IS_MAINNET ? (
        <MainnetRouter />
      ) : (
        <Suspense fallback={<div className="min-h-screen bg-[#0C1220]" />}>
          <TestnetApp />
        </Suspense>
      )}
    </WouterRouter>
  );
}

export default App;
