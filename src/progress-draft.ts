import {
  createChannelProgressDraftCompositor,
  resolveChannelStreamingPreviewCommandText,
  resolveChannelStreamingProgressNarration,
  type AgentPlanStep,
  type ChannelProgressDraftCompositorSnapshot,
} from "openclaw/plugin-sdk/channel-outbound";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import type { CliqStreamingMode } from "./client.js";

type CompositorParams = Parameters<typeof createChannelProgressDraftCompositor>[0];
type CompositorParamsCompat = CompositorParams & {
  /** OpenClaw 2026.10.x: keep one public operation/task status when the rolling tool log is hidden by default. */
  showWorkStatus?: boolean;
  /** OpenClaw 2026.10.x: prefix rolling tool rows with Core's text glyphs when toolProgress is enabled. */
  toolIcons?: boolean;
};
type Compositor = ReturnType<typeof createChannelProgressDraftCompositor>;
type ToolStartPayload = Parameters<NonNullable<GetReplyOptions["onToolStart"]>>[0];
type ItemEventPayload = Parameters<NonNullable<GetReplyOptions["onItemEvent"]>>[0];
type PlanUpdatePayload = Parameters<NonNullable<GetReplyOptions["onPlanUpdate"]>>[0];
type ApprovalEventPayload = Parameters<NonNullable<GetReplyOptions["onApprovalEvent"]>>[0];
type CommandOutputPayload = Parameters<NonNullable<GetReplyOptions["onCommandOutput"]>>[0];
type PatchSummaryPayload = Parameters<NonNullable<GetReplyOptions["onPatchSummary"]>>[0];
type ReasoningStreamPayload = Parameters<NonNullable<GetReplyOptions["onReasoningStream"]>>[0];

export type CliqProgressDraftSink = CompositorParams["update"];

