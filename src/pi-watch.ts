import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { settleBackgroundTurn, type TurnOutcomeReport } from "./runtime.ts";
import {
  claimTurnDelivered,
  isTurnDelivered,
  listWorkers,
  readTurnPointer,
  stateDir,
  workerPaths,
} from "./store.ts";
import { isRecord, isTerminalStatus } from "./types.ts";

const DELIVERED_ENTRY_TYPE = "rex-agents-delivered";
const CUSTOM_MESSAGE_TYPE = "rex-agent-result";
const ROOT_WATCH_DEBOUNCE_MS = 120;
const WORKER_ID_RE = /^[a-f0-9]{12,40}$/;

interface PiSessionEntry {
  type?: string;
  customType?: string;
  data?: unknown;
}

interface PiSessionHeader {
  timestamp?: string;
}

interface PiSessionManager {
  getBranch(): readonly PiSessionEntry[];
  getHeader?(): PiSessionHeader | null | undefined;
}

export interface PiWatchContext {
  sessionManager: PiSessionManager;
}

export interface PiWatchMessage {
  customType: string;
  content: string;
  display: boolean;
  details?: Record<string, unknown>;
}

export interface PiWatchSendOptions {
  triggerTurn?: boolean;
  deliverAs?: "steer" | "followUp" | "nextTurn";
}

export interface PiWatchExtensionAPI {
  on(
    event:
      | "session_start"
      | "session_switch"
      | "session_fork"
      | "session_tree"
      | "session_shutdown",
    handler: (event: unknown, ctx: PiWatchContext) => Promise<void> | void,
  ): unknown;
  appendEntry(customType: string, data?: unknown): void;
  sendMessage(message: PiWatchMessage, options?: PiWatchSendOptions): void;
}

export interface PiWatchDeps {
  parentBlockId?: string | null;
  isWorkerChild?: boolean;
  settleTurn?: (workerId: string, seq: number) => Promise<TurnOutcomeReport | null>;
}

interface WorkerWatchHandles {
  dirWatcher: FSWatcher | null;
  turnsWatcher: FSWatcher | null;
}

function deliveryKey(workerId: string, seq: number): string {
  return `${workerId}:${seq}`;
}

function collectDeliveredKeys(entries: readonly PiSessionEntry[]): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== DELIVERED_ENTRY_TYPE) continue;
    if (isRecord(entry.data) && typeof entry.data.key === "string" && entry.data.key.trim()) {
      keys.add(entry.data.key);
    }
  }
  return keys;
}

function readSessionReason(event: unknown): string | null {
  if (!isRecord(event) || typeof event.reason !== "string") return null;
  return event.reason;
}

