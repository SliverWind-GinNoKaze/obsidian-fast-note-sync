import { getLanguage } from "obsidian";

export interface ResourceHints {
  cpuLimited?: boolean;
  memoryLimited?: boolean;
}

export function resourceAdvice(hints?: ResourceHints, slow = false) {
  const zh = getLanguage().startsWith("zh");
  const device = typeof navigator === "undefined" ? undefined : navigator as Navigator & {deviceMemory?: number};
  const low = (n?: number) => typeof n === "number" && n > 0 && n <= 2;
  const local = low(device?.hardwareConcurrency) || low(device?.deviceMemory);
  const cpu = hints?.cpuLimited === true;
  const memory = hints?.memoryLimited === true;
  const reasons: string[] = [];
  if (local) reasons.push(zh ? "本机可用处理器或内存较少" : "Limited CPU or memory on this device");
  if (cpu) reasons.push(zh ? "服务器 CPU 受限" : "Limited server CPU");
  if (memory) reasons.push(zh ? "服务器内存较少" : "Limited server memory");
  if (slow) reasons.push(zh ? "连接响应慢，请检查网络和服务负载" : "Slow response. Check the network and server load");
  if (!reasons.length) return null;
  const text = zh
    ? reasons.join("，") + "。首次同步或批量导入可能较慢。建议分批导入，等同步完成并核对两端内容后再切换设备。"
    : reasons.join(". ") + ". Initial sync or bulk imports may take longer. Import in batches and verify both copies before switching devices.";
  return { key: [local,cpu,memory,slow].map(Number).join(""), text };
}
