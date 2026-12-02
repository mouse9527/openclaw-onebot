// M-350: diagnostic probe for the `before_prompt_build` hook (log only, never changes the prompt).
//
// The PoC plan injects her memory context with `before_prompt_build`, and must know whether the
// hook also fires for cron jobs and sub-agent runs. This probe records one log line per hook call
// with the trigger / session / job, so it can be checked against real runs in the cluster.
//
// Enabled only when ONEBOT_PROMPT_HOOK_PROBE=1. OpenClaw additionally requires
// `plugins.entries.openclaw-onebot.hooks.allowConversationAccess: true` for non-bundled plugins.
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";

export interface PromptHookProbeContext {
  trigger?: string;
  sessionKey?: string;
  jobId?: string;
  agentId?: string;
  channel?: string;
}

export function describePromptHookCall(ctx: PromptHookProbeContext | undefined): string {
  const c = ctx ?? {};
  const session = c.sessionKey ?? "";
  const kind = session.includes(":subagent:")
    ? "subagent"
    : session.includes(":cron:") || c.jobId
      ? "cron"
      : c.channel
        ? `channel:${c.channel}`
        : "other";
  return `[onebot-probe] before_prompt_build kind=${kind} trigger=${c.trigger ?? "-"} session=${session || "-"} job=${c.jobId ?? "-"} agent=${c.agentId ?? "-"}`;
}

export function registerPromptHookProbe(api: OpenClawPluginApi, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ONEBOT_PROMPT_HOOK_PROBE !== "1") return false;
  api.on("before_prompt_build", (_event: unknown, ctx: unknown) => {
    api.logger.info(describePromptHookCall(ctx as PromptHookProbeContext));
    return undefined;
  });
  return true;
}
