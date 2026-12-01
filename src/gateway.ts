import WebSocket from "ws";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import type * as ChannelInbound from "openclaw/plugin-sdk/channel-inbound";
import type {
  ResolvedOneBotAccount,
  OneBotEvent,
  OneBotMessageEvent,
  OneBotMessageSegment,
  OneBotNoticeEvent,
} from "./types.js";
import { getOneBotRuntime } from "./runtime.js";
import { reactToMessage, sendText as sendOutboundText, sendImage, sendRecord } from "./outbound.js";
import { cleanupVoiceFiles, processVoiceSegments } from "./voice.js";
import { resolveOneBotInboundEventKind } from "./inbound-kind.js";
export {
  cleanupVoiceFiles,
  convertAmrToMp3,
  convertSilkToMp3,
  downloadVoiceFile,
  ensureVoiceTmpDir,
  isAmrFormat,
  isSilkFormat,
  processVoiceSegments,
} from "./voice.js";

// Reconnect configuration. M-362: no attempt cap -- a long-running gateway must keep
// retrying (capped at 60 s between attempts) instead of going silent after ~100 tries.
const RECONNECT_DELAYS = [1000, 2000, 5000, 10000, 30000, 60000];

const POKE_TEXT = "[戳一戳] 戳了戳你";

type FormatInboundEnvelope = typeof ChannelInbound.formatInboundEnvelope;
let sdkFormatInboundEnvelope: FormatInboundEnvelope | undefined;

/**
 * `channel.reply.formatInboundEnvelope` is no longer on the plugin runtime surface in
 * OpenClaw 2026.11.x (it moved to the `openclaw/plugin-sdk/channel-inbound` export).
 * Older hosts still expose the runtime method, so prefer it when present and load the
 * SDK export lazily otherwise.
 */
async function resolveFormatInboundEnvelope(reply: unknown): Promise<FormatInboundEnvelope> {
  const fromRuntime = (reply as { formatInboundEnvelope?: FormatInboundEnvelope } | undefined)?.formatInboundEnvelope;
  if (typeof fromRuntime === "function") return fromRuntime;
  if (!sdkFormatInboundEnvelope) {
    sdkFormatInboundEnvelope = (await import("openclaw/plugin-sdk/channel-inbound")).formatInboundEnvelope;
  }
  return sdkFormatInboundEnvelope;
}

// Message batching — aligned with telegram text fragment gap
const BATCH_GAP_MS = 1500;
const BATCH_MAX_MESSAGES = 12;
const BATCH_MAX_CHARS = 50000;

export interface GatewayContext {
  account: ResolvedOneBotAccount;
  abortSignal: AbortSignal;
  cfg: OpenClawConfig;
  onReady?: (data: unknown) => void;
  onError?: (error: Error) => void;
  log?: {
    info: (msg: string) => void;
    error: (msg: string) => void;
    debug?: (msg: string) => void;
  };
}

// ── Text / image extraction ──

export function extractText(segments: OneBotMessageSegment[]): string {
  return segments
    .filter((seg) => seg.type === "text")
    .map((seg) => String(seg.data.text ?? ""))
    .join("");
}

export function extractImages(segments: OneBotMessageSegment[]): string[] {
  return segments
    .filter((seg) => seg.type === "image")
    .map((seg) => String(seg.data.url ?? seg.data.file ?? ""))
    .filter(Boolean);
}

export function extractRecordSegments(segments: OneBotMessageSegment[]): OneBotMessageSegment[] {
  return segments.filter((seg) => seg.type === "record");
}

/**
 * True when the message @-mentions the bot itself (array segments, or a CQ-code
 * raw_message as a fallback). `[CQ:at,qq=all]` does not count.
 */
