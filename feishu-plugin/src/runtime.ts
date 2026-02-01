import type { OpenClawRuntime } from "openclaw/plugin-sdk";

let runtime: OpenClawRuntime | null = null;

export function setFeishuRuntime(rt: OpenClawRuntime) {
  runtime = rt;
}

export function getFeishuRuntime(): OpenClawRuntime {
  if (!runtime) {
    throw new Error("飞书 runtime 未初始化");
  }
  return runtime;
}
