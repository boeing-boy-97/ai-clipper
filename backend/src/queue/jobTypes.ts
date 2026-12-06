export type JobKind = "process" | "render" | "reanalyze";
export type QueueMessage = { job_id: string; kind?: JobKind };
