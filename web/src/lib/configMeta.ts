import type { IconName } from "@/components/icons";

export interface ConfigSectionMeta {
  id: string;
  title: string;
  desc: string;
  icon: IconName;
}

export const CONFIG_SECTIONS: ConfigSectionMeta[] = [
  { id: "instructions", title: "指令", desc: "设定项目背景与规范", icon: "pen" },
  { id: "connectors", title: "连接器", desc: "连接外部服务，扩展能力", icon: "plug" },
  { id: "experts", title: "专家", desc: "为成效提供更专业的服务", icon: "users" },
  { id: "skills", title: "技能", desc: "让 AI 精准执行任务", icon: "spark" },
  { id: "schedules", title: "定时任务", desc: "按计划自动执行任务", icon: "calendar" },
  { id: "mcp", title: "MCP 服务", desc: "给助手接上本机的 MCP 工具服务", icon: "terminal" },
];

export function sectionMeta(id: string): ConfigSectionMeta | undefined {
  return CONFIG_SECTIONS.find((item) => item.id === id);
}
