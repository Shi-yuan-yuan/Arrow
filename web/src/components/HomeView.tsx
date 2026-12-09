import { useState } from "react";
import { Icon } from "@/components/icons";
import { useApp } from "@/store/app";

export function HomeView() {
  const createProject = useApp((store) => store.createProject);
  const notify = useApp((store) => store.notify);
  const [sentence, setSentence] = useState("");
  const [busy, setBusy] = useState(false);

  const start = async () => {
    const text = sentence.trim();
    if (!text || busy) return;
    setBusy(true);
    try {
      await createProject(text);
      setSentence("");
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="home">
      <h2>想做哪件事？</h2>
      <p className="sub">写一句话就能开始；助手会一步步做给你看。</p>
      <div className="composer">
        <textarea
          rows={3}
          value={sentence}
          placeholder="例如：帮我把白洋淀的水质资料理清楚，月底前交一份报告"
          onChange={(event) => setSentence(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void start();
            }
          }}
        />
        <div className="tools">
          <button className={`send ${sentence.trim() ? "ready" : ""}`.trim()} type="button" title="开始" onClick={() => void start()}>
            <Icon name="send" className="size-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
