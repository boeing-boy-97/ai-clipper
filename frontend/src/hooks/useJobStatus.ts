import { useEffect, useRef, useState } from "react";
import { api } from "../services/api";
import type { Job } from "../types";

/** Polls job status while active; stops on a terminal state. */
export function useJobStatus(jobId?: string | null, intervalMs = 2500) {
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;

    const tick = async () => {
      try {
        const next = await api.getJob(jobId);
        if (cancelled) return;
        setJob(next);
        setError(null);
        if (["completed", "failed", "cancelled"].includes(next.status)) {
          if (timer.current) window.clearInterval(timer.current);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load job status");
      }
    };

    tick();
    timer.current = window.setInterval(tick, intervalMs);
    return () => { cancelled = true; if (timer.current) window.clearInterval(timer.current); };
  }, [jobId, intervalMs]);

  return { job, error, active: !!job && !["completed", "failed", "cancelled"].includes(job.status) };
}
