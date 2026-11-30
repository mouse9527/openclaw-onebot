// M-362 hardening: mention gating, poke, reconnect after a clean close, quiet errors,
// voice pipeline off by default, safe config defaults.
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

const WAIT = { timeout: 5000 };
const quietLog = { info: () => {}, error: () => {}, debug: () => {} };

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

async function start(accountExtra: Record<string, unknown> = {}) {
  const wsServer = await startMockOneBotWsServer();
  const ac = new AbortController();
  const { startGateway } = await import('../src/gateway.js');
  let readyCount = 0;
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
    cfg: {} as any,
    onReady: () => {
      readyCount++;
      readyResolve();
    },
    log: quietLog,
  });
  await readyP;
  return {
    wsServer,
    readyCount: () => readyCount,
    stop: async () => {
      ac.abort();
      await runP;
      await wsServer.close();
    },
  };
}

describe('M-362 helpers', () => {
  it('isMentioningSelf: array at segment, CQ raw_message, not at-all / other users', async () => {
    const { isMentioningSelf } = await import('../src/gateway.js');
    expect(isMentioningSelf({ self_id: 10000, raw_message: '', message: [{ type: 'at', data: { qq: '10000' } }] } as any)).toBe(true);
    expect(isMentioningSelf({ self_id: 10000, raw_message: '', message: [{ type: 'at', data: { qq: 10000 } }] } as any)).toBe(true);
    expect(isMentioningSelf({ self_id: 10000, raw_message: '[CQ:at,qq=10000] hi', message: 'x' } as any)).toBe(true);
    expect(isMentioningSelf({ self_id: 10000, raw_message: '', message: [{ type: 'at', data: { qq: 'all' } }] } as any)).toBe(false);
    expect(isMentioningSelf({ self_id: 10000, raw_message: '', message: [{ type: 'at', data: { qq: '20002' } }] } as any)).toBe(false);
    expect(isMentioningSelf({ self_id: 10000, raw_message: '[CQ:at,qq=100001]', message: [] } as any)).toBe(false);
  });

  it('pokeToMessageEvent: only pokes aimed at the bot become messages', async () => {
    const { pokeToMessageEvent } = await import('../src/gateway.js');
    const base = { post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: 10000, time: 1 };
    const group = pokeToMessageEvent({ ...base, group_id: 30003, user_id: 20001, target_id: 10000 } as any);
    expect(group).toMatchObject({ message_type: 'group', group_id: 30003, user_id: 20001, sub_type: 'poke' });
    expect(group?.raw_message).toContain('戳一戳');
    const priv = pokeToMessageEvent({ ...base, user_id: 20001, target_id: 10000 } as any);
    expect(priv).toMatchObject({ message_type: 'private', user_id: 20001 });
    expect(priv).not.toHaveProperty('group_id');
    expect(pokeToMessageEvent({ ...base, group_id: 30003, user_id: 20001, target_id: 20002 } as any)).toBeNull();
    expect(pokeToMessageEvent({ ...base, group_id: 30003, user_id: 10000, target_id: 10000 } as any)).toBeNull();
    expect(pokeToMessageEvent({ ...base, sub_type: 'lucky_king', user_id: 20001, target_id: 10000 } as any)).toBeNull();
  });

  it('resolveOneBotAccount: requireMention on, replyOnError and voice off by default', async () => {
    const { resolveOneBotAccount } = await import('../src/config.js');
    const acct = resolveOneBotAccount({ channels: { onebot: { wsUrl: 'ws://a', httpUrl: 'http://a' } } } as any);
    expect(acct.requireMention).toBe(true);
    expect(acct.replyOnError).toBe(false);
    expect(acct.voiceEnabled).toBe(false);
    const custom = resolveOneBotAccount({
      channels: { onebot: { wsUrl: 'ws://a', httpUrl: 'http://a', requireMention: false, replyOnError: true, voiceEnabled: true } },
    } as any);
    expect(custom).toMatchObject({ requireMention: false, replyOnError: true, voiceEnabled: true });
    const named = resolveOneBotAccount({
      channels: { onebot: { accounts: { b: { wsUrl: 'ws://b', httpUrl: 'http://b', requireMention: false } } } },
    } as any, 'b');
    expect(named.requireMention).toBe(false);
  });
});

