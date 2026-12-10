// 工作区租约：同一个目录同一时间只允许一个任务在写。
// 纯内存实现：服务重启后运行中的任务本来就会中断，不把租约落盘免得留下幽灵占用。
// 排队用 Promise 解决：后来的任务先拿到租约的「排队号」，前一个释放时自动接上。

import * as NodePath from "node:path";

export function leaseKey(dir) {
  return NodePath.resolve(String(dir ?? "")).toLowerCase();
}

export function describeLease(holder) {
  if (!holder) return "";
  const who = holder.agentName ? `「${holder.agentName}」` : "另一个任务";
  const what = holder.label ? `（${String(holder.label).slice(0, 30)}）` : "";
  return `${who}${what}`;
}

let seq = 0;
function nextToken() {
  seq += 1;
  return `lease_${seq}_${Date.now().toString(36)}`;
}

const copy = (entry) => ({ ...entry });

export function createLeaseRegistry() {
  const active = new Map();
  const waiting = new Map();

  function acquire(dir, meta = {}, options = {}) {
    const key = leaseKey(dir);
    const current = active.get(key);
    if (current) {
      // 同一条任务链（比如自动续跑）带着原 token 回来，直接复用，不跟自己抢。
      if (options.token && current.token === options.token) {
        return { ok: true, reentrant: true, lease: copy(current) };
      }
      return { ok: false, holder: copy(current) };
    }
    const entry = { ...meta, key, token: options.token || nextToken(), since: Date.now() };
    active.set(key, entry);
    return { ok: true, lease: copy(entry) };
  }

  // 只在确定已被占用时调用；返回的 Promise 在前一个释放后拿到租约。
  // timeoutMs 是兜底：前一个任务如果卡死没释放，排队者不能无限等下去。
  function wait(dir, meta = {}, options = {}) {
    const key = leaseKey(dir);
    return new Promise((resolve) => {
      const list = waiting.get(key) ?? [];
      const entry = { meta, token: options.token || nextToken(), at: Date.now(), resolve, timer: null };
      if (Number(options.timeoutMs) > 0) {
        entry.timer = setTimeout(() => {
          const current = waiting.get(key) ?? [];
          const index = current.indexOf(entry);
          // 已经被 release 交接走了，定时器不该再把它当排队者删掉。
          if (index < 0) return;
          current.splice(index, 1);
          if (!current.length) waiting.delete(key);
          resolve({ ok: false, timedOut: true, waitedMs: Date.now() - entry.at });
        }, Number(options.timeoutMs));
      }
      list.push(entry);
      waiting.set(key, list);
    });
  }

  function release(token) {
    if (!token) return false;
    let key = null;
    for (const [candidate, entry] of active) {
      if (entry.token === token) {
        key = candidate;
        break;
      }
    }
    if (!key) return false;
    active.delete(key);

    const list = waiting.get(key);
    if (list?.length) {
      const next = list.shift();
      if (next.timer) clearTimeout(next.timer);
      const entry = {
        ...next.meta,
        key,
        token: next.token,
        since: Date.now(),
        waitedMs: Date.now() - next.at,
      };
      active.set(key, entry);
      next.resolve({ ok: true, lease: copy(entry) });
      if (!list.length) waiting.delete(key);
    }
    return true;
  }

  function holder(dir) {
    const entry = active.get(leaseKey(dir));
    return entry ? copy(entry) : null;
  }

  function list() {
    return [...active.values()].map(copy);
  }

  function waitingCount(dir) {
    return (waiting.get(leaseKey(dir)) ?? []).length;
  }

  return { acquire, wait, release, holder, list, waitingCount };
}
