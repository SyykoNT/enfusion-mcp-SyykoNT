import { Worker } from "node:worker_threads";

export interface WorkerRun<T> {
  messages: T[];
  partial: boolean;
}

export function runWorker<T>(code: string, workerData: unknown, deadlineMs: number): Promise<WorkerRun<T>> {
  return new Promise((resolve, reject) => {
    const messages: T[] = [];
    let partial = false;
    let error: Error | undefined;
    const w = new Worker(code, { eval: true, workerData });
    const timer = setTimeout(() => {
      partial = true;
      void w.terminate();
    }, deadlineMs);
    w.on("message", (m: T) => messages.push(m));
    w.on("error", (e) => (error = e));
    w.on("exit", () => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ messages, partial });
    });
  });
}
