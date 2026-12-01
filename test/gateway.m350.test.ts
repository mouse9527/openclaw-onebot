// M-350: ambient room events (classifyChannelInboundEvent) and quiet host error notices.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { startMockOneBotWsServer } from './helpers/mock-ws-server.js';
import { createMockRuntime } from './helpers/mock-runtime.js';

let runtimeState: any;
vi.mock('../src/runtime.js', () => ({
  getOneBotRuntime: () => runtimeState.runtime,
}));

const sent: any[] = [];
vi.mock('../src/outbound.js', () => ({
  sendText: async (args: any) => {
    sent.push({ kind: 'text', args });
    return { channel: 'onebot', messageId: '1' };
  },
  sendImage: async (...args: any[]) => {
    sent.push({ kind: 'image', args });
    return { status: 'ok', retcode: 0, data: {} };
  },
  sendRecord: async (...args: any[]) => {
    sent.push({ kind: 'record', args });
    return { status: 'ok', retcode: 0, data: {} };
  },
  reactToMessage: async (...args: any[]) => {
    sent.push({ kind: 'react', args });
    return { channel: 'onebot', ok: true, messageId: args[1], emojiId: args[2] };
  },
}));

const WAIT = { timeout: 10000 };
const quietLog = { info: () => {}, error: () => {}, debug: () => {} };
const ROOM_EVENT_CFG = { messages: { groupChat: { unmentionedInbound: 'room_event', visibleReplies: 'message_tool' } } };

function groupMsg(id: number, segments: any[], extra: Record<string, unknown> = {}) {
  return {
    post_type: 'message',
    message_type: 'group',
    sub_type: 'normal',
    message_id: id,
    user_id: 20001,
    group_id: 30003,
    message: segments,
    raw_message: segments.filter((s) => s.type === 'text').map((s) => s.data.text).join(''),
    sender: { user_id: 20001, nickname: 'A' },
    self_id: 10000,
    time: Math.floor(Date.now() / 1000),
    ...extra,
  };
}

function privateMsg(id: number, text: string) {
  return {
    ...groupMsg(id, [{ type: 'text', data: { text } }]),
    message_type: 'private',
    sub_type: 'friend',
    group_id: undefined,
  };
}

async function start(accountExtra: Record<string, unknown> = {}, cfg: any = {}) {
  const wsServer = await startMockOneBotWsServer();
  const ac = new AbortController();
  const { startGateway } = await import('../src/gateway.js');
  let readyResolve!: () => void;
  const readyP = new Promise<void>((r) => (readyResolve = r));
  const runP = startGateway({
    account: {
      accountId: 'default',
      enabled: true,
      wsUrl: wsServer.wsUrl,
      httpUrl: 'http://x',
      groupAutoReact: false,
      groupAutoReactEmojiId: 1,
      config: {},
      ...accountExtra,
    } as any,
    abortSignal: ac.signal,
    cfg,
    onReady: () => readyResolve(),
    log: quietLog,
  });
  await readyP;
  return {
    wsServer,
    stop: async () => {
      ac.abort();
      await runP;
      await wsServer.close();
    },
  };
}

describe('M-350 classification (real OpenClaw SDK)', () => {
  async function realSdk() {
    const inbound = await import('openclaw/plugin-sdk/channel-inbound');
    const detection = await import('openclaw/plugin-sdk/command-detection');
    const primitives = await import('openclaw/plugin-sdk/command-primitives-runtime');
    return {
      classifyChannelInboundEvent: inbound.classifyChannelInboundEvent,
      resolveUnmentionedGroupInboundPolicy: inbound.resolveUnmentionedGroupInboundPolicy,
      hasControlCommand: detection.hasControlCommand,
      isAbortRequestText: primitives.isAbortRequestText,
    };
  }

  it('unmentioned group chatter is a room_event only when the policy asks for it', async () => {
    const { classifyOneBotInbound } = await import('../src/inbound-kind.js');
    const sdk = await realSdk();
    const base = { isGroup: true, wasMentioned: false, text: '今天好热啊' };
    expect(classifyOneBotInbound(sdk, { ...base, cfg: ROOM_EVENT_CFG as any })).toBe('room_event');
    expect(classifyOneBotInbound(sdk, { ...base, cfg: {} as any })).toBe('user_request');
    expect(classifyOneBotInbound(sdk, { ...base, wasMentioned: true, cfg: ROOM_EVENT_CFG as any })).toBe('user_request');
    expect(classifyOneBotInbound(sdk, { ...base, isGroup: false, cfg: ROOM_EVENT_CFG as any })).toBe('user_request');
  });

  it('abort requests and control commands stay user requests', async () => {
    const { classifyOneBotInbound } = await import('../src/inbound-kind.js');
    const sdk = await realSdk();
    const base = { isGroup: true, wasMentioned: false, cfg: ROOM_EVENT_CFG as any };
    expect(classifyOneBotInbound(sdk, { ...base, text: '/stop' })).toBe('user_request');
    expect(classifyOneBotInbound(sdk, { ...base, text: '/status' })).toBe('user_request');
  });
});

