// M-350: before_prompt_build probe (log only).
import { describe, it, expect } from 'vitest';
import { describePromptHookCall, registerPromptHookProbe } from '../src/prompt-hook-probe.js';

describe('M-350 prompt hook probe', () => {
  it('classifies the hook call by session / job', () => {
    expect(describePromptHookCall({ sessionKey: 'agent:main:subagent:abc', trigger: 'user' })).toContain('kind=subagent');
    expect(describePromptHookCall({ sessionKey: 'agent:main:cron:123', jobId: '123' })).toContain('kind=cron');
    expect(describePromptHookCall({ jobId: 'j1' })).toContain('kind=cron');
    expect(describePromptHookCall({ sessionKey: 'agent:main:onebot:group:group:30003', channel: 'onebot' })).toContain('kind=channel:onebot');
    expect(describePromptHookCall(undefined)).toContain('kind=other');
  });

  it('registers only when ONEBOT_PROMPT_HOOK_PROBE=1, never changes the prompt', () => {
    const calls: any[] = [];
    const logs: string[] = [];
    const api: any = { on: (...args: any[]) => calls.push(args), logger: { info: (m: string) => logs.push(m) } };
    expect(registerPromptHookProbe(api, {})).toBe(false);
    expect(calls).toHaveLength(0);
    expect(registerPromptHookProbe(api, { ONEBOT_PROMPT_HOOK_PROBE: '1' })).toBe(true);
    expect(calls[0][0]).toBe('before_prompt_build');
    const result = calls[0][1]({ prompt: 'x' }, { sessionKey: 'agent:main:cron:9', jobId: '9', trigger: 'cron' });
    expect(result).toBeUndefined();
    expect(logs[0]).toContain('kind=cron');
    expect(logs[0]).toContain('trigger=cron');
  });
});
