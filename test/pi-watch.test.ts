import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createPiWatchExtension,
  type PiWatchContext,
  type PiWatchExtensionAPI,
  type PiWatchMessage,
  type PiWatchSendOptions,
} from "../src/pi-watch.ts";
import {
  ensurePrivateDir,
  workerPaths,
  writeTurnPointer,
  writeTurnResultOnce,
  writeWorker,
} from "../src/store.ts";
import type { TurnResult, WorkerRecord } from "../src/types.ts";

interface Harness {
  api: PiWatchExtensionAPI;
  ctx: PiWatchContext;
  entries: Array<{ type: string; customType: string; data?: unknown }>;
  messages: Array<{ message: PiWatchMessage; options: PiWatchSendOptions | undefined }>;
  emit: (event: string, payload?: unknown) => Promise<void>;
}

function createHarness(harnessOptions: { headerTimestamp?: string } = {}): Harness {
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx: PiWatchContext) => Promise<void> | void>
  >();
  const entries: Array<{ type: string; customType: string; data?: unknown }> = [];
  const messages: Array<{ message: PiWatchMessage; options: PiWatchSendOptions | undefined }> = [];
  const { headerTimestamp } = harnessOptions;

  const ctx: PiWatchContext = {
    sessionManager: {
      getBranch: () => entries,
      ...(headerTimestamp !== undefined
        ? { getHeader: () => ({ timestamp: headerTimestamp }) }
        : {}),
    },
  };

  const api: PiWatchExtensionAPI = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message, options) {
      messages.push({ message, options });
    },
  };

  return {
    api,
    ctx,
    entries,
    messages,
    async emit(event: string, payload: unknown = {}) {
      for (const handler of handlers.get(event) ?? []) {
        await handler(payload, ctx);
      }
    },
  };
}

function makeWorker(overrides: Partial<WorkerRecord> & { id: string }): WorkerRecord {
  const now = Date.now();
  return {
    version: 1,
    id: overrides.id,
    name: overrides.name ?? "review",
    agent: overrides.agent ?? "codex",
    lifecycle: overrides.lifecycle ?? "ephemeral",
    access: overrides.access ?? "read",
    layout: overrides.layout ?? "drawer",
    startMinimized: true,
    keepOpen: false,
    model: null,
    effort: null,
    cwd: "/tmp",
    repoRoot: null,
    parentSessionId: "sess-1",
    parentWindowId: "win-1",
    parentBlockId: overrides.parentBlockId ?? "block-parent",
    parentWorkerId: null,
    depth: 1,
    rex: null,
    continueFrom: null,
    status: overrides.status ?? "working",
    turnSeq: overrides.turnSeq ?? 1,
    sessionId: null,
    transcriptPath: null,
    waiting: null,
    diagnostic: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: overrides.finishedAt ?? null,
  };
}

function makeResult(workerId: string, seq: number, text: string): TurnResult {
  return {
    version: 1,
    workerId,
    seq,
    outcome: "completed",
    assistantText: text,
    reason: null,
    sessionId: null,
    transcriptPath: null,
    finishedAt: Date.now(),
  };
}

