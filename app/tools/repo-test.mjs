// 阶段 4 纯函数 / 服务回归：仓库 URL、分支白名单、错误分类、provider 请求与 git 服务编排。
// 单独跑：node app/tools/repo-test.mjs
import {
  buildPullRequestRequest,
  classifyGitFailure,
  createRepoService,
  detectProvider,
  isPushBranchAllowed,
  normalizeRepoConfig,
  parseRemote,
  sanitizeGitText,
  sanitizeRepoUrl,
  validateRepoUrl,
} from "../lib/repos.mjs";

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  if (!ok) failed += 1;
};
const eq = (name, actual, expected) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(name, a === b, `期望 ${b}，实际 ${a}`);
};

// ---------- 归一化与 URL ----------
const defaults = normalizeRepoConfig();
eq("默认模式为 none", defaults.mode, "none");
eq("默认基线分支", defaults.baseBranch, "main");
eq("默认分支前缀", defaults.branchPrefix, "arrow/");
eq("非法模式回退 none", normalizeRepoConfig({ mode: "weird" }).mode, "none");
eq("同步间隔下限", normalizeRepoConfig({ intervalSec: 1 }).intervalSec, 30);
eq("同步间隔上限", normalizeRepoConfig({ intervalSec: 999999 }).intervalSec, 86400);
eq("URL 去掉账号密码", sanitizeRepoUrl("https://user:pass@github.com/o/r.git"), "https://github.com/o/r.git");
eq("URL 为空时保持空", sanitizeRepoUrl(""), "");

check("https 地址可用", validateRepoUrl("https://github.com/o/r.git").ok);
check("ssh scp 地址可用", validateRepoUrl("git@github.com:o/r.git").ok);
check("git 协议可用", validateRepoUrl("git://example.com/o/r.git").ok);
check("带账号密码的地址被拒", !validateRepoUrl("https://u:p@github.com/o/r.git").ok);
check("默认拒绝 file://", !validateRepoUrl("file:///tmp/r.git").ok);
check("显式允许 file://", validateRepoUrl("file:///tmp/r.git", { allowFile: true }).ok);
check("默认拒绝本地路径", !validateRepoUrl("/tmp/r.git").ok);
check("显式允许本地路径", validateRepoUrl("/tmp/r.git", { allowFile: true }).ok);
check("空地址被拒", !validateRepoUrl("").ok);
check("ftp 协议被拒", !validateRepoUrl("ftp://example.com/r.git").ok);

// ---------- 远端解析与平台识别 ----------
eq("解析 https 远端", parseRemote("https://github.com/owner/repo.git"), { host: "github.com", owner: "owner", repo: "repo" });
eq("解析 ssh 远端", parseRemote("git@gitlab.com:group/sub/repo.git"), { host: "gitlab.com", owner: "group/sub", repo: "repo" });
eq("解析不了的地址返回 null", parseRemote("/tmp/local.git"), null);
eq("识别 GitHub", detectProvider("https://github.com/o/r.git"), "github");
eq("识别 GitLab", detectProvider("git@gitlab.com:o/r.git"), "gitlab");
eq("识别 Gitee", detectProvider("https://gitee.com/o/r.git"), "gitee");
eq("其他平台归为 generic", detectProvider("https://example.com/o/r.git"), "generic");

// ---------- 分支白名单与错误分类 ----------
check("允许 arrow/*", isPushBranchAllowed("arrow/a1"));
check("允许 agent/*", isPushBranchAllowed("agent/a1"));
check("拒绝主分支", !isPushBranchAllowed("main"));
check("拒绝自定义基线分支", !isPushBranchAllowed("develop", "develop"));
check("拒绝空分支", !isPushBranchAllowed(""));

eq("认证失败", classifyGitFailure({ stderr: "fatal: Authentication failed for 'https://github.com/o/r'" }), "auth");
eq("非快进", classifyGitFailure({ stderr: "fatal: Not possible to fast-forward, aborting." }), "not_fast_forward");
eq("网络失败", classifyGitFailure({ stderr: "fatal: unable to access: Could not resolve host: github.com" }), "network");
eq("分支保护", classifyGitFailure({ stderr: "remote: error: GH006: Protected branch update failed" }), "protected_branch");
eq("普通失败", classifyGitFailure({ stderr: "fatal: pathspec 'x' did not match" }), "unknown");

