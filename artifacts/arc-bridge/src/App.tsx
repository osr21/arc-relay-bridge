import { lazy, Suspense } from "react";
import { Router as WouterRouter, useLocation } from "wouter";
import MainnetPreparationPage from "@/pages/MainnetPreparationPage";
import { IS_MAINNET } from "@/lib/network";

const TestnetApp = lazy(() => import("./TestnetApp"));

function MainnetRouter() {
  const [location] = useLocation();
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
