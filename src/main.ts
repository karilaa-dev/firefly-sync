import { settings } from "./config";
import { State } from "./state";
import { Worker, issue } from "./worker";

export function nextRun(start: number, finished: number, interval: number) {
  // Skip missed ticks instead of starting overlapping scans or a burst of catch-up requests.
  return start + (1 + Math.floor(Math.max(0, finished - start) / interval)) * interval;
}

async function main() {
  process.umask(0o077);
  const mode = Bun.argv[2] ?? "serve";
  const config = settings(mode);
  const state = new State(config.state);
  let stopped = false;
  let wake: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    wake?.();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    const worker = new Worker(config, state);
    console.log(
      JSON.stringify({
        event: "start",
        mode: config.apply ? "apply" : "preview",
        intervalSeconds: config.intervalMs / 1000,
        bun: Bun.version,
      }),
    );
    while (!stopped) {
      const start = Date.now();
      const report = await worker.run(start);
      const end = Date.now(),
        due = nextRun(start, end, config.intervalMs);
      const status = {
        ...report,
        finished: new Date(end).toISOString(),
        next: mode === "serve" ? new Date(due).toISOString() : null,
      };
      console.log(JSON.stringify(status));
      state.status(status);
      if (mode !== "serve") {
        process.exitCode = report.ok ? 0 : 2;
        break;
      }
      if (stopped) break;
      await new Promise<void>((resolve) => {
        const handle = setTimeout(resolve, Math.max(0, due - Date.now()));
        wake = () => {
          clearTimeout(handle);
          resolve();
        };
      });
    }
  } finally {
    state.close();
  }
}

if (import.meta.main)
  main().catch((e) => {
    console.error(JSON.stringify({ event: "startup_error", error: issue(e) }));
    process.exitCode = 1;
  });
