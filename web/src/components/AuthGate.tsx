import { useState, type FormEvent } from "react";
import { useApp } from "@/store/app";

type Mode = "login" | "register";

export function AuthGate() {
  const login = useApp((store) => store.login);
  const register = useApp((store) => store.register);
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const isRegister = mode === "register";

  const switchMode = () => {
    setMode(isRegister ? "login" : "register");
    setError("");
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      if (isRegister) await register(email.trim(), password, name.trim());
      else await login(email.trim(), password);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <form
        className="w-full max-w-sm rounded-2xl border p-8 shadow-sm"
        style={{ background: "var(--arrow-panel)", borderColor: "var(--arrow-line)" }}
        onSubmit={submit}
        autoComplete="on"
      >
        <div className="text-lg font-semibold tracking-tight" style={{ color: "var(--arrow-accent)" }}>
          Arrow
        </div>
        <h1 className="mt-4 text-xl font-semibold">{isRegister ? "注册账号" : "登录协作台"}</h1>
        <p className="mt-2 text-sm" style={{ color: "var(--arrow-muted)" }}>
          用邮箱和密码进来，多个窗口自动同步。
        </p>

        <label className="mt-6 block text-sm">
          <span style={{ color: "var(--arrow-muted)" }}>邮箱</span>
          <input
            className="mt-1 w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus:border-[var(--arrow-accent)]"
            style={{ borderColor: "var(--arrow-line)" }}
            type="email"
            autoComplete="email"
            spellCheck={false}
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>

        <label className="mt-4 block text-sm">
          <span style={{ color: "var(--arrow-muted)" }}>密码</span>
          <input
            className="mt-1 w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus:border-[var(--arrow-accent)]"
            style={{ borderColor: "var(--arrow-line)" }}
            type="password"
            autoComplete={isRegister ? "new-password" : "current-password"}
            minLength={6}
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>

        {isRegister && (
          <label className="mt-4 block text-sm">
            <span style={{ color: "var(--arrow-muted)" }}>你的名字</span>
            <input
              className="mt-1 w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus:border-[var(--arrow-accent)]"
              style={{ borderColor: "var(--arrow-line)" }}
              autoComplete="nickname"
              maxLength={12}
              placeholder="比如 陈老师"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
        )}

        {error && <p className="mt-4 text-sm" style={{ color: "#d4574e" }}>{error}</p>}

        <button
          className="mt-6 w-full rounded-lg px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
          style={{ background: "var(--arrow-accent)" }}
          type="submit"
          disabled={busy}
        >
          {busy ? "请稍候…" : isRegister ? "注册并进入" : "登录"}
        </button>

        <button className="mt-3 w-full text-center text-sm" style={{ color: "var(--arrow-muted)" }} type="button" onClick={switchMode}>
          {isRegister ? "已有账号？去登录" : "还没有账号？注册一个"}
        </button>

        <p className="mt-6 text-center text-xs" style={{ color: "var(--arrow-muted)" }}>
          当前服务：{location.origin}
        </p>
      </form>
    </div>
  );
}
