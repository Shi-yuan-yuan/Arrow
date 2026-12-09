import type { DeltaPayload, Message, Project, Snapshot, TypingState } from "./types";

const messageTime = (message: Message) => Number(message.at ?? 0);

/**
 * 把一条增量合并进快照。
 * 和服务端 app.js 里的 applyDelta 保持同一套规则：
 * - 先按 removedProjects 摘掉项目，再按项目增量替换 meta 与消息；
 * - 有 order 时以服务端窗口顺序为准，本地翻页补进来的更早消息按时间排回去；
 * - typing 已过期的直接丢掉，避免界面一直显示「正在输入」。
 */
export function mergeDelta(data: Snapshot, payload: DeltaPayload): Snapshot {
  const gone = new Set(payload.removedProjects ?? []);
  const projects = data.projects.filter((project) => !gone.has(project.id));

  for (const delta of payload.projects ?? []) {
    const meta = { ...delta.meta } as Record<string, unknown>;
    if (meta.typing && (meta.typing as TypingState).until <= Date.now()) delete meta.typing;

    const current = projects.find((project) => project.id === delta.id);
    const target: Project = current
      ? ({
          ...current,
          ...meta,
          id: delta.id,
          name: String(meta.name ?? current.name),
        } as Project)
      : ({
          ...meta,
          id: delta.id,
          name: String(meta.name ?? "未命名项目"),
          messages: [],
        } as unknown as Project);

    const byId = new Map((current?.messages ?? []).map((message) => [message.id, message]));
    for (const message of delta.upserts ?? []) byId.set(message.id, message);
    for (const id of delta.removed ?? []) byId.delete(id);

    if (Array.isArray(delta.order)) {
      const ordered = delta.order.map((id) => byId.get(id)).filter((message): message is Message => Boolean(message));
      const known = new Set(delta.order);
      for (const message of byId.values()) if (!known.has(message.id)) ordered.push(message);
      ordered.sort((a, b) => messageTime(a) - messageTime(b));
      target.messages = ordered;
    } else {
      target.messages = [...byId.values()];
    }

    if (current) projects[projects.indexOf(current)] = target;
    else projects.push(target);
  }

  const seq = Number(payload.seq);
  return {
    ...data,
    seq: Number.isFinite(seq) ? seq : data.seq,
    projects,
    devices: Array.isArray(payload.devices) ? payload.devices : data.devices,
    online: Array.isArray(payload.devices) ? Math.max(payload.devices.length, 1) : payload.online ?? data.online,
    executions: Array.isArray(payload.executions) ? payload.executions : data.executions,
  };
}