describe("pi-watch extension", () => {
  let tempDir = "";
  const prevStateDir = process.env.REX_AGENTS_STATE_DIR;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rex-agents-pi-watch-"));
    process.env.REX_AGENTS_STATE_DIR = tempDir;
  });

  afterEach(async () => {
    if (prevStateDir === undefined) {
      delete process.env.REX_AGENTS_STATE_DIR;
    } else {
      process.env.REX_AGENTS_STATE_DIR = prevStateDir;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it("does not attach inside a worker child or outside Rex", async () => {
    const h1 = createHarness();
    createPiWatchExtension({ parentBlockId: "block-parent", isWorkerChild: true })(h1.api);
    await h1.emit("session_start");
    expect(h1.messages).toHaveLength(0);

    const h2 = createHarness();
    createPiWatchExtension({ parentBlockId: "", isWorkerChild: false })(h2.api);
    await h2.emit("session_start");
    expect(h2.messages).toHaveLength(0);
  });

  it("delivers settled --bg workers for the same pane and skips foreground or other panes", async () => {
    const bgId = "aaaa1111bbbb2222";
    const fgId = "cccc3333dddd4444";
    const otherPaneId = "eeee5555ffff6666";

    for (const id of [bgId, fgId, otherPaneId]) {
      await ensurePrivateDir(workerPaths(id).turnsDir);
    }

    const bgWorker = makeWorker({ id: bgId, name: "bg-review", status: "completed" });
    await writeWorker(bgWorker);
    await writeTurnPointer(bgId, {
      seq: 1,
      startedAt: Date.now(),
      promptFile: workerPaths(bgId).turnPrompt(1),
      background: true,
    });
    await writeTurnResultOnce(makeResult(bgId, 1, "All checks look solid."));

    await writeWorker(makeWorker({ id: fgId, name: "fg-review", status: "completed" }));
    await writeTurnPointer(fgId, {
      seq: 1,
      startedAt: Date.now(),
      promptFile: workerPaths(fgId).turnPrompt(1),
      background: false,
    });
    await writeTurnResultOnce(makeResult(fgId, 1, "Foreground answer."));

    await writeWorker(
      makeWorker({
        id: otherPaneId,
        name: "other-pane",
        parentBlockId: "block-other",
        status: "completed",
      }),
    );
    await writeTurnPointer(otherPaneId, {
      seq: 1,
      startedAt: Date.now(),
      promptFile: workerPaths(otherPaneId).turnPrompt(1),
      background: true,
    });
    await writeTurnResultOnce(makeResult(otherPaneId, 1, "Other pane answer."));

    const h = createHarness();
    createPiWatchExtension({
      parentBlockId: "block-parent",
      isWorkerChild: false,
      settleTurn: async (workerId, seq) => ({
        worker: { ...bgWorker, id: workerId },
        result: makeResult(workerId, seq, "All checks look solid."),
        formatted: `Worker bg-review [codex] completed:\nAll checks look solid.`,
      }),
    })(h.api);

    await h.emit("session_start");
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]?.message.customType).toBe("rex-agent-result");
    expect(h.messages[0]?.message.content).toContain("All checks look solid.");
    expect(h.messages[0]?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(h.entries).toHaveLength(1);

    // Reloading the session branch does not double-deliver the same turn.
    await h.emit("session_start");
    expect(h.messages).toHaveLength(1);

    await h.emit("session_shutdown");
  });

  it("picks up a --bg worker created after session_start even when mkdir precedes worker.json", async () => {
    const lateId = "1122334455667788";
    const h = createHarness();
    let resultReady = false;

    createPiWatchExtension({
      parentBlockId: "block-parent",
      isWorkerChild: false,
      settleTurn: async (workerId, seq) => {
        if (!resultReady) return null;
        const w = makeWorker({ id: workerId, name: "late-worker", status: "completed" });
        return {
          worker: w,
          result: makeResult(workerId, seq, "Late worker done."),
          formatted: "Worker late-worker [codex] completed:\nLate worker done.",
        };
      },
    })(h.api);

    await h.emit("session_start");
    expect(h.messages).toHaveLength(0);

    // Simulate non-recursive watcher race: directory appears before worker.json and result.json.
    await ensurePrivateDir(workerPaths(lateId).turnsDir);
    await new Promise((r) => setTimeout(r, 40));

    await writeWorker(makeWorker({ id: lateId, name: "late-worker", status: "working" }));
    await writeTurnPointer(lateId, {
      seq: 1,
      startedAt: Date.now(),
      promptFile: workerPaths(lateId).turnPrompt(1),
      background: true,
    });
    await new Promise((r) => setTimeout(r, 180));
    expect(h.messages).toHaveLength(0);

    resultReady = true;
    await writeTurnResultOnce(makeResult(lateId, 1, "Late worker done."));

    const deadline = Date.now() + 2000;
    while (h.messages.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }

    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]?.message.content).toContain("Late worker done.");

    await h.emit("session_shutdown");
  });

  it("does not replay an already-delivered --bg worker into a /new or fresh session", async () => {
    const bgId = "2233445566778899";
    await ensurePrivateDir(workerPaths(bgId).turnsDir);

    const bgWorker = makeWorker({ id: bgId, name: "prior-review", status: "completed" });
    await writeWorker(bgWorker);
    await writeTurnPointer(bgId, {
      seq: 1,
      startedAt: Date.now(),
      promptFile: workerPaths(bgId).turnPrompt(1),
      background: true,
    });
    await writeTurnResultOnce(makeResult(bgId, 1, "Prior session answer."));

    const settleTurn = async (workerId: string, seq: number) => ({
      worker: { ...bgWorker, id: workerId },
      result: makeResult(workerId, seq, "Prior session answer."),
      formatted: "Worker prior-review [codex] completed:\nPrior session answer.",
    });

    // Session 1 receives the background result and records delivery on disk.
    const s1 = createHarness();
    createPiWatchExtension({ parentBlockId: "block-parent", isWorkerChild: false, settleTurn })(
      s1.api,
    );
    await s1.emit("session_start");
    expect(s1.messages).toHaveLength(1);
    await s1.emit("session_shutdown");

    // Session 2 starts fresh (empty branch, e.g. /new or restarted Pi in the same Rex pane).
    const s2 = createHarness();
    createPiWatchExtension({ parentBlockId: "block-parent", isWorkerChild: false, settleTurn })(
      s2.api,
    );
    await s2.emit("session_start", { reason: "new" });
    expect(s2.messages).toHaveLength(0);

    // Even without reason: "new" (e.g. fresh startup), the on-disk delivery marker prevents replay.
    await s2.emit("session_start", { reason: "startup" });
    expect(s2.messages).toHaveLength(0);
    await s2.emit("session_shutdown");
  });

  it("skips pre-existing undelivered turns in a newer session while still delivering new turns and resumed sessions", async () => {
    const legacyId = "33445566778899aa";
    await ensurePrivateDir(workerPaths(legacyId).turnsDir);

    const t0 = Date.now() - 60_000;
    const tTurn1 = t0 + 10_000;
    const tNewSession = t0 + 30_000;
    const tTurn2 = tNewSession + 5_000;

    const worker = makeWorker({
      id: legacyId,
      name: "persistent-qa",
      lifecycle: "persistent",
      status: "completed",
      turnSeq: 1,
    });
    await writeWorker(worker);
    await writeTurnPointer(legacyId, {
      seq: 1,
      startedAt: tTurn1,
      promptFile: workerPaths(legacyId).turnPrompt(1),
      background: true,
    });
    await writeTurnResultOnce(makeResult(legacyId, 1, "Turn 1 from session 1."));

    const settleTurn = async (workerId: string, seq: number) => ({
      worker: { ...worker, id: workerId, turnSeq: seq },
      result: makeResult(workerId, seq, `Turn ${seq} answer.`),
      formatted: `Worker persistent-qa [codex] completed:\nTurn ${seq} answer.`,
    });

    // A /new session created after turn 1 ignores turn 1 without claiming it.
    const newSession = createHarness({ headerTimestamp: new Date(tNewSession).toISOString() });
    createPiWatchExtension({ parentBlockId: "block-parent", isWorkerChild: false, settleTurn })(
      newSession.api,
    );
    await newSession.emit("session_start", { reason: "new" });
    expect(newSession.messages).toHaveLength(0);

    // Reloading the /new session keeps ignoring pre-existing turn 1 via its session header timestamp.
    await newSession.emit("session_start", { reason: "reload" });
    expect(newSession.messages).toHaveLength(0);

    // Resuming the original session (created before turn 1) still delivers undelivered turn 1 once.
    const resumedOriginal = createHarness({ headerTimestamp: new Date(t0).toISOString() });
    createPiWatchExtension({ parentBlockId: "block-parent", isWorkerChild: false, settleTurn })(
      resumedOriginal.api,
    );
    await resumedOriginal.emit("session_start", { reason: "resume" });
    expect(resumedOriginal.messages).toHaveLength(1);
    expect(resumedOriginal.messages[0]?.message.content).toContain("Turn 1 answer.");
    await resumedOriginal.emit("session_shutdown");

    // A new background turn (seq 2) started after the /new session header is delivered to the /new session.
    await writeWorker({ ...worker, turnSeq: 2 });
    await writeTurnPointer(legacyId, {
      seq: 2,
      startedAt: tTurn2,
      promptFile: workerPaths(legacyId).turnPrompt(2),
      background: true,
    });
    await writeTurnResultOnce(makeResult(legacyId, 2, "Turn 2 answer."));

    await newSession.emit("session_start", { reason: "reload" });
    expect(newSession.messages).toHaveLength(1);
    expect(newSession.messages[0]?.message.content).toContain("Turn 2 answer.");
    await newSession.emit("session_shutdown");
  });
});