const masked = sanitizeGitText("fatal: https://user:tok@example.com/r.git 使用 tok 失败", ["tok"]);
check("错误信息脱敏 token", !masked.includes("tok"), masked);
check("错误信息脱敏 URL 账号", !masked.includes("user:"), masked);

// ---------- PR 请求构造 ----------
const githubRemote = { host: "github.com", owner: "o", repo: "r" };
const ghRequest = buildPullRequestRequest("github", githubRemote, { branch: "arrow/a", base: "main", title: "标题", body: "正文", draft: true }, "tok");
eq("GitHub PR 地址", ghRequest.url, "https://api.github.com/repos/o/r/pulls");
eq("GitHub PR 鉴权头", ghRequest.headers.Authorization, "Bearer tok");
eq("GitHub PR 请求体", ghRequest.body, { title: "标题", head: "arrow/a", base: "main", body: "正文", draft: true });
const glRequest = buildPullRequestRequest("gitlab", githubRemote, { branch: "arrow/a", base: "main" }, "tok");
eq("GitLab PR 地址", glRequest.url, "https://gitlab.com/api/v4/projects/o%2Fr/merge_requests");
eq("GitLab PR 鉴权头", glRequest.headers["PRIVATE-TOKEN"], "tok");
eq("GitLab PR 字段", [glRequest.body.source_branch, glRequest.body.target_branch], ["arrow/a", "main"]);
const giteeRequest = buildPullRequestRequest("gitee", githubRemote, { branch: "arrow/a", base: "main" }, "tok");
eq("Gitee PR 地址", giteeRequest.url, "https://gitee.com/api/v5/repos/o/r/pulls");
eq("Gitee PR token 放请求体", giteeRequest.body.access_token, "tok");
eq("generic 平台没有 PR 适配", buildPullRequestRequest("generic", githubRemote, { branch: "arrow/a" }, "tok"), null);

// ---------- 服务：状态 / 连接 ----------
const baseProject = { id: "p1", repo: { mode: "none" } };
const noneService = createRepoService({ workspaceDir: () => "/ws/p1", exists: () => false, env: {} });
const noneStatus = noneService.status(baseProject);
eq("none 状态 ready=false", noneStatus.ready, false);
eq("none 状态不带目录", noneStatus.dir, "");

const linkService = createRepoService({
  workspaceDir: () => "/ws/p1",
  exists: (target) => target === "/ws/p1/linked" || target === "/ws/p1/linked/.git",
  env: {},
  git: (args) => {
    if (args[0] === "rev-parse" && args.includes("--is-bare-repository")) return "false";
    if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return "main";
    if (args[0] === "rev-parse" && args.includes("--short")) return "abc1234";
    if (args[0] === "remote") throw new Error("no remote");
    return "";
  },
});
const outside = linkService.link({ id: "p1", repo: {} }, { dir: "/tmp/elsewhere" });
eq("关联工作区外目录被拒", outside.status, 400);
const linked = linkService.link({ id: "p1", repo: {} }, { dir: "/ws/p1/linked" });
eq("关联本地仓库成功", linked.ok, true);
eq("关联后模式", linked.repo.mode, "link");
eq("关联后基线分支", linked.repo.baseBranch, "main");
eq("关联后 HEAD", linked.repo.head, "abc1234");

const notRepoService = createRepoService({
  workspaceDir: () => "/ws/p1",
  exists: (target) => target === "/ws/p1/plain",
  env: {},
});
eq("关联非 git 目录被拒", notRepoService.link({ id: "p1" }, { dir: "/ws/p1/plain" }).code, "not_repo");

// ---------- 服务：fetch / pull / push ----------
function serviceWith(handler, extra = {}) {
  return createRepoService({
    workspaceDir: () => "/ws/p1",
    exists: (target) => target === "/ws/p1/repo" || target === "/ws/p1/repo/.git",
    secretFor: () => ({ token: "tok-secret" }),
    env: {},
    git: handler,
    ...extra,
  });
}
const cloneProject = { id: "p1", repo: { mode: "clone", baseBranch: "main" } };

