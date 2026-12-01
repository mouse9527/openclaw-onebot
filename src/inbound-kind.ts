// M-350: ambient room events for OneBot groups.
//
// OpenClaw's own channels (Discord / Slack / Telegram) classify every inbound message with
// `classifyChannelInboundEvent`. With `messages.groupChat.unmentionedInbound: "room_event"`,
// unmentioned group chatter becomes a quiet room event: it lands in the session as context and
// the room stays silent unless the agent calls `message(action=send)` itself. Mentions, text
// control commands and abort requests stay user requests. Direct messages are never room events.
//
// The SDK helpers are loaded lazily, the same way `formatInboundEnvelope` is in gateway.ts, so the
// plugin keeps loading on hosts whose runtime surface does not expose them.
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import type * as ChannelInbound from "openclaw/plugin-sdk/channel-inbound";
import type * as CommandDetection from "openclaw/plugin-sdk/command-detection";
import type * as CommandPrimitives from "openclaw/plugin-sdk/command-primitives-runtime";

export type OneBotInboundEventKind = "user_request" | "room_event";

export interface InboundKindSdk {
  classifyChannelInboundEvent: typeof ChannelInbound.classifyChannelInboundEvent;
  resolveUnmentionedGroupInboundPolicy: typeof ChannelInbound.resolveUnmentionedGroupInboundPolicy;
  hasControlCommand: typeof CommandDetection.hasControlCommand;
  isAbortRequestText: typeof CommandPrimitives.isAbortRequestText;
}

let sdkPromise: Promise<InboundKindSdk> | undefined;

async function loadSdk(): Promise<InboundKindSdk> {
  if (!sdkPromise) {
    sdkPromise = Promise.all([
      import("openclaw/plugin-sdk/channel-inbound"),
      import("openclaw/plugin-sdk/command-detection"),
      import("openclaw/plugin-sdk/command-primitives-runtime"),
    ]).then(([inbound, detection, primitives]) => ({
      classifyChannelInboundEvent: inbound.classifyChannelInboundEvent,
      resolveUnmentionedGroupInboundPolicy: inbound.resolveUnmentionedGroupInboundPolicy,
      hasControlCommand: detection.hasControlCommand,
      isAbortRequestText: primitives.isAbortRequestText,
    }));
    // Do not cache a failed import: the next message retries.
    sdkPromise.catch(() => {
      sdkPromise = undefined;
    });
  }
  return sdkPromise;
}

export interface ResolveInboundKindParams {
  cfg: OpenClawConfig;
  agentId?: string;
  isGroup: boolean;
  wasMentioned: boolean;
  text: string;
}

/** Pure classification with an explicit SDK (exported for tests). */
export function classifyOneBotInbound(sdk: InboundKindSdk, params: ResolveInboundKindParams): OneBotInboundEventKind {
  return sdk.classifyChannelInboundEvent({
    conversation: { kind: params.isGroup ? "group" : "direct" },
    unmentionedGroupPolicy: sdk.resolveUnmentionedGroupInboundPolicy({ cfg: params.cfg, agentId: params.agentId }),
    wasMentioned: params.wasMentioned,
    hasControlCommand: sdk.hasControlCommand(params.text, params.cfg),
    hasAbortRequest: sdk.isAbortRequestText(params.text),
    commandSource: "text",
  });
}

/**
 * Returns the inbound event kind, or `null` when the message must be dropped.
 *
 * Direct messages and group messages that mention the bot never need the SDK: they are user
 * requests. If the SDK cannot be loaded, unmentioned group messages are dropped (logged by the
 * caller) instead of falling back to `user_request`, which would make the bot answer every line
 * of group chatter.
 */
export async function resolveOneBotInboundEventKind(
  params: ResolveInboundKindParams,
  load: () => Promise<InboundKindSdk> = loadSdk,
): Promise<OneBotInboundEventKind | null> {
  if (!params.isGroup || params.wasMentioned) {
    return "user_request";
  }
  try {
    return classifyOneBotInbound(await load(), params);
  } catch {
    return null;
  }
}
