import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { apiGet, apiPost } from "@/lib/api";
import { useApp } from "@/store/app";

interface LoginStatus {
  status?: string;
  url?: string;
  message?: string;
}

export function CodebuddyLoginModal({ onClose }: { onClose: () => void }) {
  const reload = useApp((store) => store.reload);
  const notify = useApp((store) => store.notify);
  const [checked, setChecked] = useState(false);
  const [status, setStatus] = useState<LoginStatus>({ status: "idle" });
  const pollRef = useRef<number | null>(null);

  const stopPoll = useCallback(() => {
    if (pollRef.current) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const poll = useCallback(() => {
    stopPoll();
    pollRef.current = window.setInterval(() => {
      void apiGet<LoginStatus>("/api/agents/codebuddy/login/status")
        .then((next) => {
          setStatus(next);
          if (next.status === "success") {
            stopPoll();
            notify("登录好了，现在可以回去发一句话");
            void reload();
          }
          if (next.status === "failed") stopPoll();
        })
        .catch(() => {
          /* 下一轮再试 */
        });
    }, 2000);
  }, [notify, reload, stopPoll]);

  useEffect(() => {
    void apiGet<{ loggedIn?: boolean }>("/api/agents/codebuddy/auth")
      .then((result) => {
        if (result.loggedIn) setStatus({ status: "success", message: "已经登录好了，可以直接干活" });
      })
      .catch(() => {
        /* 没登录就走下面的授权流程 */
      })
      .finally(() => setChecked(true));
    return stopPoll;
  }, [stopPoll]);

  const start = async () => {
    setStatus({ status: "starting", message: "正在准备授权页面…" });
    try {
      const next = await apiPost<LoginStatus>("/api/agents/codebuddy/login/start", {});
      setStatus(next);
      if (next.status === "waiting") {
        if (next.url) window.open(next.url, "_blank", "noopener");
        poll();
      }
    } catch (error) {
      setStatus({ status: "failed", message: (error as Error).message });
    }
  };

  const waiting = status.status === "starting" || status.status === "waiting";
  const done = status.status === "success";

  return (
    <Modal title="让助手在这里干活" onClose={onClose}>
      {!checked ? (
        <div className="login-wait">
          <span className="spinner" />
          <div className="login-copy">
            <b>正在看它有没有登录…</b>
            <p>稍等一下。</p>
          </div>
        </div>
      ) : done ? (
        <div className="login-wait">
          <span className="login-state done">✓</span>
          <div className="login-copy">
            <b>{status.message || "已经登录好了"}</b>
            <p>现在回去发一句话，它就会用真实模型回答。</p>
          </div>
        </div>
      ) : waiting ? (
        <div className="login-wait">
          <span className="spinner" />
          <div className="login-copy">
            <b>{status.message || "正在准备授权页面…"}</b>
            <p>网页里登录完回到这里就行，这里会自动变成「登录好了」。</p>
          </div>
        </div>
      ) : status.status === "failed" ? (
        <div className="login-wait">
          <span className="login-state bad">!</span>
          <div className="login-copy">
            <b>{status.message || "登录没成功"}</b>
            <p>可以重试一次，或者稍后再说。</p>
          </div>
        </div>
      ) : (
        <div className="login-hero">
          <div className="login-icon">
            <Icon name="spark" className="size-6" />
          </div>
          <div className="login-copy">
            <b>登录一次，以后都在这里直接干活</b>
            <p>不用输命令。点下面的按钮，浏览器会打开授权页，用微信、iOA 或 GitHub 登录就行。</p>
          </div>
        </div>
      )}

      {status.url ? (
        <a className="login-link" href={status.url} target="_blank" rel="noopener">
          再打开一次授权页 ↗
        </a>
      ) : null}

      <div className="modal-actions">
        {done ? (
          <button className="btn btn-dark" type="button" onClick={onClose}>
            回去干活
          </button>
        ) : waiting ? (
          <button className="btn btn-ghost" type="button" onClick={onClose}>
            取消
          </button>
        ) : status.status === "failed" ? (
          <>
            <button className="btn btn-ghost" type="button" onClick={onClose}>
              稍后再说
            </button>
            <button className="btn btn-dark" type="button" onClick={() => void start()}>
              重试
            </button>
          </>
        ) : (
          <>
            <button className="btn btn-ghost" type="button" onClick={onClose}>
              稍后再说
            </button>
            <button className="btn btn-dark" type="button" onClick={() => void start()}>
              打开授权页面
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
