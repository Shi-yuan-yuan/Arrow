import { useEffect, useMemo, useRef, useState } from "react";
import {
  dispatchInfoMap,
  eventSeq,
  fetchDispatches,
  fetchRunEvents,
  fetchRuns,
  isRunActiveStatus,
  nextEventSeq,
  normalizeUsage,
  pickDispatches,
  pickEvents,
  pickRuns,
  runKey,
} from "@/lib/runs";
import type { DispatchRecord, RunEvent, RunRecord, RunUsage } from "@/lib/types";

const INDEX_INTERVAL = 2500;
const DISPATCH_INTERVAL = 4000;
const EVENT_INTERVAL = 1000;

/** 项目运行索引：折叠卡用它显示实时状态/步骤/用量；没有 SSE run 帧时靠轮询。 */
export function useRunIndex(projectId: string, enabled: boolean) {
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!projectId) return;
    let stopped = false;
    let timer: number | undefined;
    const controller = new AbortController();

    const tick = async () => {
      if (document.hidden) {
        if (enabled) timer = window.setTimeout(tick, INDEX_INTERVAL);
        return;
      }
      try {
        const payload = await fetchRuns(projectId, { limit: 50 }, controller.signal);
        if (stopped) return;
        setRuns(pickRuns(payload));
        setError("");
      } catch (err) {
        if (stopped || (err as Error)?.name === "AbortError") return;
        setError((err as Error).message || "运行状态加载失败");
      } finally {
        if (!stopped) setLoading(false);
      }
      if (!stopped && enabled) timer = window.setTimeout(tick, INDEX_INTERVAL);
    };

    setLoading(true);
    void tick();
    return () => {
      stopped = true;
      controller.abort();
      if (timer) window.clearTimeout(timer);
    };
  }, [projectId, enabled]);

  const runMap = useMemo(() => {
    const map = new Map<string, RunRecord>();
    for (const run of runs) {
      const key = runKey(run);
      if (key) map.set(key, run);
    }
    return map;
  }, [runs]);

  return { runs, runMap, loading, error };
}

/** 派发批次索引：给缺少 parentRunId 的旧消息补 dispatchId → 根运行卡的映射。 */
export function useDispatches(projectId: string, enabled: boolean, shouldLoad = true) {
  const [dispatches, setDispatches] = useState<DispatchRecord[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!projectId || !shouldLoad) {
      setDispatches([]);
      return;
    }
    let stopped = false;
    let timer: number | undefined;
    const controller = new AbortController();

    const tick = async () => {
      if (document.hidden) {
        if (enabled) timer = window.setTimeout(tick, DISPATCH_INTERVAL);
        return;
      }
      try {
        const payload = await fetchDispatches(projectId, 50, undefined, controller.signal);
        if (stopped) return;
        setDispatches(pickDispatches(payload));
        setError("");
      } catch (err) {
        if (stopped || (err as Error)?.name === "AbortError") return;
        setError((err as Error).message || "派发列表加载失败");
      }
      if (!stopped && enabled) timer = window.setTimeout(tick, DISPATCH_INTERVAL);
    };

    void tick();
    return () => {
      stopped = true;
      controller.abort();
      if (timer) window.clearTimeout(timer);
    };
  }, [projectId, enabled, shouldLoad]);

  const dispatchMap = useMemo(() => dispatchInfoMap(dispatches), [dispatches]);
  return { dispatches, dispatchMap, error };
}

interface RunStreamOptions {
  projectId: string;
  runId: string;
  enabled: boolean;
  active: boolean;
}

/**
 * 单轮事件增量拉取。
 * 当前没有 SSE run 帧：展开时按 afterSeq/nextSeq 轮询；折叠时不拉事件，改用运行索引。
 */
export function useRunStream({ projectId, runId, enabled, active }: RunStreamOptions) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [run, setRun] = useState<RunRecord | undefined>();
  const [usage, setUsage] = useState<RunUsage>({});
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    if (!projectId || !runId || !enabled) {
      setEvents([]);
      setRun(undefined);
      setUsage({});
      setStatus("");
      setLoading(false);
      setError("");
      return;
    }

    let stopped = false;
    let timer: number | undefined;
    let seq = 0;
    let pages = 0;
    let first = true;
    const bySeq = new Map<number, RunEvent>();
    const controller = new AbortController();

    const tick = async () => {
      if (document.hidden) {
        if (activeRef.current) timer = window.setTimeout(tick, EVENT_INTERVAL);
        return;
      }
      try {
        const payload = await fetchRunEvents(projectId, runId, seq, 50, controller.signal);
        if (stopped) return;

        const batch = pickEvents(payload);
        let added = 0;
        batch.forEach((event, index) => {
          const key = eventSeq(event, seq + index + 1);
          if (!bySeq.has(key)) {
            bySeq.set(key, event);
            added += 1;
          }
        });
        if (added > 0) {
          setEvents([...bySeq.values()].sort((a, b) => eventSeq(a, 0) - eventSeq(b, 0)).slice(-200));
        }

        seq = Math.max(seq, nextEventSeq(payload, batch, seq));
        if (payload.run) setRun(payload.run);
        setUsage(normalizeUsage(payload.run ?? payload));
        const nextStatus = String(payload.run?.status ?? payload.status ?? "");
        if (nextStatus) setStatus(nextStatus);
        setError("");
        setLoading(false);

        const hasMore = Boolean(payload.hasMore) || batch.length >= 50;
        pages += 1;
        const stillActive = activeRef.current || isRunActiveStatus(nextStatus);
        if (stillActive) {
          timer = window.setTimeout(tick, hasMore && pages < 4 ? 250 : EVENT_INTERVAL);
        } else if (hasMore && pages < 4) {
          timer = window.setTimeout(tick, 250);
        }
      } catch (err) {
        if (stopped || (err as Error)?.name === "AbortError") return;
        setLoading(false);
        setError((err as Error).message || "运行过程加载失败");
        if (activeRef.current) timer = window.setTimeout(tick, 2000);
      } finally {
        first = false;
      }
    };

    setLoading(first);
    setError("");
    void tick();
    return () => {
      stopped = true;
      controller.abort();
      if (timer) window.clearTimeout(timer);
    };
  }, [projectId, runId, enabled]);

  return { events, run, usage, status, loading, error };
}