describe('M-362 gateway behaviour', () => {
  beforeEach(() => {
    sent.length = 0;
    runtimeState = createMockRuntime({ nextDeliverPayload: { text: 'reply' } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('drops unmentioned group messages and dispatches mentioned ones with WasMentioned', async () => {
    const g = await start();
    g.wsServer.sendToAll(groupMsg(501, [{ type: 'text', data: { text: 'just chatting' } }]));
    await new Promise((r) => setTimeout(r, 2000));
    expect(runtimeState.state.lastDispatchArgs).toBeNull();
    expect(sent).toHaveLength(0);

    g.wsServer.sendToAll(groupMsg(502, [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: ' hi bot' } }]));
    await vi.waitFor(() => expect(runtimeState.state.lastDispatchArgs).not.toBeNull(), WAIT);
    const ctx = runtimeState.state.lastDispatchArgs.ctx;
    expect(ctx.WasMentioned).toBe(true);
    expect(ctx.RawBody).toBe(' hi bot');
    expect(String(ctx.MessageSid)).toBe('502');
    await vi.waitFor(() => expect(sent.some((c) => c.kind === 'text' && c.args.to === 'onebot:group:30003')).toBe(true), WAIT);
    await g.stop();
  });

  it('requireMention: false lets every group message through with WasMentioned=false', async () => {
    const g = await start({ requireMention: false });
    g.wsServer.sendToAll(groupMsg(503, [{ type: 'text', data: { text: 'ambient' } }]));
    await vi.waitFor(() => expect(runtimeState.state.lastDispatchArgs).not.toBeNull(), WAIT);
    expect(runtimeState.state.lastDispatchArgs.ctx.WasMentioned).toBe(false);
    await g.stop();
  });

  it('private messages are never gated and carry no WasMentioned', async () => {
    const g = await start();
    g.wsServer.sendToAll({
      ...groupMsg(504, [{ type: 'text', data: { text: 'dm' } }]),
      message_type: 'private',
      sub_type: 'friend',
      group_id: undefined,
    });
    await vi.waitFor(() => expect(runtimeState.state.lastDispatchArgs).not.toBeNull(), WAIT);
    expect(runtimeState.state.lastDispatchArgs.ctx.From).toBe('onebot:private:20001');
    expect(runtimeState.state.lastDispatchArgs.ctx).not.toHaveProperty('WasMentioned');
    await g.stop();
  });

  it('a group poke at the bot dispatches a synthetic mentioned message and gets a reply', async () => {
    const g = await start();
    g.wsServer.sendToAll({
      post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      group_id: 30003, user_id: 20001, target_id: 10000, self_id: 10000, time: 1234,
    });
    await vi.waitFor(() => expect(runtimeState.state.lastDispatchArgs).not.toBeNull(), WAIT);
    const ctx = runtimeState.state.lastDispatchArgs.ctx;
    expect(ctx.From).toBe('onebot:group:30003');
    expect(ctx.RawBody).toContain('戳一戳');
    expect(ctx.WasMentioned).toBe(true);
    expect(ctx.MessageSid).toBe('onebot-poke-1234-20001');
    await vi.waitFor(() => expect(sent.some((c) => c.kind === 'text')).toBe(true), WAIT);
    await g.stop();
  });

  it('a poke at another member is ignored', async () => {
    const g = await start();
    g.wsServer.sendToAll({
      post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      group_id: 30003, user_id: 20001, target_id: 20002, self_id: 10000, time: 1235,
    });
    await new Promise((r) => setTimeout(r, 2000));
    expect(runtimeState.state.lastDispatchArgs).toBeNull();
    await g.stop();
  });

  it('reconnects after a clean 1000 close from the OneBot side', async () => {
    const g = await start();
    expect(g.readyCount()).toBe(1);
    g.wsServer.closeAllClients(1000, 'restart');
    await vi.waitFor(() => expect(g.readyCount()).toBeGreaterThanOrEqual(2), WAIT);
    expect(g.wsServer.connectionUrls.length).toBeGreaterThanOrEqual(2);
    await g.stop();
  });

  it('does not post errors into the chat unless replyOnError is set', async () => {
    runtimeState.runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher = async ({ dispatcherOptions }: any) => {
      await dispatcherOptions.onError(new Error('model down'));
    };
    const g = await start();
    g.wsServer.sendToAll({
      ...groupMsg(505, [{ type: 'text', data: { text: 'dm' } }]),
      message_type: 'private',
      sub_type: 'friend',
      group_id: undefined,
    });
    await new Promise((r) => setTimeout(r, 2500));
    expect(sent.filter((c) => c.kind === 'text')).toHaveLength(0);
    await g.stop();
  });

  it('voice segments become a placeholder without any download when voice is disabled', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const g = await start();
    g.wsServer.sendToAll({
      ...groupMsg(506, [{ type: 'text', data: { text: 'listen' } }, { type: 'record', data: { url: 'http://127.0.0.1:9/v.silk' } }]),
      message_type: 'private',
      sub_type: 'friend',
      group_id: undefined,
    });
    await vi.waitFor(() => expect(runtimeState.state.lastEnvelopeArgs).not.toBeNull(), WAIT);
    expect(String(runtimeState.state.lastEnvelopeArgs.body)).toContain('[语音]');
    expect(runtimeState.state.lastFinalizeArgs.MediaPath).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    await g.stop();
  });
});
