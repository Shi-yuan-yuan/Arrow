import { useEffect } from "react";
import { AuthGate } from "@/components/AuthGate";
import { Workspace } from "@/components/Workspace";
import { useApp } from "@/store/app";

// 界面大小在首屏前挂到 html 上，避免打开时闪一下。
try {
  const savedSize = localStorage.getItem("tongzhou-ui-size");
  if (savedSize) document.documentElement.dataset.uiSize = savedSize;
} catch {
  /* 隐私模式忽略 */
}

function Splash() {
  return (
    <div className="flex min-h-full items-center justify-center p-8">
      <div className="flex items-center gap-3 text-sm" style={{ color: "var(--muted)" }}>
        <span className="inline-block size-2.5 animate-pulse rounded-full" style={{ background: "var(--arrow-accent)" }} />
        正在连接工作区…
      </div>
    </div>
  );
}

function ErrorScreen() {
  const error = useApp((store) => store.error);
  const bootstrap = useApp((store) => store.bootstrap);
  return (
    <div className="flex min-h-full items-center justify-center p-8">
      <div className="w-full max-w-md rounded-2xl border p-6" style={{ background: "var(--surface)", borderColor: "var(--line)" }}>
        <h1 className="text-base font-semibold">连不上工作区</h1>
        <p className="mt-2 text-sm" style={{ color: "var(--muted)" }}>{error}</p>
        <button
          className="mt-5 rounded-lg px-4 py-2 text-sm font-medium text-white"
          style={{ background: "var(--arrow-accent)" }}
          type="button"
          onClick={() => void bootstrap()}
        >
          重试
        </button>
      </div>
    </div>
  );
}

export default function App() {
  const phase = useApp((store) => store.phase);
  const needsLogin = useApp((store) => Boolean(store.data?.needsLogin));
  const notice = useApp((store) => store.notice);
  const clearNotice = useApp((store) => store.clearNotice);
  const bootstrap = useApp((store) => store.bootstrap);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(clearNotice, 2400);
    return () => window.clearTimeout(timer);
  }, [notice, clearNotice]);

  return (
    <div className="h-full">
      {phase === "loading" ? <Splash /> : phase === "error" ? <ErrorScreen /> : needsLogin ? <AuthGate /> : <Workspace />}
      {notice && (
        <div
          className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-lg px-4 py-2 text-sm text-white shadow-lg"
          style={{ background: "#1c1c20" }}
          role="status"
        >
          {notice}
        </div>
      )}
    </div>
  );
}
