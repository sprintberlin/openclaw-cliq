import { describe, it, expect, vi } from "vitest";
import {
  startThinkingAnimation,
  resolveThinkingFrames,
} from "./thinking-animate.js";
import {
  DEFAULT_CLIQ_THINKING_ANIMATE_INTERVAL_MS,
  MAX_CLIQ_THINKING_ANIMATE_DURATION_MS,
  MIN_CLIQ_THINKING_ANIMATE_INTERVAL_MS,
} from "./client.js";
import type { CliqClient } from "./client.js";

interface FakeClient {
  edits: { chatId: string; messageId: string; text: string }[];
  chatIdResolves: { name: string; chatId: string | undefined }[];
  editMessage: (opts: {
    chatId: string;
    messageId: string;
    text: string;
  }) => Promise<{ messageId?: string; chatId?: string }>;
  resolveChannelChatId: (name: string) => Promise<string | undefined>;
}

function makeFakeClient(opts: {
  editFails?: boolean;
  channelChatId?: string | undefined;
} = {}): FakeClient & Pick<CliqClient, "editMessage" | "resolveChannelChatId"> {
  const edits: { chatId: string; messageId: string; text: string }[] = [];
  const chatIdResolves: { name: string; chatId: string | undefined }[] = [];
  return {
    edits,
    chatIdResolves,
    editMessage: vi.fn(async (o: { chatId: string; messageId: string; text: string }) => {
      edits.push(o);
      if (opts.editFails) throw new Error("edit rejected");
      return { messageId: o.messageId, chatId: o.chatId };
    }),
    resolveChannelChatId: vi.fn(async (name: string) => {
      const result = opts.channelChatId ?? undefined;
      chatIdResolves.push({ name, chatId: result });
      return result;
    }),
  };
}

/** A deterministic scheduler that advances on demand (no real timers). */
function makeFakeScheduler() {
  const queue: { id: number; fn: (() => void) | null; at: number }[] = [];
  let now = 0;
  let nextId = 1;
  return {
    now: () => now,
    setTimeout: vi.fn((fn: () => void, ms: number) => {
      const id = nextId++;
      queue.push({ id, fn, at: now + ms });
      return id;
    }),
    clearTimeout: vi.fn((handle: unknown) => {
      const id = handle as number;
      const job = queue.find((q) => q.id === id);
      if (job) job.fn = null; // mark cancelled; will be skipped when due
    }),
    /** Advance virtual time by `ms`, firing any due callbacks in order. */
    advance: (ms: number) => {
      const target = now + ms;
      // Process due jobs in scheduled order. New jobs added during a tick are
      // only fired if they fall at/below the target (recursive setTimeout).
      while (queue.length > 0) {
        queue.sort((a, b) => a.at - b.at || a.id - b.id);
        const job = queue[0];
        if (job.at > target) break;
        queue.shift();
        now = job.at;
        if (job.fn) job.fn();
      }
      now = target;
    },
    pending: () => queue.filter((q) => q.fn !== null).length,
    setNow: (t: number) => { now = t; },
  };
}

describe("resolveThinkingFrames (issue #86)", () => {
  it("returns null for mode 'off'", () => {
    expect(resolveThinkingFrames("off")).toBeNull();
  });

  it("returns the dots frames for 'dots'", () => {
    expect(resolveThinkingFrames("dots")).toEqual(["💭 .", "💭 ..", "💭 ..."]);
  });

  it("returns spinner frames prefixed with a fixed label for 'spinner'", () => {
    const frames = resolveThinkingFrames("spinner")!;
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.every((f) => f.endsWith("thinking…"))).toBe(true);
  });

  it("returns custom frames when ≥2 non-empty strings are provided", () => {
    expect(resolveThinkingFrames("custom", ["a", "b", "c"])).toEqual(["a", "b", "c"]);
  });

  it("returns null for 'custom' with fewer than 2 usable frames (nothing to cycle)", () => {
    expect(resolveThinkingFrames("custom", ["a"])).toBeNull();
    expect(resolveThinkingFrames("custom", [])).toBeNull();
    expect(resolveThinkingFrames("custom", ["", "  "])).toBeNull();
    expect(resolveThinkingFrames("custom")).toBeNull();
  });
});