export interface CliqProgressDraftControllerOptions {
  mode: CliqStreamingMode;
  entry: NonNullable<CompositorParams["entry"]>;
  seed: string;
  update: CliqProgressDraftSink;
  deleteCurrent?: CompositorParams["deleteCurrent"];
  active?: boolean;
  /**
   * When true (unmentioned always-on channel turns without an eager
   * placeholder, issue #382), stay completely silent during the model's
   * screening phase: tool calls, non-preamble items, and reasoning streams
   * alone do NOT start the draft timer or post anything. The draft is created
   * only on the first answer-directed commitment event (plan, approval,
   * command output, patch summary, narration, or complete preamble); once
   * committed, subsequent tool/item/reasoning events update that same draft.
   */
  deferUntilCommitment?: boolean;
  onPartialReply?: GetReplyOptions["onPartialReply"];
  reasoningVisible?: boolean;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

export interface CliqProgressDraftReplyOptions
  extends Pick<
    GetReplyOptions,
    | "suppressDefaultToolProgressMessages"
    | "preserveProgressCallbackStartOrder"
    | "onVerboseProgressVisibility"
    | "onPartialReply"
    | "onReasoningStream"
    | "streamReasoningInNonStreamModes"
    | "onToolStart"
    | "onItemEvent"
    | "onPlanUpdate"
    | "onApprovalEvent"
    | "onCommandOutput"
    | "onPatchSummary"
    | "onNarrationUpdate"
    | "onProgressNarratorLifecycle"
    | "onQueuedFollowupAdmitted"
    | "onQueuedFollowupSettled"
    | "commentaryProgressEnabled"
    | "progressPreambleEnabled"
    | "commentaryPayloadsEnabled"
    | "isProgressDraftVisible"
    | "narrationHideCommandText"
  > {}

export interface CliqProgressDraftController {
  readonly hasStarted: boolean;
  buildReplyOptions(): CliqProgressDraftReplyOptions;
  getSnapshot(): ChannelProgressDraftCompositorSnapshot;
  start(): Promise<void>;
  markFinalReplyStarted(): void;
  markFinalReplyDelivered(): void;
  beginNewTurn(): boolean;
  cancel(): void;
}

function isSilentReplyToken(text: string): boolean {
  const normalized = text.trim().toUpperCase();
  return normalized === "NO_REPLY" || "NO_REPLY".startsWith(normalized);
}

export function createCliqProgressDraftController(
  options: CliqProgressDraftControllerOptions,
): CliqProgressDraftController {
  const progressMode = options.mode === "progress";
  const progressActive = progressMode && options.active !== false;
  const deferUntilCommitment = progressActive && options.deferUntilCommitment === true;
  let committed = !deferUntilCommitment;
  let verboseProgressActive = () => false;
  let finalReplyStarted = false;
  let finalReplyDelivered = false;
  let narratorLifecycle: { beginTurn: () => void; stopTurn: () => void } | undefined;
  let compositor: Compositor;

  const canPushProgress = () =>
    progressActive &&
    committed &&
    !verboseProgressActive() &&
    !finalReplyStarted &&
    !finalReplyDelivered;

  const canCommitProgress = () =>
    progressActive &&
    !verboseProgressActive() &&
    !finalReplyStarted &&
    !finalReplyDelivered;

  const ensureDraftStartedAfterCommit = async () => {
    if (deferUntilCommitment && !compositor.hasStarted && canPushProgress()) {
      await compositor.start();
    }
  };

  const compositorParams: CompositorParamsCompat = {
    entry: options.entry,
    mode: options.mode,
    active: progressActive,
    seed: options.seed,
    showWorkStatus: true,
    toolIcons: true,
    reasoningGate: options.reasoningVisible === true,
    reasoningLinePrefix: "🧠 ",
    commentaryLinePrefix: "💬 ",
    commentaryItalics: false,
    update: async (text, updateOptions) => {
      if (!canPushProgress()) return false;
      return await options.update(text, updateOptions);
    },
    deleteCurrent: options.deleteCurrent,
    setTimeoutFn: options.setTimeoutFn,
    clearTimeoutFn: options.clearTimeoutFn,
  };
  compositor = createChannelProgressDraftCompositor(compositorParams);

  const pushToolStart = async (payload: ToolStartPayload) =>
    canPushProgress() ? await compositor.pushToolEvent(payload) : false;

  const pushItemEvent = async (payload: ItemEventPayload) => {
    if (payload.kind !== "preamble") {
      return canPushProgress() ? await compositor.pushItemEvent(payload) : false;
    }
    // Match Core 2026.10.x `isCompleteAgentPreamble`: skip incomplete streaming
    // preamble updates while preserving empty-text retraction and phase-less/end events.
    const trimmed = payload.progressText?.trim() ?? "";
    if (
      trimmed &&
      (payload.phase === "start" || payload.phase === "update")
    ) {
      return false;
    }
    if (!committed) {
      // An empty preamble (retraction) or NO_REPLY token never commits an
      // unmentioned always-on turn out of screening (#382).
      if (!canCommitProgress() || !trimmed || isSilentReplyToken(trimmed)) {
        return false;
      }
      committed = true;
    }
    if (!canPushProgress()) return false;
    let rendered = await compositor.pushPreambleHeadline(payload.progressText, {
      itemId: payload.itemId,
    });
    if (compositor.commentaryProgressEnabled) {
      rendered =
        (await compositor.pushCommentaryProgress(payload.progressText, {
          itemId: payload.itemId,
        })) || rendered;
    }
    await ensureDraftStartedAfterCommit();
    return rendered;
  };

  const pushPlanUpdate = async (payload: PlanUpdatePayload) => {
    if (payload.phase !== "update") return false;
    const hasPlanContent =
      (Array.isArray(payload.steps) && payload.steps.length > 0) ||
      Boolean(payload.explanation?.trim());
    if (!committed) {
      if (!canCommitProgress() || !hasPlanContent) return false;
      committed = true;
    }
    if (!canPushProgress()) return false;
    return await compositor.pushPlanProgress(payload.steps as AgentPlanStep[] | undefined, {
      explanation: payload.explanation,
    });
  };

  const pushApprovalEvent = async (payload: ApprovalEventPayload) => {
    if (payload.phase !== "requested") return false;
    if (!committed) {
      if (!canCommitProgress()) return false;
      committed = true;
    }
    if (!canPushProgress()) return false;
    const rendered = await compositor.pushApprovalEvent(payload);
    await ensureDraftStartedAfterCommit();
    return rendered;
  };

  const pushCommandOutput = async (payload: CommandOutputPayload) => {
    if (payload.phase !== "end") return false;
    if (!committed) {
      if (!canCommitProgress()) return false;
      committed = true;
    }
    if (!canPushProgress()) return false;
    const rendered = await compositor.pushCommandOutputEvent(payload);
    await ensureDraftStartedAfterCommit();
    return rendered;
  };

  const pushPatchSummary = async (payload: PatchSummaryPayload) => {
    if (payload.phase !== "end") return false;
    if (!committed) {
      if (!canCommitProgress()) return false;
      committed = true;
    }
    if (!canPushProgress()) return false;
    const rendered = await compositor.pushPatchEvent(payload);
    await ensureDraftStartedAfterCommit();
    return rendered;
  };

  const pushReasoning = async (payload: ReasoningStreamPayload) => {
    if (!canPushProgress() || options.reasoningVisible !== true) return false;
    return await compositor.pushReasoningProgress(payload.text, {
      snapshot: payload.isReasoningSnapshot === true,
    });
  };

  const narrationEnabled =
    progressMode && resolveChannelStreamingProgressNarration(options.entry);
  const cancel = () => {
    narratorLifecycle?.stopTurn();
    compositor.suppress();
    compositor.cancel();
  };

  const buildReplyOptions = (): CliqProgressDraftReplyOptions => ({
    suppressDefaultToolProgressMessages:
      progressMode && compositor.suppressDefaultToolProgressMessages,
    preserveProgressCallbackStartOrder: progressMode ? true : undefined,
    onVerboseProgressVisibility: progressMode
      ? (isActive) => {
          verboseProgressActive = isActive;
        }
      : undefined,
    onPartialReply:
      options.mode === "partial" ? options.onPartialReply : undefined,
    onReasoningStream:
      progressMode && options.reasoningVisible === true ? pushReasoning : undefined,
    streamReasoningInNonStreamModes:
      progressMode && options.reasoningVisible === true ? true : undefined,
    onToolStart: progressMode ? pushToolStart : undefined,
    onItemEvent: progressMode ? pushItemEvent : undefined,
    onPlanUpdate: progressMode ? pushPlanUpdate : undefined,
    onApprovalEvent: progressMode ? pushApprovalEvent : undefined,
    onCommandOutput: progressMode ? pushCommandOutput : undefined,
    onPatchSummary: progressMode ? pushPatchSummary : undefined,
    onNarrationUpdate: narrationEnabled
      ? async (payload) => {
          const text = payload.text?.trim() ?? "";
          if (!committed) {
            if (!canCommitProgress() || !text || isSilentReplyToken(text)) return;
            committed = true;
          }
          if (!canPushProgress()) return;
          await compositor.pushNarrationProgress(payload.text);
          await ensureDraftStartedAfterCommit();
        }
      : undefined,
    onProgressNarratorLifecycle: narrationEnabled
      ? (lifecycle) => {
          narratorLifecycle = lifecycle;
        }
      : undefined,
    onQueuedFollowupAdmitted: progressMode
      ? () => {
          finalReplyStarted = false;
          finalReplyDelivered = false;
          committed = !deferUntilCommitment;
          if (compositor.beginNewTurn({ force: true })) narratorLifecycle?.beginTurn();
        }
      : undefined,
    onQueuedFollowupSettled: progressMode ? cancel : undefined,
    commentaryProgressEnabled:
      progressMode && compositor.commentaryProgressEnabled ? true : undefined,
    progressPreambleEnabled: progressMode ? true : undefined,
    commentaryPayloadsEnabled:
      progressMode && compositor.commentaryProgressEnabled ? true : undefined,
    isProgressDraftVisible: progressMode ? () => compositor.isVisible : undefined,
    narrationHideCommandText:
      narrationEnabled &&
      resolveChannelStreamingPreviewCommandText(options.entry) === "status"
        ? true
        : undefined,
  });

  return {
    get hasStarted() {
      return compositor.hasStarted;
    },
    buildReplyOptions,
    getSnapshot: () => compositor.getSnapshot(),
    start: async () => {
      if (deferUntilCommitment && !committed) return;
      await compositor.start();
    },
    markFinalReplyStarted: () => {
      if (finalReplyStarted) return;
      finalReplyStarted = true;
      compositor.markFinalReplyStarted();
      narratorLifecycle?.stopTurn();
    },
    markFinalReplyDelivered: () => {
      if (finalReplyDelivered) return;
      finalReplyDelivered = true;
      compositor.markFinalReplyDelivered();
    },
    beginNewTurn: () => {
      finalReplyStarted = false;
      finalReplyDelivered = false;
      committed = !deferUntilCommitment;
      const began = compositor.beginNewTurn({ force: true });
      if (began) narratorLifecycle?.beginTurn();
      return began;
    },
    cancel,
  };
}
