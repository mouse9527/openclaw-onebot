import { defineChannelPluginEntry } from "openclaw/plugin-sdk/core";
import type { OpenClawPluginApi, PluginRuntime } from "openclaw/plugin-sdk/core";
import { onebotPlugin } from "./src/channel.js";
import { setOneBotRuntime } from "./src/runtime.js";
import { registerPromptHookProbe } from "./src/prompt-hook-probe.js";

const entry: {
  id: string;
  name: string;
  description: string;
  configSchema: NonNullable<typeof onebotPlugin.configSchema>;
  register: (api: OpenClawPluginApi) => void;
  channelPlugin: typeof onebotPlugin;
  setChannelRuntime?: (runtime: PluginRuntime) => void;
} = defineChannelPluginEntry({
  id: "openclaw-onebot",
  name: "OneBot",
  description: "OneBot 11 channel plugin (NapCat/go-cqhttp)",
  plugin: onebotPlugin,
  setRuntime: setOneBotRuntime,
  // M-350: optional before_prompt_build probe (ONEBOT_PROMPT_HOOK_PROBE=1), log only.
  registerFull: (api) => {
    registerPromptHookProbe(api);
  },
});

export default entry;
export { onebotPlugin } from "./src/channel.js";
export { setOneBotRuntime, clearOneBotRuntime, getOneBotRuntime, tryGetOneBotRuntime } from "./src/runtime.js";
export * from "./src/types.js";
export * from "./src/config.js";
export * from "./src/gateway.js";
export * from "./src/outbound.js";