describe('M-350 resolveOneBotInboundEventKind', () => {
  it('direct and mentioned messages do not need the SDK', async () => {
    const { resolveOneBotInboundEventKind } = await import('../src/inbound-kind.js');
    const failing = () => Promise.reject(new Error('no sdk'));
    expect(await resolveOneBotInboundEventKind({ cfg: {} as any, isGroup: false, wasMentioned: false, text: 'hi' }, failing)).toBe('user_request');
    expect(await resolveOneBotInboundEventKind({ cfg: {} as any, isGroup: true, wasMentioned: true, text: 'hi' }, failing)).toBe('user_request');
  });

  it('drops unmentioned group messages when the SDK cannot be loaded', async () => {
    const { resolveOneBotInboundEventKind } = await import('../src/inbound-kind.js');
    const failing = () => Promise.reject(new Error('no sdk'));
    expect(await resolveOneBotInboundEventKind({ cfg: {} as any, isGroup: true, wasMentioned: false, text: 'hi' }, failing)).toBeNull();
  });
});

describe('M-350 gateway behaviour', () => {
  beforeEach(() => {
    sent.length = 0;
    runtimeState = createMockRuntime({ nextDeliverPayload: { text: 'reply' } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('room_event policy: unmentioned group message is dispatched as a room event', async () => {
    const g = await start({ requireMention: false }, ROOM_EVENT_CFG);
    g.wsServer.sendToAll(groupMsg(601, [{ type: 'text', data: { text: '今天好热啊' } }]));
    await vi.waitFor(() => expect(runtimeState.state.lastDispatchArgs).not.toBeNull(), WAIT);
    const ctx = runtimeState.state.lastDispatchArgs.ctx;
    expect(ctx.InboundEventKind).toBe('room_event');
    expect(ctx.WasMentioned).toBe(false);
    await g.stop();
  });

  it('room_event policy: a mention is still a user request', async () => {
    const g = await start({ requireMention: false }, ROOM_EVENT_CFG);
    g.wsServer.sendToAll(groupMsg(602, [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: ' 在吗' } }]));
    await vi.waitFor(() => expect(runtimeState.state.lastDispatchArgs).not.toBeNull(), WAIT);
    expect(runtimeState.state.lastDispatchArgs.ctx.InboundEventKind).toBe('user_request');
    await g.stop();
  });

  it('room_event policy: private messages are user requests', async () => {
    const g = await start({ requireMention: false }, ROOM_EVENT_CFG);
    g.wsServer.sendToAll(privateMsg(603, 'dm'));
    await vi.waitFor(() => expect(runtimeState.state.lastDispatchArgs).not.toBeNull(), WAIT);
    expect(runtimeState.state.lastDispatchArgs.ctx.InboundEventKind).toBe('user_request');
    await g.stop();
  });

  it('a silent room event is not treated as a timeout and posts nothing', async () => {
    runtimeState.runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher = async ({ ctx }: any) => {
      runtimeState.state.lastDispatchArgs = { ctx };
      // the agent stays silent: no deliver call at all
    };
    const g = await start({ requireMention: false, replyOnError: true }, ROOM_EVENT_CFG);
    g.wsServer.sendToAll(groupMsg(604, [{ type: 'text', data: { text: 'ambient' } }]));
    await vi.waitFor(() => expect(runtimeState.state.lastDispatchArgs).not.toBeNull(), WAIT);
    await new Promise((r) => setTimeout(r, 500));
    expect(sent).toHaveLength(0);
    await g.stop();
  });

  it('host error notices (isError) are not posted into the chat unless replyOnError is set', async () => {
    runtimeState = createMockRuntime({
      nextDeliverPayload: { text: "⚠️ OpenClaw couldn't finish this request.", isError: true } as any,
    });
    const g = await start({}, {});
    g.wsServer.sendToAll(privateMsg(605, 'hello'));
    await vi.waitFor(() => expect(runtimeState.state.lastDispatchArgs).not.toBeNull(), WAIT);
    await new Promise((r) => setTimeout(r, 500));
    expect(sent.filter((c) => c.kind === 'text')).toHaveLength(0);
    await g.stop();
  });

  it('host error notices are posted when replyOnError is set', async () => {
    runtimeState = createMockRuntime({
      nextDeliverPayload: { text: 'error notice', isError: true } as any,
    });
    const g = await start({ replyOnError: true }, {});
    g.wsServer.sendToAll(privateMsg(606, 'hello'));
    await vi.waitFor(() => expect(sent.some((c) => c.kind === 'text' && c.args.text === 'error notice')).toBe(true), WAIT);
    await g.stop();
  });
});
