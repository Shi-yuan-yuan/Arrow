// 项目配置模板与归一化。只做纯数据变换，不碰 db。

export const CONFIG_SECTIONS = ["instructions", "connectors", "experts", "skills", "schedules", "mcp"];

export function normalizeConfig(config = {}) {
  const result = {};
  for (const section of CONFIG_SECTIONS) result[section] = Array.isArray(config?.[section]) ? config[section] : [];
  return result;
}

export const CONFIG_TEMPLATES = {
  p_water: {
    instructions: [{ id: "cfg_water_i", label: "评审先认数据口径", detail: "结论前面先给数字来源", enabled: true }],
    connectors: [{ id: "cfg_water_c", label: "项目资料库", detail: "统一放台账与访谈记录", enabled: true }],
    experts: [{ id: "cfg_water_e", label: "水环境评审", detail: "帮你看结论是否站得住", enabled: false }],
    skills: [
      { id: "cfg_water_s1", label: "资料梳理", detail: "读资料、列缺口、出提纲", enabled: true },
      { id: "cfg_water_s2", label: "图表生成", detail: "把数据拉成趋势图", enabled: true },
    ],
    schedules: [{ id: "cfg_water_t", label: "每周五汇总进展", detail: "自动整理本周结论和待办", enabled: true }],
  },
  p_platform: {
    instructions: [{ id: "cfg_platform_i", label: "反馈只记可复现的问题", detail: "写清操作路径和截图", enabled: true }],
    connectors: [],
    experts: [],
    skills: [{ id: "cfg_platform_s", label: "可用性走查", detail: "按任务流程挑卡顿点", enabled: true }],
    schedules: [{ id: "cfg_platform_t", label: "每两天收一次反馈", detail: "把新反馈并进清单", enabled: false }],
  },
};

export function defaultConfig(projectId) {
  return normalizeConfig(CONFIG_TEMPLATES[projectId] ?? {});
}
