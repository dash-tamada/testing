import { EventEmitter } from "node:events";

/**
 * In-process job queue for the MVP. Same contract the BullMQ worker will have:
 * enqueue(job) -> runs with limited concurrency, retried twice on failure, and
 * emits progress events per scan id. Swap for BullMQ + Redis when runners move
 * into containers.
 */

export interface ProgressEvent {
  scanId: number;
  stage: string;
  pct: number;
  done?: boolean;
  error?: string;
}

type Job = { scanId: number; run: (attempt: number) => Promise<void> };

const MAX_CONCURRENCY = 10;
export const MAX_ATTEMPTS = 3; // first try + 2 retries

interface QueueState {
  pending: Job[];
  active: number;
  events: EventEmitter;
  last: Map<number, ProgressEvent>;
}

declare global {
  // eslint-disable-next-line no-var
  var __testpilotQueue: QueueState | undefined;
}

function state(): QueueState {
  if (!globalThis.__testpilotQueue) {
    const events = new EventEmitter();
    events.setMaxListeners(100);
    globalThis.__testpilotQueue = { pending: [], active: 0, events, last: new Map() };
  }
  return globalThis.__testpilotQueue;
}

export function emitProgress(e: ProgressEvent) {
  const s = state();
  s.last.set(e.scanId, e);
  s.events.emit(`scan:${e.scanId}`, e);
}

export function lastProgress(scanId: number) {
  return state().last.get(scanId);
}

export function onProgress(scanId: number, fn: (e: ProgressEvent) => void) {
  const s = state();
  s.events.on(`scan:${scanId}`, fn);
  return () => s.events.off(`scan:${scanId}`, fn);
}

export function enqueue(job: Job) {
  state().pending.push(job);
  pump();
}

function pump() {
  const s = state();
  while (s.active < MAX_CONCURRENCY && s.pending.length) {
    const job = s.pending.shift()!;
    s.active++;
    (async () => {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          await job.run(attempt);
          return;
        } catch (err) {
          if (attempt === MAX_ATTEMPTS) {
            emitProgress({ scanId: job.scanId, stage: "failed", pct: 100, done: true, error: String(err) });
          }
        }
      }
    })().finally(() => {
      s.active--;
      pump();
    });
  }
}
