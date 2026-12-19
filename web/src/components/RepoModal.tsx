import { useCallback, useEffect, useRef, useState } from "react";
import DiffPanel from "@/components/DiffPanel";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { timeLabel } from "@/lib/format";
import {
  fallbackRepo,
  isRepoUnsupported,
  normalizeRepoStatus,
  repoApi,
  repoErrorHint,
  type RepoConnectResponse,
  type RepoJob,
  type RepoStatus,
} from "@/lib/repo";
import type { Project } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

const MODE_LABEL: Record<string, string> = {
  none: "未连接",
  local: "仅本地",
  connected: "已连接",
};

const AUTH_LABEL: Record<string, string> = {
  https: "HTTPS Token",
  ssh: "SSH Key",
};

export function RepoModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const notify = useApp((store) => store.notify);
  const reload = useApp((store) => store.reload);
  const openOverlay = useUi((store) => store.open);

  const [repo, setRepo] = useState<RepoStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [target, setTarget] = useState<"workspace" | "repo">("workspace");
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const [authKind, setAuthKind] = useState<"https" | "ssh">("https");
  const [token, setToken] = useState("");
  const [remember, setRemember] = useState(false);
  const [job, setJob] = useState<RepoJob | null>(null);
  const [conflict, setConflict] = useState<string[]>([]);
  const [diffOpen, setDiffOpen] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const next = normalizeRepoStatus(await repoApi.get(project.id));
      setRepo(next);
      setUnsupported(false);
      setError("");
    } catch (err) {
      if (isRepoUnsupported(err)) {
        setRepo(fallbackRepo(project));
        setUnsupported(true);
        setError("");
      } else {
        setRepo((current) => current ?? fallbackRepo(project));
        setError(repoErrorHint(err));
      }
    }
  }, [project.id, project.parallel]);

  useEffect(() => {
    void load().finally(() => setLoading(false));
  }, [load]);

  const mode = String(repo?.mode ?? "none");
  const changed = Number(repo?.status?.changed ?? 0);
  const ahead = Number(repo?.status?.ahead ?? 0);
  const behind = Number(repo?.status?.behind ?? 0);
  const branchName = String(repo?.branch ?? "");
  const remote = repo?.remote;
  const parallel = repo?.parallel;
  const canWrite = Boolean(project.isAdmin);
  const can = (key: string, fallback = true) => canWrite && repo?.capabilities?.[key] !== false && fallback;
  const isConnected = mode === "connected";
  const isLocal = mode === "local";
  const displayUrl = String(remote?.displayUrl || remote?.url || "");
  const uniqueRoot = String(repo?.root || repo?.path || "尚未初始化");

  const openForm = (nextTarget: "workspace" | "repo" = "workspace") => {
    if (!canWrite) {
      notify("只有项目管理员能连接或切换仓库");
      return;
    }
    setTarget(nextTarget);
    setUrl("");
    setBranch(repo?.branch || "main");
    setAuthKind("https");
    setToken("");
    setRemember(false);
    setError("");
    setJob(null);
    setFormOpen(true);
  };

  const runAction = async (kind: "fetch" | "pull" | "push") => {
    if (!canWrite) {
      notify("只有项目管理员能执行仓库操作");
      return;
    }
    if (kind === "pull" && changed > 0) {
      if (!window.confirm(`工作区还有 ${changed} 个未提交改动。拉取可能产生冲突，继续？`)) return;
    }
    setBusy(kind);
    setError("");
    setConflict([]);
    try {
      const result = await repoApi[kind](project.id);
      if (result.ok === false) {
        setError(result.error || "仓库操作失败");
        return;
      }
      if (result.conflict?.length) setConflict(result.conflict);
      if (kind === "fetch") notify("已获取远端状态");
      else if (kind === "pull") notify(result.changed ? `已拉取，更新 ${result.changed} 个文件` : "已是最新");
      else notify(result.pushed ? `已推送 ${result.pushed} 个提交` : "没有需要推送的提交");
      await load();
      await reload();
    } catch (err) {
      setError(repoErrorHint(err));
    } finally {
      setBusy("");
    }
  };

  const disconnect = async () => {
    if (!canWrite) return;
    if (!window.confirm("只断开远端连接，不会删除本地文件。确定？")) return;
    setBusy("disconnect");
    setError("");
    try {
      const result = await repoApi.disconnect(project.id);
      if (result.ok === false) {
        setError(result.error || "断开失败");
        return;
      }
      notify("已断开远端仓库");      await load();
      await reload();
    } catch (err) {
      setError(repoErrorHint(err));
    } finally {
      setBusy("");
    }
  };

  const pollJob = async (jobId: string) => {
    for (let index = 0; index < 120; index += 1) {
      await sleep(1000);
      if (!mounted.current) return;
      try {
        const next = await repoApi.job(project.id, jobId);
        if (!mounted.current) return;
        setJob(next);
        if (next.status === "done") {
          await load();
          await reload();
          setFormOpen(false);
          notify("仓库已连接");
          return;
        }
        if (next.status === "error") {
          setError(repoErrorHint({ message: next.error }));
          return;
        }
      } catch (err) {
        setError(repoErrorHint(err));
        return;
      }
    }
    setError("连接超时，请重试或检查网络/凭据");
  };

  const connect = async () => {
    if (!canWrite) return;
    const address = url.trim();
    if (!isRepoUrl(address)) {
      setError("仓库地址需为 https://、http://、ssh:// 或 git@host:path");
      return;
    }
    if (target === "repo" && !window.confirm("克隆会写入 workspace/repo，不会移动项目资料；如果目标目录非空可能失败。继续？")) return;
    setBusy("connect");
    setError("");
    setJob(null);
    try {
      const result: RepoConnectResponse = await repoApi.connect(project.id, {
        url: address,
        branch: branch.trim(),
        target,
        auth: { kind: authKind, token: token || undefined },
        remember,
      });
      if (result.ok === false) {
        setError(result.error || "连接失败");
        return;
      }
      setToken("");
      const jobId = result.jobId || result.job?.id;
      if (jobId) {
        setJob({ status: "running", steps: [] });
        await pollJob(jobId);
      } else {
        if (result.repo) setRepo(normalizeRepoStatus(result.repo));
        await load();
        await reload();
        setFormOpen(false);
        notify("仓库已连接");
      }
    } catch (err) {
      setError(repoErrorHint(err));
    } finally {
      setBusy("");
    }
  };

  const copyRemote = async () => {
    if (!displayUrl) {
      notify("还没有远端地址");
      return;
    }
    try {
      await navigator.clipboard.writeText(displayUrl);
      notify("仓库地址已复制");
    } catch {
      notify(displayUrl);
    }
  };

  const openRemote = () => {
    if (!displayUrl) {
      notify("还没有远端地址");
      return;
    }
    if (!/^https?:\/\//i.test(displayUrl)) {
      notify("这个远端地址没有网页入口，请复制地址使用");
      return;
    }
    window.open(displayUrl, "_blank", "noopener,noreferrer");
  };

  const openPullRequest = () => {
    if (!displayUrl) {
      notify("先连接远端仓库，才能创建 PR");
      return;
    }
    if (!/^https?:\/\//i.test(displayUrl)) {
      notify("这个远端地址没有网页入口，请复制地址到浏览器创建 PR");
      return;
    }
    const targetUrl = pullRequestUrl(displayUrl, branchName, remote?.provider);
    window.open(targetUrl, "_blank", "noopener,noreferrer");
  };

  return (
    <Modal title="代码仓库" onClose={onClose} wide>
      <div className="repo-modal">
        <div className="repo-head">
          <div className="repo-title">
            <span className={`repo-icon is-${mode}`.trim()}>
              <Icon name="folder" className="size-4" />
            </span>
            <div>
              <strong>{isConnected ? remoteLabel(remote) : isLocal ? "本地仓库" : "还没有连接代码仓库"}</strong>
              <span>
                <span className={`badge ${isConnected ? "warn" : ""}`.trim()}>{MODE_LABEL[mode] ?? mode}</span>
                {branchName ? <span className="badge">{branchName}</span> : null}
                {isConnected ? <span className="badge">{syncLabel(changed, ahead, behind)}</span> : null}
              </span>
            </div>
          </div>
          <div className="repo-head-actions">
            <button className="btn btn-ghost btn-sm" type="button" disabled={loading || Boolean(busy)} onClick={() => void load()}>
              {loading ? "读取中…" : "刷新"}
            </button>
            {isConnected ? (
              <button className="btn btn-ghost btn-sm" type="button" disabled={!canWrite || Boolean(busy)} onClick={() => openForm("workspace")}>
                切换仓库
              </button>
            ) : (
              <button className="btn btn-dark btn-sm" type="button" disabled={!canWrite || Boolean(busy)} onClick={() => openForm("workspace")}>
                连接远端
              </button>
            )}
          </div>
        </div>

        {unsupported ? (
          <div className="repo-banner is-warn">
            仓库接口还没就绪，当前只展示本地状态；连接/同步按钮会在服务端接口上线后生效。
          </div>
        ) : null}

        {error ? <div className="repo-error">{error}</div> : null}

        {loading && !repo ? (
          <div className="repo-loading">
            <span className="subagent-spinner" aria-hidden="true" />
            正在读取仓库状态…
          </div>
        ) : formOpen ? (
          <div className="repo-connect">
            <div className="repo-section-head">
              <strong>{isConnected ? "切换仓库" : "连接仓库"}</strong>
              <span>只加 remote 或克隆到独立 repo/，不会移动现有项目资料</span>
            </div>
            <div className="repo-targets">
              <button
                type="button"
                className={`repo-target ${target === "workspace" ? "is-on" : ""}`.trim()}
                onClick={() => setTarget("workspace")}
              >
                <b>关联现有工作区</b>
                <span>只添加 remote，当前文件不动</span>
              </button>
              <button
                type="button"
                className={`repo-target ${target === "repo" ? "is-on" : ""}`.trim()}
                onClick={() => setTarget("repo")}
              >
                <b>克隆远端仓库</b>
                <span>写入 workspace/repo，适合并行工作区</span>
              </button>
            </div>

            <label className="repo-field">
              <span>仓库地址</span>
              <input
                value={url}
                placeholder="https://github.com/org/repo.git 或 git@github.com:org/repo.git"
                disabled={Boolean(busy)}
                onChange={(event) => setUrl(event.target.value)}
              />
            </label>
            <div className="repo-form-grid">
              <label className="repo-field">
                <span>分支</span>
                <input value={branch} placeholder="main" disabled={Boolean(busy)} onChange={(event) => setBranch(event.target.value)} />
              </label>
              <label className="repo-field">
                <span>认证方式</span>
                <select value={authKind} disabled={Boolean(busy)} onChange={(event) => setAuthKind(event.target.value as "https" | "ssh")}>
                  <option value="https">HTTPS Token</option>
                  <option value="ssh">SSH Key</option>
                </select>
              </label>
            </div>

            {authKind === "https" ? (
              <label className="repo-field">
                <span>Token（只提交一次，不写入前端存储）</span>
                <input
                  type="password"
                  value={token}
                  autoComplete="off"
                  placeholder={remote?.hasCredential ? "已保存凭据；留空则复用" : "输入个人访问 Token"}
                  disabled={Boolean(busy)}
                  onChange={(event) => setToken(event.target.value)}
                />
              </label>
            ) : (
              <p className="modal-note">使用这台机器上的 SSH Key。确保公钥已添加到远端账号；不支持时请改用 HTTPS Token。</p>
            )}

            <label className="repo-remember">
              <input type="checkbox" checked={remember} disabled={Boolean(busy)} onChange={(event) => setRemember(event.target.checked)} />
              记住凭据（由服务端保存，前端只显示“已保存”）
            </label>
            <p className="modal-note">
              认证：{AUTH_LABEL[authKind]}。{remote?.hasCredential ? "当前已有保存的凭据，可直接留空复用。" : "首次连接需要提供凭据。"}
            </p>

            {job ? <JobSteps job={job} /> : null}

            <div className="repo-form-actions">
              <button className="btn btn-ghost btn-sm" type="button" disabled={Boolean(busy)} onClick={() => setFormOpen(false)}>
                取消
              </button>
              <button className="btn btn-dark btn-sm" type="button" disabled={Boolean(busy)} onClick={() => void connect()}>
                {busy === "connect" ? "连接中…" : target === "repo" ? "克隆并连接" : "关联并连接"}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="repo-basis">
              <div>
                <small>唯一仓库源</small>
                <strong title={uniqueRoot}>{uniqueRoot}</strong>
              </div>
              <div>
                <small>远端</small>
                <strong title={displayUrl}>{displayUrl || "没有远端"}</strong>
              </div>
              <div>
                <small>凭据</small>
                <strong>{remote?.hasCredential ? "已保存" : "未保存"}</strong>
              </div>
            </div>

            {remote ? (
              <div className="repo-remote">
                <span>
                  {remote.provider ? `${remote.provider} · ` : ""}
                  {remote.name || "origin"}
                </span>
                <div>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={copyRemote}>
                    复制地址
                  </button>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={openRemote}>
                    打开网页
                  </button>
                </div>
              </div>
            ) : null}

            {isConnected ? (
              <>
                <div className="repo-status-grid">
                  <div>
                    <small>工作区</small>
                    <strong>{changed ? `${changed} 个未提交改动` : "干净"}</strong>
                  </div>
                  <div>
                    <small>同步</small>
                    <strong>
                      领先 {ahead} / 落后 {behind}
                    </strong>
                  </div>
                  <div>
                    <small>最后提交</small>
                    <strong>{lastCommitLabel(repo)}</strong>
                  </div>
                </div>

                <div className="repo-actions">
                  <button className="btn btn-ghost btn-sm" type="button" disabled={!can("canFetch") || Boolean(busy)} onClick={() => void runAction("fetch")}>
                    {busy === "fetch" ? "获取中…" : "获取"}
                  </button>
                  <button className="btn btn-ghost btn-sm" type="button" disabled={!can("canPull") || Boolean(busy)} onClick={() => void runAction("pull")}>
                    {busy === "pull" ? "拉取中…" : "拉取"}
                  </button>
                  <button
                    className="btn btn-dark btn-sm"
                    type="button"
                    disabled={!can("canPush") || Boolean(busy) || ahead <= 0}
                    title={ahead <= 0 ? "没有需要推送的提交" : ""}
                    onClick={() => void runAction("push")}
                  >
                    {busy === "push" ? "推送中…" : "推送"}
                  </button>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={openPullRequest}>
                    创建 PR
                  </button>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => setDiffOpen(true)}>
                    看改动
                  </button>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => openOverlay("parallel")}>
                    看工作区
                  </button>
                  <button className="btn btn-ghost btn-sm" type="button" disabled={!can("canDisconnect") || Boolean(busy)} onClick={() => void disconnect()}>
                    断开连接
                  </button>
                </div>
              </>
            ) : (
              <div className="repo-empty">
                <div className="repo-empty-icon">
                  <Icon name="folder" className="size-7" />
                </div>
                <strong>{isLocal ? "这个项目只用本地仓库" : "这个项目还没有连接代码仓库"}</strong>
                <p>
                  {isLocal
                    ? "本地工作区仍可正常使用；连接远端后可以 fetch/pull/push。"
                    : "连接远端后可以同步代码、创建 PR；也可以继续只使用本地工作区。"}
                </p>
                <div className="repo-empty-actions">
                  <button className="btn btn-dark btn-sm" type="button" disabled={!canWrite} onClick={() => openForm("workspace")}>
                    连接远端
                  </button>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => setFormOpen(false)}>
                    仅用本地
                  </button>
                </div>
              </div>
            )}

            {parallel?.enabled || project.parallel ? (
              <div className="repo-banner is-warn">
                并行工作区使用独立 repo/，合并到 main 后仍需在“代码仓库”再推送一次；当前唯一仓库源：{uniqueRoot}
                {parallel?.repoPath ? `，并行仓库：${parallel.repoPath}` : ""}。
              </div>
            ) : null}

            {conflict.length ? (
              <div className="repo-conflict">
                <strong>拉取冲突 {conflict.length} 个文件，未自动合并</strong>
                <div className="file-chips">
                  {conflict.map((file) => (
                    <span className="file-chip" key={file}>
                      <Icon name="file" className="size-3.5" />
                      {file}
                    </span>
                  ))}
                </div>
                <button className="btn btn-ghost btn-sm" type="button" onClick={() => setDiffOpen(true)}>
                  去看改动
                </button>
              </div>
            ) : null}

            {!canWrite ? <p className="modal-note">只有项目管理员能连接、拉取、推送或断开仓库；你可以查看状态和改动。</p> : null}
          </>
        )}
      </div>

      {diffOpen ? (
        <DiffPanel
          projectId={project.id}
          scope="working"
          title="仓库工作区 · 未提交改动"
          agents={(project.assistants ?? []).map((agent) => agent.name)}
          onClose={() => setDiffOpen(false)}
        />
      ) : null}
    </Modal>
  );
}