export function isMentioningSelf(event: Pick<OneBotMessageEvent, "message" | "raw_message" | "self_id">): boolean {
  const self = String(event.self_id ?? "");
  if (!self) return false;
  if (Array.isArray(event.message)) {
    if (event.message.some((seg) => seg?.type === "at" && String(seg.data?.qq ?? "") === self)) {
      return true;
    }
  }
  const raw = typeof event.raw_message === "string" ? event.raw_message : "";
  return raw.includes(`[CQ:at,qq=${self}]`) || raw.includes(`[CQ:at,qq=${self},`);
}

/**
 * A poke (`notice.notify.poke`) aimed at the bot becomes a synthetic message so the
 * agent can react to it like to an @-mention. Pokes at other members return null.
 */
export function pokeToMessageEvent(notice: OneBotNoticeEvent): OneBotMessageEvent | null {
  if (notice.notice_type !== "notify" || notice.sub_type !== "poke") return null;
  const self = String(notice.self_id ?? "");
  const target = String(notice.target_id ?? "");
  const userId = Number(notice.user_id);
  if (!self || target !== self || !Number.isFinite(userId) || String(userId) === self) return null;
  const groupId = notice.group_id == null ? undefined : Number(notice.group_id);
  return {
    post_type: "message",
    message_type: groupId ? "group" : "private",
    sub_type: "poke",
    message_id: 0,
    user_id: userId,
    ...(groupId ? { group_id: groupId } : {}),
    message: [{ type: "text", data: { text: POKE_TEXT } }],
    raw_message: POKE_TEXT,
    sender: { user_id: userId },
    self_id: notice.self_id,
    time: notice.time,
  };
}

// ── Message batching ──

interface BufferedMessage {
  event: OneBotMessageEvent;
  text: string;
  images: string[];
  recordSegments: OneBotMessageSegment[];
  /** @-mentioned the bot (or poked it) */
  mentioned: boolean;
  /** MessageSid for the inbound context (synthetic for pokes) */
  sid: string;
}

interface ChatBatch {
  messages: BufferedMessage[];
  timer: ReturnType<typeof setTimeout>;
  totalChars: number;
}

export function resolveInboundCommandAuthorization(params: {
  pluginRuntime: ReturnType<typeof getOneBotRuntime>;
  cfg: OpenClawConfig;
  allowFrom?: string[];
  peerId: string;
}): boolean {
  const { pluginRuntime, cfg, allowFrom, peerId } = params;
  const hasAllowFrom = Array.isArray(allowFrom) && allowFrom.length > 0;
  const senderAllowedForCommands = hasAllowFrom
    && allowFrom.some((pattern) => peerId === pattern || pattern === "*");
  const resolveCommandAuthorized =
    pluginRuntime.channel.commands?.resolveCommandAuthorizedFromAuthorizers;

  if (typeof resolveCommandAuthorized !== "function") {
    return senderAllowedForCommands;
  }

  return resolveCommandAuthorized({
    // `commands.useAccessGroups` left the typed config in OpenClaw 2026.11.x; read it
    // loosely so an explicit `false` from an older config is still honoured.
    useAccessGroups: (cfg.commands as { useAccessGroups?: boolean } | undefined)?.useAccessGroups !== false,
    authorizers: [
      {
        configured: hasAllowFrom,
        allowed: senderAllowedForCommands,
      },
    ],
    modeWhenAccessGroupsOff: hasAllowFrom ? "configured" : "deny",
  });
}

// ── Gateway ──