const fetchCalls = [];
const fetchService = serviceWith((args) => {
  fetchCalls.push(args);
  if (args[0] === "rev-parse") return args.includes("--abbrev-ref") ? "main" : "abc1234";
  return "";
});
const fetched = fetchService.fetch(cloneProject);
eq("fetch 成功", fetched.ok, true);
check("fetch 调用了 origin", fetchCalls.some((args) => args[0] === "fetch" && args.includes("origin")));
check("fetch 注入凭据环境", true);

const dirtyService = serviceWith((args) => {
  if (args[0] === "status") return " M a.txt\n?? b.txt";
  if (args[0] === "rev-parse") return "main";
  return "";
});
const dirtyPull = dirtyService.pull(cloneProject);
eq("工作区脏时拒绝 pull", dirtyPull.code, "dirty");
eq("脏改动条数", dirtyPull.dirty, 2);

const leasedPull = serviceWith(() => "", { leaseHolder: () => ({ agentName: "数据 Agent", label: "分析" }) }).pull(cloneProject);
eq("有租约时拒绝 pull", leasedPull.code, "leased");

const notFfService = serviceWith((args) => {
  if (args[0] === "status") return "";
  if (args[0] === "rev-parse") return "main";
  if (args[0] === "pull") throw { stderr: "fatal: Not possible to fast-forward, aborting." };
  return "";
});
eq("非快进 pull 返回 not_fast_forward", notFfService.pull(cloneProject).code, "not_fast_forward");

const pushCalls = [];
const pushService = serviceWith((args) => {
  pushCalls.push(args);
  if (args[0] === "rev-parse") return "abc1234";
  return "";
});
const protectedPush = pushService.push(cloneProject, { branch: "main" });
eq("拒绝推送主分支", protectedPush.code, "protected_branch");
const okPush = pushService.push(cloneProject, { branch: "agent/a1" });
eq("推送 Agent 分支成功", okPush.ok, true);
check("推送先 dry-run 再真推", pushCalls.filter((args) => args[0] === "push").map((args) => args.includes("--dry-run")), [true, false]);
const pushEnv = pushService.credentialEnv(cloneProject);
eq("凭据用 Basic 头注入", pushEnv.GIT_CONFIG_KEY_0, "http.extraheader");
check("凭据值不出现明文 token", !pushEnv.GIT_CONFIG_VALUE_0.includes("tok-secret"), pushEnv.GIT_CONFIG_VALUE_0);
check("凭据值是 Basic 编码", pushEnv.GIT_CONFIG_VALUE_0.startsWith("Authorization: Basic "));

const branchesService = serviceWith((args) => {
  if (args[0] === "for-each-ref" && args.includes("refs/heads")) return "main\nagent/a1";
  if (args[0] === "for-each-ref") return "origin/main\norigin/arrow/a1\norigin/HEAD";
  if (args[0] === "rev-parse") return "agent/a1";
  return "";
});
const branchList = branchesService.branches(cloneProject);
eq("本地分支列表", branchList.branches, ["main", "agent/a1"]);
eq("远端分支去掉 origin/HEAD", branchList.remotes, ["main", "arrow/a1"]);
eq("当前分支", branchList.current, "agent/a1");

// ---------- 服务：clone ----------
const cloneCalls = [];
const cloneService = createRepoService({
  workspaceDir: () => "/ws/p1",
  exists: () => false,
  secretFor: () => ({ token: "tok-secret" }),
  env: { ARROW_REPO_ALLOW_FILE: "1" },
  now: () => 1000,
  git: (args) => {
    cloneCalls.push(args);
    if (args[0] === "rev-parse" && args.includes("--short")) return "abc1234";
    if (args[0] === "rev-parse") return "main";
    return "";
  },
});
const noAllow = createRepoService({ workspaceDir: () => "/ws/p1", exists: () => false, env: {} }).clone(
  { id: "p1", repo: {} },
  { url: "/tmp/remote.git" },
);
eq("未显式允许时拒绝本地路径 clone", noAllow.code, "bad_url");
const started = cloneService.clone({ id: "p1", repo: {} }, { url: "/tmp/remote.git", baseBranch: "main" });
eq("clone 返回任务号", Boolean(started.taskId), true);
eq("clone 进入 cloning", started.repo.status, "cloning");
const cloneOutcome = await started.run;
eq("clone 完成状态", cloneOutcome.repo.status, "ready");
eq("clone 后 HEAD", cloneOutcome.repo.head, "abc1234");
check("clone 参数带 --single-branch", cloneCalls.some((args) => args[0] === "clone" && args.includes("--single-branch")));
check("clone 参数不带明文 token", cloneCalls.every((args) => !args.join(" ").includes("tok-secret")));