function JobSteps({ job }: { job: RepoJob }) {
  return (
    <div className="repo-job">
      <div className="repo-job-head">
        <strong>{job.status === "done" ? "连接完成" : job.status === "error" ? "连接失败" : "正在连接…"}</strong>
        {job.error ? <span>{job.error}</span> : null}
      </div>
      {(job.steps ?? []).map((step) => (
        <div className={`repo-job-step is-${step.status ?? "pending"}`.trim()} key={step.key ?? step.label}>
          <span className="repo-job-dot" aria-hidden="true" />
          <span>{step.label ?? step.key}</span>
          {step.detail ? <span className="subagent-muted">{step.detail}</span> : null}
        </div>
      ))}
    </div>
  );
}

function remoteLabel(remote: RepoStatus["remote"]): string {
  const url = String(remote?.displayUrl || remote?.url || "").trim();
  if (!url) return "已连接代码仓库";
  return url.replace(/^https?:\/\//, "").replace(/\.git$/, "");
}

function lastCommitLabel(repo: RepoStatus | null): string {
  const commit = repo?.status?.lastCommit;
  if (!commit) return "暂无提交";
  const sha = String(commit.sha ?? "").slice(0, 7);
  const message = String(commit.message ?? "").split(/\r?\n/)[0];
  const time = commit.at ? ` · ${timeLabel(commit.at)}` : "";
  return [sha, message].filter(Boolean).join(" ") + time;
}

function syncLabel(changed: number, ahead: number, behind: number): string {
  const bits = [changed ? `${changed} 改动` : "干净"];
  if (ahead) bits.push(`领先 ${ahead}`);
  if (behind) bits.push(`落后 ${behind}`);
  return bits.join(" · ");
}

function isRepoUrl(value: string): boolean {
  return /^(https?:\/\/|ssh:\/\/|git@[^:\s]+:.+)$/i.test(value);
}

function pullRequestUrl(displayUrl: string, branch: string, provider?: string): string {
  const base = displayUrl.replace(/\.git$/, "").replace(/\/+$/, "");
  const branchPart = encodeURIComponent(branch || "main");
  const kind = String(provider ?? "").toLowerCase();
  if (kind.includes("gitlab")) return `${base}/-/compare/${branchPart}?expand=1`;
  if (kind.includes("gitee")) return `${base}/compare/${branchPart}...master`;
  if (kind.includes("github") || /github\.com/i.test(base)) return `${base}/compare/${branchPart}?expand=1`;
  return base;
}

function sleep(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