export async function startGateway(ctx: GatewayContext): Promise<void> {
  const { account, abortSignal, cfg, onReady, onError, log } = ctx;

  if (!account.wsUrl) {
    throw new Error("OneBot not configured (missing wsUrl)");
  }

  let reconnectAttempts = 0;
  let isAborted = false;
  const requireMention = account.requireMention !== false;
  const replyOnError = account.replyOnError === true;
  const voiceEnabled = account.voiceEnabled === true;
  let currentWs: WebSocket | null = null;
  let isConnecting = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // Per-chat message batch buffers
  const chatBatches = new Map<string, ChatBatch>();

  abortSignal.addEventListener("abort", () => {
    isAborted = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    // Flush all pending batches
    for (const [key, batch] of chatBatches) {
      clearTimeout(batch.timer);
      chatBatches.delete(key);
    }
    cleanup();
  });

  const cleanup = () => {
    if (currentWs && (currentWs.readyState === WebSocket.OPEN || currentWs.readyState === WebSocket.CONNECTING)) {
      currentWs.close();
    }
    currentWs = null;
  };

  const getReconnectDelay = () => {
    const idx = Math.min(reconnectAttempts, RECONNECT_DELAYS.length - 1);
    return RECONNECT_DELAYS[idx];
  };

  const scheduleReconnect = (customDelay?: number) => {
    if (isAborted) {
      return;
    }

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const delay = customDelay ?? getReconnectDelay();
    reconnectAttempts++;
    log?.info(`[onebot:${account.accountId}] Reconnecting in ${delay}ms (attempt ${reconnectAttempts})`);

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!isAborted) {
        connect();
      }
    }, delay);
  };

  const connect = async () => {
    if (isConnecting) {
      log?.debug?.(`[onebot:${account.accountId}] Already connecting, skip`);
      return;
    }
    isConnecting = true;

    try {
      cleanup();

      const wsUrl = account.wsUrl;
      const wsOptions: WebSocket.ClientOptions = {};

      // M-362: send the token as a Bearer header (OneBot v11 standard) instead of an
      // ?access_token= query string, which ends up in proxy / access logs.
      if (account.accessToken) {
        wsOptions.headers = { Authorization: `Bearer ${account.accessToken}` };
      }

      log?.info(`[onebot:${account.accountId}] Connecting to ${wsUrl}`);

      const ws = new WebSocket(wsUrl, wsOptions);
      currentWs = ws;

      const pluginRuntime = getOneBotRuntime();

      // ── Dispatch a (possibly batched) set of messages ──

      const dispatchMessages = async (batchKey: string, messages: BufferedMessage[]) => {
        if (messages.length === 0) return;

        const first = messages[0];
        const last = messages[messages.length - 1];
        const event = first.event;
        const isGroup = event.message_type === "group";
        const senderId = String(event.user_id);
        const senderName = event.sender.card || event.sender.nickname || senderId;

        // Combine text, images, and record segments from all buffered messages
        const combinedText = messages.map((m) => m.text).filter(Boolean).join("\n");
        const combinedImages = messages.flatMap((m) => m.images);
        const combinedRecordSegs = messages.flatMap((m) => m.recordSegments);

        if (messages.length > 1) {
          log?.info(
            `[onebot:${account.accountId}] Batched ${messages.length} messages from ${senderName}: ${combinedText.slice(0, 100)}`,
          );
        }

        pluginRuntime.channel.activity.record({
          channel: "onebot",
          accountId: account.accountId,
          direction: "inbound",
        });

        const peerId = isGroup ? `group:${event.group_id}` : `private:${senderId}`;

        const route = pluginRuntime.channel.routing.resolveAgentRoute({
          cfg,
          channel: "onebot",
          accountId: account.accountId,
          peer: {
            kind: isGroup ? "group" : "direct",
            id: peerId,
          },
        });

        const envelopeOptions = pluginRuntime.channel.reply.resolveEnvelopeFormatOptions(cfg);

        // Process voice segments → download, convert SILK, get local paths.
        // M-362: off unless voiceEnabled -- the pipeline fetches peer-supplied URLs,
        // reads peer-supplied local paths and shells out to ffmpeg / `uv run --with pilk`.
        const voiceMedia = voiceEnabled ? await processVoiceSegments(combinedRecordSegs, log) : [];
        const voiceFilePaths = voiceMedia.map((v) => v.path);

        // Build text body — images as placeholders, voice handled via MediaPath
        let attachmentInfo = "";
        for (const img of combinedImages) {
          attachmentInfo += `\n[Image: ${img}]`;
        }
        if (voiceMedia.length > 0) {
          attachmentInfo += "\n<media:audio>";
        } else if (combinedRecordSegs.length > 0) {
          // Voice download/conversion failed — add text placeholder
          attachmentInfo += "\n[语音]";
        }

        const userContent = combinedText + attachmentInfo;

        const formatEnvelope = await resolveFormatInboundEnvelope(pluginRuntime.channel.reply);
        const wasMentioned = messages.some((m) => m.mentioned);
        const body = formatEnvelope({
          channel: "OneBot",
          from: senderName,
          timestamp: last.event.time * 1000,
          body: userContent,
          chatType: isGroup ? "group" : "direct",
          sender: {
            id: senderId,
            name: senderName,
          },
          envelope: envelopeOptions,
          ...(combinedImages.length > 0 ? { imageUrls: combinedImages } : {}),
        });

        const fromAddress = isGroup
          ? `onebot:group:${event.group_id}`
          : `onebot:private:${senderId}`;
        const toAddress = fromAddress;
        const commandAuthorized = resolveInboundCommandAuthorization({
          pluginRuntime,
          cfg,
          allowFrom: account.allowFrom,
          peerId,
        });

        // M-350: unmentioned group chatter becomes a quiet room event when
        // messages.groupChat.unmentionedInbound is "room_event" (and requireMention is off).
        const inboundEventKind = await resolveOneBotInboundEventKind({
          cfg,
          agentId: route.agentId,
          isGroup,
          wasMentioned,
          text: combinedText,
        });
        if (inboundEventKind === null) {
          log?.error(
            `[onebot:${account.accountId}] Dropping unmentioned group message from ${peerId}: inbound event classifier unavailable`,
          );
          cleanupVoiceFiles(voiceFilePaths);
          return;
        }
        const isRoomEvent = inboundEventKind === "room_event";

        // Build media payload for the platform's unified audio pipeline
        const mediaPayload: Record<string, unknown> = {};
        if (voiceMedia.length > 0) {
          mediaPayload.MediaPath = voiceMedia[0].path;
          mediaPayload.MediaType = voiceMedia[0].contentType;
          mediaPayload.MediaUrl = voiceMedia[0].path;
          if (voiceMedia.length > 1) {
            mediaPayload.MediaPaths = voiceMedia.map((v) => v.path);
            mediaPayload.MediaTypes = voiceMedia.map((v) => v.contentType);
            mediaPayload.MediaUrls = voiceMedia.map((v) => v.path);
          }
        }

        const ctxPayload = pluginRuntime.channel.reply.finalizeInboundContext({
          Body: body,
          RawBody: combinedText,
          CommandBody: combinedText,
          From: fromAddress,
          To: toAddress,
          SessionKey: route.sessionKey,
          AccountId: route.accountId,
          ChatType: isGroup ? "group" : "direct",
          SenderId: senderId,
          SenderName: senderName,
          Provider: "onebot",
          Surface: "onebot",
          MessageSid: last.sid,
          Timestamp: last.event.time * 1000,
          CommandAuthorized: commandAuthorized,
          CommandSource: "text",
          ...(isGroup ? { WasMentioned: wasMentioned } : {}),
          InboundEventKind: inboundEventKind,
          OriginatingChannel: "onebot",
          OriginatingTo: toAddress,
          ...mediaPayload,
        });

        log?.info(
          `[onebot:${account.accountId}] ctxPayload: From=${fromAddress}, SessionKey=${route.sessionKey}, ChatType=${isGroup ? "group" : "direct"}, kind=${inboundEventKind}, hasAudio=${voiceMedia.length > 0}`,
        );

        const sendErrorMessage = async (errorText: string) => {
          // M-362: internal errors stay in the log unless replyOnError is set.
          if (!replyOnError) return;
          try {
            await sendOutboundText({ to: fromAddress, text: errorText, account });
          } catch (sendErr) {
            log?.error(`[onebot:${account.accountId}] Failed to send error message: ${sendErr}`);
          }
        };

        try {
          const messagesConfig = pluginRuntime.channel.reply.resolveEffectiveMessagesConfig(cfg, route.agentId);

          let hasResponse = false;
          const responseTimeout = 90000;
          let timeoutId: ReturnType<typeof setTimeout> | null = null;

          // Room events are silent by default (the agent posts only via the message tool), so
          // "no reply within 90 s" is the normal outcome there, not a timeout.
          const timeoutPromise = isRoomEvent
            ? null
            : new Promise<void>((_, reject) => {
                timeoutId = setTimeout(() => {
                  if (!hasResponse) reject(new Error("Response timeout"));
                }, responseTimeout);
              });

          const dispatchPromise = pluginRuntime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
            ctx: ctxPayload,
            cfg,
            dispatcherOptions: {
              responsePrefix: messagesConfig.responsePrefix,
              deliver: async (
                payload: { text?: string; mediaUrls?: string[]; mediaUrl?: string; isError?: boolean },
                info: { kind: string },
              ) => {
                hasResponse = true;
                if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }

                log?.info(
                  `[onebot:${account.accountId}] deliver(${info.kind}): textLen=${payload.text?.length ?? 0}${payload.isError ? " isError" : ""}`,
                );

                // M-350: host error notices ("OpenClaw couldn't finish this request ...") are for
                // operators, not for the chat. Same rule as sendErrorMessage: log unless replyOnError.
                if (payload.isError === true && !replyOnError) {
                  log?.error(
                    `[onebot:${account.accountId}] Suppressed error reply to ${fromAddress}: ${(payload.text ?? "").slice(0, 200)}`,
                  );
                  return;
                }

                let replyText = payload.text ?? "";
                let audioSendFailed = false;

                const mediaPaths: string[] = [];
                if (payload.mediaUrls?.length) mediaPaths.push(...payload.mediaUrls);
                if (payload.mediaUrl && !mediaPaths.includes(payload.mediaUrl)) {
                  mediaPaths.push(payload.mediaUrl);
                }

                const AUDIO_EXTS = new Set([".mp3", ".ogg", ".wav", ".m4a", ".flac", ".aac", ".opus", ".amr", ".silk"]);
                for (const mediaPath of mediaPaths) {
                  const ext = mediaPath.toLowerCase().replace(/.*(\.[^.]+)$/, "$1");
                  try {
                    const targetType = isGroup ? "group" as const : "private" as const;
                    const targetId = isGroup ? event.group_id! : event.user_id;
                    if (AUDIO_EXTS.has(ext)) {
                      const result = await sendRecord(account, targetType, targetId, mediaPath);
                      const sentId = (result.data as { message_id?: number } | null)?.message_id;
                      log?.info(`[onebot:${account.accountId}] Sent voice: ${mediaPath}${sentId != null ? ` message_id=${sentId}` : ''}`);
                    } else {
                      const result = await sendImage(account, targetType, targetId, mediaPath);
                      const sentId = (result.data as { message_id?: number } | null)?.message_id;
                      log?.info(`[onebot:${account.accountId}] Sent media: ${mediaPath}${sentId != null ? ` message_id=${sentId}` : ''}`);
                    }
                  } catch (err) {
                    if (AUDIO_EXTS.has(ext)) {
                      audioSendFailed = true;
                    }
                    log?.error(`[onebot:${account.accountId}] Media send failed: ${err}`);
                  }
                }

                if (audioSendFailed && !replyText.trim()) {
                  replyText = '[OpenClaw] 语音回复发送失败，已切换为文本提醒。';
                }

                if (replyText.trim()) {
                  try {
                    await sendOutboundText({ to: fromAddress, text: replyText, account });
                    pluginRuntime.channel.activity.record({
                      channel: "onebot",
                      accountId: account.accountId,
                      direction: "outbound",
                    });
                  } catch (err) {
                    log?.error(`[onebot:${account.accountId}] Send failed: ${err}`);
                  }
                }
              },
              onError: async (err: unknown) => {
                log?.error(`[onebot:${account.accountId}] Dispatch error: ${err}`);
                hasResponse = true;
                if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
                await sendErrorMessage(`[OpenClaw] Error: ${String(err).slice(0, 500)}`);
              },
            },
            replyOptions: {},
          });

          try {
            await (timeoutPromise ? Promise.race([dispatchPromise, timeoutPromise]) : dispatchPromise);
          } catch (err) {
            if (timeoutId) clearTimeout(timeoutId);
            if (!hasResponse) {
              log?.error(`[onebot:${account.accountId}] No response within timeout`);
              await sendErrorMessage("[OpenClaw] Request received, processing...");
            }
          }
        } catch (err) {
          log?.error(`[onebot:${account.accountId}] Message processing failed: ${err}`);
          await sendErrorMessage(`[OpenClaw] Processing failed: ${String(err).slice(0, 500)}`);
        } finally {
          // Cleanup temp voice files after dispatch
          cleanupVoiceFiles(voiceFilePaths);
        }
      };

      // ── Buffer an incoming message and debounce dispatch ──

      const bufferMessage = (event: OneBotMessageEvent, opts?: { synthetic?: boolean }) => {
        const isGroup = event.message_type === "group";
        const senderId = String(event.user_id);
        const senderName = event.sender?.card || event.sender?.nickname || senderId;
        const synthetic = opts?.synthetic === true;
        const mentioned = synthetic || isMentioningSelf(event);
        const text = extractText(event.message) || event.raw_message;
        const images = extractImages(event.message);
        const recordSegments = extractRecordSegments(event.message);

        // allowFrom check
        const peerId = isGroup ? `group:${event.group_id}` : `private:${senderId}`;
        if (account.allowFrom && account.allowFrom.length > 0) {
          if (!account.allowFrom.some((pattern) => peerId === pattern || pattern === "*")) {
            log?.debug?.(`[onebot:${account.accountId}] Ignoring message from unlisted ${peerId}`);
            return;
          }
        }

        // Skip own messages
        if (event.user_id === event.self_id) return;

        // M-362: group messages only wake the agent when they mention (or poke) the bot.
        if (isGroup && requireMention && !mentioned) {
          log?.debug?.(`[onebot:${account.accountId}] Ignoring unmentioned group message from ${peerId}`);
          return;
        }

        log?.info(
          `[onebot:${account.accountId}] ${isGroup ? "Group" : "Private"} message from ${senderName}(${senderId}) msg=${event.message_id}: ${text.slice(0, 100)}`,
        );

        if (isGroup && account.groupAutoReact && !synthetic) {
          void reactToMessage(account, event.message_id, account.groupAutoReactEmojiId)
            .then((result) => {
              if (!result.ok) {
                log?.error(
                  `[onebot:${account.accountId}] Auto reaction failed for group:${event.group_id} msg=${event.message_id}: ${result.error ?? "unknown error"}`,
                );
              }
            })
            .catch((err) => {
              log?.error(
                `[onebot:${account.accountId}] Auto reaction error for group:${event.group_id} msg=${event.message_id}: ${String(err)}`,
              );
            });
        }

        // Batch key: per-chat + per-sender for groups
        const batchKey = isGroup
          ? `group:${event.group_id}::${senderId}`
          : `private:${senderId}`;

        const sid = synthetic
          ? `onebot-poke-${event.time}-${senderId}`
          : String(event.message_id);
        const buffered: BufferedMessage = { event, text, images, recordSegments, mentioned, sid };

        const existing = chatBatches.get(batchKey);
        if (existing) {
          // Check limits
          if (
            existing.messages.length >= BATCH_MAX_MESSAGES ||
            existing.totalChars + text.length > BATCH_MAX_CHARS
          ) {
            // Flush current batch immediately, then start new one
            clearTimeout(existing.timer);
            chatBatches.delete(batchKey);
            dispatchMessages(batchKey, existing.messages).catch((err) =>
              log?.error(`[onebot:${account.accountId}] Batch dispatch error: ${err}`),
            );
            // Start fresh batch with this message
            const timer = setTimeout(() => {
              const batch = chatBatches.get(batchKey);
              if (batch) {
                chatBatches.delete(batchKey);
                dispatchMessages(batchKey, batch.messages).catch((err) =>
                  log?.error(`[onebot:${account.accountId}] Batch dispatch error: ${err}`),
                );
              }
            }, BATCH_GAP_MS);
            chatBatches.set(batchKey, {
              messages: [buffered],
              timer,
              totalChars: text.length,
            });
          } else {
            // Append to existing batch and reset timer
            existing.messages.push(buffered);
            existing.totalChars += text.length;
            clearTimeout(existing.timer);
            existing.timer = setTimeout(() => {
              const batch = chatBatches.get(batchKey);
              if (batch) {
                chatBatches.delete(batchKey);
                dispatchMessages(batchKey, batch.messages).catch((err) =>
                  log?.error(`[onebot:${account.accountId}] Batch dispatch error: ${err}`),
                );
              }
            }, BATCH_GAP_MS);
          }
        } else {
          // New batch
          const timer = setTimeout(() => {
            const batch = chatBatches.get(batchKey);
            if (batch) {
              chatBatches.delete(batchKey);
              dispatchMessages(batchKey, batch.messages).catch((err) =>
                log?.error(`[onebot:${account.accountId}] Batch dispatch error: ${err}`),
              );
            }
          }, BATCH_GAP_MS);
          chatBatches.set(batchKey, {
            messages: [buffered],
            timer,
            totalChars: text.length,
          });
        }
      };

      ws.on("open", () => {
        log?.info(`[onebot:${account.accountId}] WebSocket connected`);
        isConnecting = false;
        reconnectAttempts = 0;
        onReady?.({});
      });

      ws.on("message", async (data) => {
        try {
          const rawData = data.toString();
          const event = JSON.parse(rawData) as OneBotEvent;

          log?.debug?.(`[onebot:${account.accountId}] Event: post_type=${event.post_type}`);

          switch (event.post_type) {
            case "meta_event":
              if (event.meta_event_type === "lifecycle" && event.sub_type === "connect") {
                log?.info(`[onebot:${account.accountId}] Lifecycle: connected`);
              }
              break;

            case "message":
              bufferMessage(event as OneBotMessageEvent);
              break;

            case "notice": {
              const poke = pokeToMessageEvent(event as OneBotNoticeEvent);
              if (poke) {
                bufferMessage(poke, { synthetic: true });
              } else {
                log?.debug?.(`[onebot:${account.accountId}] Notice: ${(event as { notice_type?: string }).notice_type}`);
              }
              break;
            }
          }
        } catch (err) {
          log?.error(`[onebot:${account.accountId}] Message parse error: ${err}`);
        }
      });

      ws.on("close", (code, reason) => {
        log?.info(`[onebot:${account.accountId}] WebSocket closed: ${code} ${reason.toString()}`);
        // Ignore late close events from a socket that has already been replaced.
        if (currentWs !== null && currentWs !== ws) return;
        isConnecting = false;
        cleanup();

        // M-362: reconnect after any close (including a clean 1000 from a restarting
        // OneBot backend); only an abort stops the loop.
        if (!isAborted) {
          scheduleReconnect();
        }
      });

      ws.on("error", (err) => {
        log?.error(`[onebot:${account.accountId}] WebSocket error: ${err.message}`);
        isConnecting = false;
        onError?.(err);
      });
    } catch (err) {
      isConnecting = false;
      log?.error(`[onebot:${account.accountId}] Connection failed: ${err}`);
      scheduleReconnect();
    }
  };

  // Start connection
  await connect();

  // Wait for abort signal
  return new Promise((resolve) => {
    abortSignal.addEventListener("abort", () => resolve());
  });
}