function resolveSessionStartedAt(event: unknown, ctx: PiWatchContext): number | null {
  const headerTs = ctx.sessionManager.getHeader?.()?.timestamp;
  if (typeof headerTs === "string") {
    const parsed = Date.parse(headerTs);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (readSessionReason(event) === "new") {
    return Date.now();
  }
  return null;
}

export function createPiWatchExtension(deps: PiWatchDeps = {}): (pi: PiWatchExtensionAPI) => void {
  return function piWatch(pi: PiWatchExtensionAPI): void {
    const isChild = deps.isWorkerChild ?? Boolean(process.env.REX_AGENT_RUN_ID?.trim());
    if (isChild) return;

    const parentBlockId =
      deps.parentBlockId !== undefined
        ? (deps.parentBlockId?.trim() ?? "")
        : (process.env.REX_BLOCK?.trim() ?? "");
    if (!parentBlockId) return;

    const settleTurn = deps.settleTurn ?? settleBackgroundTurn;

    let delivered = new Set<string>();
    let sessionStartedAt: number | null = null;
    const inFlight = new Set<string>();
    const workerWatchers = new Map<string, WorkerWatchHandles>();
    let rootWatcher: FSWatcher | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let scanning = false;
    let scanQueued = false;
    let stopped = false;

    const closeAllWatchers = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      rootWatcher?.close();
      rootWatcher = null;
      for (const handles of workerWatchers.values()) {
        handles.dirWatcher?.close();
        handles.turnsWatcher?.close();
      }
      workerWatchers.clear();
    };

    const stopWatchingWorker = (workerId: string) => {
      const handles = workerWatchers.get(workerId);
      if (!handles) return;
      handles.dirWatcher?.close();
      handles.turnsWatcher?.close();
      workerWatchers.delete(workerId);
    };

    const ensureWorkerWatch = (workerId: string) => {
      if (stopped || !WORKER_ID_RE.test(workerId)) return;
      const paths = workerPaths(workerId);
      const existing = workerWatchers.get(workerId) ?? { dirWatcher: null, turnsWatcher: null };

      if (!existing.dirWatcher) {
        try {
          const w = watch(paths.dir, () => {
            scheduleScan();
          });
          w.on("error", () => {
            existing.dirWatcher = null;
          });
          existing.dirWatcher = w;
        } catch {
          existing.dirWatcher = null;
        }
      }

      if (!existing.turnsWatcher) {
        try {
          const w = watch(paths.turnsDir, () => {
            scheduleScan();
          });
          w.on("error", () => {
            existing.turnsWatcher = null;
          });
          existing.turnsWatcher = w;
        } catch {
          existing.turnsWatcher = null;
        }
      }

      if (existing.dirWatcher || existing.turnsWatcher) {
        workerWatchers.set(workerId, existing);
      }
    };

    const deliverReport = (key: string, report: TurnOutcomeReport) => {
      delivered.add(key);
      pi.appendEntry(DELIVERED_ENTRY_TYPE, {
        key,
        workerId: report.worker.id,
        name: report.worker.name,
        agent: report.worker.agent,
        seq: report.result?.seq ?? report.worker.turnSeq,
        status: report.worker.status,
      });
      pi.sendMessage(
        {
          customType: CUSTOM_MESSAGE_TYPE,
          content: report.formatted,
          display: true,
          details: {
            workerId: report.worker.id,
            name: report.worker.name,
            agent: report.worker.agent,
            status: report.worker.status,
          },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    };

    const runScan = async () => {
      if (stopped) return;
      if (scanning) {
        scanQueued = true;
        return;
      }
      scanning = true;
      try {
        do {
          scanQueued = false;
          if (stopped) return;

          const workers = await listWorkers();
          const knownIds = new Set(workers.map((w) => w.id));
          const activeIds = new Set<string>();

          // Attach dir watchers to newly created worker directories before worker.json lands
          // so non-recursive Linux inotify never misses turn.json or turns/<seq>-result.json.
          const rootEntries = await readdir(join(stateDir(), "workers")).catch(
            () => [] as string[],
          );
          for (const entry of rootEntries) {
            if (WORKER_ID_RE.test(entry) && !knownIds.has(entry)) {
              activeIds.add(entry);
              ensureWorkerWatch(entry);
            }
          }

          for (const worker of workers) {
            if (worker.parentBlockId !== parentBlockId) continue;
            const pointer = await readTurnPointer(worker.id);
            if (!pointer?.background) continue;
            if (sessionStartedAt !== null && pointer.startedAt < sessionStartedAt) continue;

            const key = deliveryKey(worker.id, pointer.seq);
            if (delivered.has(key) || inFlight.has(key)) continue;
            if (await isTurnDelivered(worker.id, pointer.seq)) {
              delivered.add(key);
              continue;
            }

            inFlight.add(key);
            try {
              const report = await settleTurn(worker.id, pointer.seq);
              if (stopped) return;
              if (report) {
                const claim = await claimTurnDelivered(worker.id, pointer.seq);
                if (claim === "claimed") {
                  deliverReport(key, report);
                } else {
                  delivered.add(key);
                }
                stopWatchingWorker(worker.id);
              } else if (!isTerminalStatus(worker.status)) {
                activeIds.add(worker.id);
                ensureWorkerWatch(worker.id);
              }
            } finally {
              inFlight.delete(key);
            }
          }

          for (const watchedId of Array.from(workerWatchers.keys())) {
            if (!activeIds.has(watchedId)) {
              stopWatchingWorker(watchedId);
            }
          }
        } while (scanQueued);
      } catch {
        return;
      } finally {
        scanning = false;
      }
    };

    const scheduleScan = () => {
      if (stopped) return;
      void runScan();
    };

    const scheduleDebouncedScan = () => {
      if (stopped) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        scheduleScan();
      }, ROOT_WATCH_DEBOUNCE_MS);
    };

    const startRootWatch = async () => {
      if (stopped || rootWatcher) return;
      const rootDir = join(stateDir(), "workers");
      try {
        await mkdir(rootDir, { recursive: true, mode: 0o700 });
        if (stopped) return;
        rootWatcher = watch(rootDir, (_event, filename) => {
          if (typeof filename === "string" && WORKER_ID_RE.test(filename)) {
            ensureWorkerWatch(filename);
          }
          scheduleDebouncedScan();
        });
        rootWatcher.on("error", () => {
          rootWatcher = null;
        });
      } catch {
        return;
      }
    };

    const syncFromContext = async (
      event: unknown,
      ctx: PiWatchContext,
      options: { preserveStartedAt?: boolean } = {},
    ) => {
      stopped = false;
      delivered = collectDeliveredKeys(ctx.sessionManager.getBranch());
      const resolvedStartedAt = resolveSessionStartedAt(event, ctx);
      if (resolvedStartedAt !== null || !options.preserveStartedAt) {
        sessionStartedAt = resolvedStartedAt;
      }
      await startRootWatch();
      await runScan();
    };

    pi.on("session_start", async (event, ctx) => {
      await syncFromContext(event, ctx);
    });
    pi.on("session_switch", async (event, ctx) => {
      await syncFromContext(event, ctx);
    });
    pi.on("session_fork", async (event, ctx) => {
      await syncFromContext(event, ctx);
    });
    pi.on("session_tree", async (event, ctx) => {
      await syncFromContext(event, ctx, { preserveStartedAt: true });
    });
    pi.on("session_shutdown", () => {
      stopped = true;
      closeAllWatchers();
    });
  };
}

export default createPiWatchExtension();