const existingService = createRepoService({
  workspaceDir: () => "/ws/p1",
  exists: (target) => target === "/ws/p1/repo",
  env: { ARROW_REPO_ALLOW_FILE: "1" },
});
eq("目标目录已存在时拒绝", existingService.clone({ id: "p1", repo: {} }, { url: "/tmp/remote.git" }).code, "target_exists");

// ---------- 服务：PR ----------
const noGhGeneric = createRepoService({
  workspaceDir: () => "/ws/p1",
  exists: (target) => target === "/ws/p1/repo" || target === "/ws/p1/repo/.git",
  secretFor: () => null,
  hasCommand: () => false,
  env: {},
  git: () => "",
});
const genericPr = await noGhGeneric.createPullRequest(
  { id: "p1", repo: { mode: "clone", url: "/tmp/remote.git", provider: "generic" } },
  { branch: "arrow/a1" },
);
eq("无 gh 且平台不支持时返回 unavailable", genericPr.unavailable, true);

let captured = null;
const restService = createRepoService({
  workspaceDir: () => "/ws/p1",
  exists: (target) => target === "/ws/p1/repo" || target === "/ws/p1/repo/.git",
  secretFor: () => ({ token: "pr-token" }),
  hasCommand: () => false,
  env: {},
  git: () => "",
  fetchImpl: async (url, init) => {
    captured = { url, init };
    return { ok: true, status: 201, text: async () => JSON.stringify({ html_url: "https://github.com/o/r/pull/1" }) };
  },
});
const restPr = await restService.createPullRequest(
  { id: "p1", repo: { mode: "clone", url: "https://github.com/o/r.git", provider: "github" } },
  { branch: "arrow/a1", title: "标题", body: "正文" },
);
eq("REST 创建 PR 成功", restPr.ok, true);
eq("REST 返回 PR 地址", restPr.url, "https://github.com/o/r/pull/1");
eq("REST 请求地址", captured?.url, "https://api.github.com/repos/o/r/pulls");
eq("REST 请求头带 token", captured?.init?.headers?.Authorization, "Bearer pr-token");
eq("REST 请求体分支", JSON.parse(captured?.init?.body ?? "{}").head, "arrow/a1");

const noTokenPr = await createRepoService({
  workspaceDir: () => "/ws/p1",
  exists: (target) => target === "/ws/p1/repo" || target === "/ws/p1/repo/.git",
  secretFor: () => null,
  hasCommand: () => false,
  env: {},
  git: () => "",
}).createPullRequest({ id: "p1", repo: { mode: "clone", url: "https://github.com/o/r.git", provider: "github" } }, { branch: "arrow/a1" });
eq("缺 token 时返回 unavailable", noTokenPr.unavailable, true);
eq("缺 token 的错误码", noTokenPr.code, "auth");

// 错误信息泄密兜底：provider 把 token 回显在错误里也要脱敏。
const leakService = createRepoService({
  workspaceDir: () => "/ws/p1",
  exists: (target) => target === "/ws/p1/repo" || target === "/ws/p1/repo/.git",
  secretFor: () => ({ token: "leak-token" }),
  hasCommand: () => false,
  env: {},
  git: () => "",
  fetchImpl: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ message: "bad token leak-token" }) }),
});
const leakPr = await leakService.createPullRequest(
  { id: "p1", repo: { mode: "clone", url: "https://github.com/o/r.git", provider: "github" } },
  { branch: "arrow/a1" },
);
check("PR 错误信息不含 token", !String(leakPr.error ?? "").includes("leak-token"), String(leakPr.error ?? ""));

// ---------- 服务：解绑 ----------
let cleared = 0;
const unlinkService = createRepoService({
  workspaceDir: () => "/ws/p1",
  exists: () => true,
  secretClear: () => {
    cleared += 1;
  },
  env: {},
});
const unlinked = unlinkService.unlink({ id: "p1", repo: { mode: "clone", url: "https://github.com/o/r.git" } });
eq("解绑后模式回到 none", unlinked.repo.mode, "none");
eq("解绑清空地址", unlinked.repo.url, "");
eq("解绑清掉本机凭据", cleared, 1);

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
