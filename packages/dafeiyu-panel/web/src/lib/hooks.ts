/** 通用拉取钩子：挂载即拉一次，之后定时轮询（页面隐藏时跳过一轮）。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "../api";

export interface PollState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  /** 最近一次成功拉取的时间（ISO）。 */
  at: string;
  refresh: () => Promise<void>;
}

export function usePoll<T>(load: () => Promise<T>, intervalMs: number): PollState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [at, setAt] = useState("");

  const loadRef = useRef(load);
  loadRef.current = load;

  const refresh = useCallback(async () => {
    try {
      const next = await loadRef.current();
      setData(next);
      setError(null);
      setAt(new Date().toISOString());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [refresh, intervalMs]);

  return { data, error, loading, at, refresh };
}