describe("startThinkingAnimation (issue #86)", () => {
  it("returns null for mode 'off' (no animation)", () => {
    const fake = makeFakeClient();
    const anim = startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "off",
    });
    expect(anim).toBeNull();
  });

  it("returns null when frames collapse to a single frame (nothing to cycle)", () => {
    const fake = makeFakeClient();
    const anim = startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "custom",
      frames: ["only"],
    });
    expect(anim).toBeNull();
  });

  it("floors the interval to MIN_CLIQ_THINKING_ANIMATE_INTERVAL_MS", () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "dots",
      intervalMs: 50, // below the 800 ms floor
      scheduler: sched,
    });
    // The first setTimeout should be scheduled at the floored interval.
    expect(sched.setTimeout).toHaveBeenCalledWith(expect.any(Function), MIN_CLIQ_THINKING_ANIMATE_INTERVAL_MS);
  });

  it("uses the default interval when intervalMs is unset", () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "dots",
      scheduler: sched,
    });
    expect(sched.setTimeout).toHaveBeenCalledWith(expect.any(Function), DEFAULT_CLIQ_THINKING_ANIMATE_INTERVAL_MS);
  });

  it("advances one frame per interval via editMessage (DM with known chatId)", async () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    const frames = ["💭 .", "💭 ..", "💭 ..."];
    const anim = startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "custom",
      frames,
      intervalMs: 1000,
      scheduler: sched,
    });
    expect(anim).not.toBeNull();
    expect(fake.edits).toHaveLength(0); // no edit before the first tick
    sched.advance(1000);
    await vi.waitFor(() => expect(fake.edits).toHaveLength(1));
    expect(fake.edits[0].text).toBe(frames[1]); // frame 0 is the placeholder itself; first advance → frame 1
    sched.advance(1000);
    await vi.waitFor(() => expect(fake.edits).toHaveLength(2));
    expect(fake.edits[1].text).toBe(frames[2]);
    sched.advance(1000);
    await vi.waitFor(() => expect(fake.edits).toHaveLength(3));
    expect(fake.edits[2].text).toBe(frames[0]); // wraps around
  });

  it("stop() cancels the timer — no further frame edits (reply arrives)", async () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    const anim = startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "dots",
      intervalMs: 1000,
      scheduler: sched,
    })!;
    sched.advance(1000);
    await vi.waitFor(() => expect(fake.edits).toHaveLength(1));
    anim.stop();
    sched.advance(1000);
    sched.advance(1000);
    expect(fake.edits).toHaveLength(1); // stopped — no more edits
    expect(sched.pending()).toBe(0);
  });

  it("stop() drains a frame edit already in flight before handing off the draft (#211)", async () => {
    const sched = makeFakeScheduler();
    let releaseEdit: (() => void) | undefined;
    let editSettled = false;
    const editGate = new Promise<void>((resolve) => {
      releaseEdit = resolve;
    });
    const editMessage = vi.fn(async () => {
      await editGate;
      editSettled = true;
      return { messageId: "m1", chatId: "chat-1" };
    });
    const anim = startThinkingAnimation({
      client: {
        editMessage,
        resolveChannelChatId: vi.fn(async () => "chat-1"),
      },
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "dots",
      intervalMs: 1000,
      scheduler: sched,
    })!;

    sched.advance(1000);
    await vi.waitFor(() => expect(editMessage).toHaveBeenCalledOnce());
    let stopped = false;
    const stop = anim.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    releaseEdit?.();
    await stop;
    expect(editSettled).toBe(true);
    expect(sched.pending()).toBe(0);
  });

  it("stop() is idempotent", () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    const anim = startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "dots",
      scheduler: sched,
    })!;
    anim.stop();
    anim.stop(); // should not throw
    expect(sched.pending()).toBe(0);
  });

  it("a failed frame edit stops the animation and reports via onError (never breaks the turn)", async () => {
    const fake = makeFakeClient({ editFails: true });
    const sched = makeFakeScheduler();
    const errors: { kind: string }[] = [];
    const anim = startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "dots",
      intervalMs: 1000,
      onError: (_err, info) => errors.push(info),
      scheduler: sched,
    })!;
    sched.advance(1000);
    // The failed edit is async — let it settle.
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toEqual({ kind: "thinking-animate-frame" });
    expect(sched.pending()).toBe(0); // animation stopped
    anim.stop(); // idempotent — no throw
  });

  it("stops advancing after the max-duration cap (holds the last frame)", async () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    const cap = 2500;
    startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "dots",
      intervalMs: 1000,
      maxDurationMs: cap,
      scheduler: sched,
    });
    sched.advance(1000); // t=1000 → frame 1
    await vi.waitFor(() => expect(fake.edits).toHaveLength(1));
    sched.advance(1000); // t=2000 → frame 2
    await vi.waitFor(() => expect(fake.edits).toHaveLength(2));
    sched.advance(1000); // t=3000 > cap(2500) → stop, no edit
    expect(fake.edits).toHaveLength(2);
    expect(sched.pending()).toBe(0);
  });

  it("resolves the chat id lazily for a group post before the first edit", async () => {
    const fake = makeFakeClient({ channelChatId: "CT_dev_team" });
    const sched = makeFakeScheduler();
    startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1" }, // no chatId — group post
      to: "dev-team",
      isDm: false,
      mode: "dots",
      intervalMs: 1000,
      scheduler: sched,
    });
    sched.advance(1000);
    await vi.waitFor(() => expect(fake.edits).toHaveLength(1));
    expect(fake.chatIdResolves).toHaveLength(1);
    expect(fake.chatIdResolves[0]).toEqual({ name: "dev-team", chatId: "CT_dev_team" });
    expect(fake.edits[0].chatId).toBe("CT_dev_team");
  });

  it("stops animating when the group chat id cannot be resolved (no edit, no throw)", async () => {
    const fake = makeFakeClient({ channelChatId: undefined });
    const sched = makeFakeScheduler();
    startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1" },
      to: "dev-team",
      isDm: false,
      mode: "dots",
      intervalMs: 1000,
      scheduler: sched,
    });
    sched.advance(1000);
    await Promise.resolve(); // flush the resolveChannelChatId microtask
    expect(fake.edits).toHaveLength(0);
    expect(sched.pending()).toBe(0); // stopped
  });

  it("uses the max-duration cap default when maxDurationMs is unset", async () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    startThinkingAnimation({
      client: fake,
      draft: { messageId: "m1", chatId: "chat-1" },
      to: "u1",
      isDm: true,
      mode: "dots",
      intervalMs: 1000,
      scheduler: sched,
    });
    // Advance just past the cap — animation should stop.
    sched.advance(MAX_CLIQ_THINKING_ANIMATE_DURATION_MS + 1000);
    // The exact count depends on the cap/interval ratio; the key invariant is
    // that the animation stopped (no pending timer) and edits are bounded.
    await vi.waitFor(() => expect(sched.pending()).toBe(0));
    expect(fake.edits.length).toBeLessThanOrEqual(
      Math.ceil(MAX_CLIQ_THINKING_ANIMATE_DURATION_MS / 1000),
    );
  });
});
describe("startThinkingAnimation abort (issue #351)", () => {
  const baseOpts = {
    draft: { messageId: "m1", chatId: "chat-1" } as { messageId: string; chatId?: string },
    to: "u1",
    isDm: true,
    mode: "dots" as const,
    intervalMs: 1000,
  };

  it("returns null when the signal is already aborted (no timer, no listener)", () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    controller.abort();
    const anim = startThinkingAnimation({
      ...baseOpts,
      client: fake,
      signal: controller.signal,
      scheduler: sched,
    });
    expect(anim).toBeNull();
    expect(sched.setTimeout).not.toHaveBeenCalled();
    expect(addSpy).not.toHaveBeenCalled();
    expect(sched.pending()).toBe(0);
  });

  it("aborting before the first tick stops scheduling (no edits, no pending timer)", async () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    startThinkingAnimation({
      ...baseOpts,
      client: fake,
      signal: controller.signal,
      scheduler: sched,
    });
    expect(sched.pending()).toBe(1);
    controller.abort();
    expect(sched.clearTimeout).toHaveBeenCalled();
    expect(sched.pending()).toBe(0);
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    sched.advance(1000);
    sched.advance(1000);
    await Promise.resolve();
    expect(fake.edits).toHaveLength(0);
    expect(sched.pending()).toBe(0);
  });

  it("aborting while a frame is scheduled cancels it (no further edits after abort)", async () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    const controller = new AbortController();
    startThinkingAnimation({
      ...baseOpts,
      client: fake,
      signal: controller.signal,
      scheduler: sched,
    });
    sched.advance(1000);
    await vi.waitFor(() => expect(fake.edits).toHaveLength(1));
    expect(sched.pending()).toBe(1);
    const scheduledBeforeAbort = sched.setTimeout.mock.calls.length;
    controller.abort();
    expect(sched.pending()).toBe(0);
    sched.advance(1000);
    sched.advance(1000);
    await Promise.resolve();
    expect(fake.edits).toHaveLength(1);
    expect(sched.setTimeout).toHaveBeenCalledTimes(scheduledBeforeAbort);
    expect(sched.pending()).toBe(0);
  });

  it("aborting during the async chat-id lookup skips the edit and schedules nothing", async () => {
    const sched = makeFakeScheduler();
    const controller = new AbortController();
    let releaseLookup: (() => void) | undefined;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let lookupDone = false;
    const editMessage = vi.fn(async () => ({ messageId: "m1", chatId: "CT_dev_team" }));
    const resolveChannelChatId = vi.fn(async () => {
      await lookupGate;
      lookupDone = true;
      return "CT_dev_team";
    });
    startThinkingAnimation({
      client: { editMessage, resolveChannelChatId },
      draft: { messageId: "m1" },
      to: "dev-team",
      isDm: false,
      mode: "dots",
      intervalMs: 1000,
      signal: controller.signal,
      scheduler: sched,
    });
    sched.advance(1000);
    await vi.waitFor(() => expect(resolveChannelChatId).toHaveBeenCalledOnce());
    expect(editMessage).not.toHaveBeenCalled();
    controller.abort();
    expect(sched.pending()).toBe(0);
    releaseLookup?.();
    await vi.waitFor(() => expect(lookupDone).toBe(true));
    await Promise.resolve();
    await Promise.resolve();
    expect(editMessage).not.toHaveBeenCalled();
    expect(sched.setTimeout).toHaveBeenCalledTimes(1);
    expect(sched.pending()).toBe(0);
  });

  it("aborting during an in-flight frame edit: stop() still drains it and nothing is rescheduled", async () => {
    const sched = makeFakeScheduler();
    const controller = new AbortController();
    let releaseEdit: (() => void) | undefined;
    const editGate = new Promise<void>((resolve) => {
      releaseEdit = resolve;
    });
    let editSettled = false;
    const editMessage = vi.fn(async () => {
      await editGate;
      editSettled = true;
      return { messageId: "m1", chatId: "chat-1" };
    });
    const anim = startThinkingAnimation({
      client: { editMessage, resolveChannelChatId: vi.fn(async () => undefined) },
      ...baseOpts,
      signal: controller.signal,
      scheduler: sched,
    })!;
    sched.advance(1000);
    await vi.waitFor(() => expect(editMessage).toHaveBeenCalledOnce());
    controller.abort();
    let stopped = false;
    const stop = anim.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    releaseEdit?.();
    await stop;
    expect(editSettled).toBe(true);
    expect(editMessage).toHaveBeenCalledOnce();
    sched.advance(1000);
    sched.advance(1000);
    await Promise.resolve();
    expect(editMessage).toHaveBeenCalledOnce();
    expect(sched.setTimeout).toHaveBeenCalledTimes(1);
    expect(sched.pending()).toBe(0);
  });

  it("stop() detaches the abort listener so nothing leaks", async () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const anim = startThinkingAnimation({
      ...baseOpts,
      client: fake,
      signal: controller.signal,
      scheduler: sched,
    })!;
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
    await anim.stop();
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(removeSpy.mock.calls[0][1]).toBe(addSpy.mock.calls[0][1]);
    await anim.stop();
    expect(sched.pending()).toBe(0);
    expect(fake.edits).toHaveLength(0);
  });

  it("detaches the abort listener when the animation stops on its own (max-duration cap)", async () => {
    const fake = makeFakeClient();
    const sched = makeFakeScheduler();
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    startThinkingAnimation({
      ...baseOpts,
      client: fake,
      signal: controller.signal,
      scheduler: sched,
      maxDurationMs: 2500,
    });
    sched.advance(1000);
    await vi.waitFor(() => expect(fake.edits).toHaveLength(1));
    sched.advance(1000);
    await vi.waitFor(() => expect(fake.edits).toHaveLength(2));
    sched.advance(1000);
    expect(fake.edits).toHaveLength(2);
    expect(sched.pending()).toBe(0);
    expect(removeSpy).toHaveBeenCalledWith("abort", addSpy.mock.calls[0][1]);
    expect(fake.chatIdResolves).toHaveLength(0);
  });
});
