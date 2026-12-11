import { useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { PageHead } from "@/components/PageHead";
import { timeLabel } from "@/lib/format";
import type { AssetFile, Project } from "@/lib/types";
import { useApp } from "@/store/app";

function FileCard({ file, project }: { file: AssetFile; project: Project }) {
  const deleteFile = useApp((store) => store.deleteFile);
  const notify = useApp((store) => store.notify);
  const removable = Boolean(file.path || file.key || file.storage === "remote");
  const demo = !file.path && !file.key && file.storage !== "remote";

  const remove = async () => {
    if (!window.confirm("删除这份资料？工作区里的文件也会一起删掉。")) return;
    try {
      await deleteFile(project.id, file.id);
      notify("已删除");
    } catch (error) {
      notify((error as Error).message);
    }
  };

  return (
    <article className="asset-card">
      <span className="asset-icon">
        <Icon name="file" className="size-5" />
      </span>
      <div className="asset-copy">
        <strong title={String(file.name ?? "")}>{file.name}</strong>
        <span>
          {file.by} · {timeLabel(file.at)} · {file.size}
        </span>
      </div>
      {removable ? (
        <>
          <button className="icon-btn asset-del" type="button" title="删除文件" onClick={() => void remove()}>
            <Icon name="x" className="size-4" />
          </button>
          {file.path || file.key ? (
            <a
              className="asset-open"
              href={`/api/projects/${encodeURIComponent(project.id)}/files/${encodeURIComponent(file.id)}/download`}
              title="打开 / 下载"
            >
              <Icon name="chevron" className="size-4" />
            </a>
          ) : (
            <span className="asset-demo" title={`文件在 ${file.remoteAgent ?? "Agent"} 的电脑上，这里只记名字`}>
              远端
            </span>
          )}
        </>
      ) : (
        demo && <span className="asset-demo">示例</span>
      )}
    </article>
  );
}

export function AssetsView({ project }: { project: Project }) {
  const createFolder = useApp((store) => store.createFolder);
  const uploadFiles = useApp((store) => store.uploadFiles);
  const notify = useApp((store) => store.notify);
  const inputRef = useRef<HTMLInputElement>(null);
  const [folder, setFolder] = useState("未分类");
  const [openFolders, setOpenFolders] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);

  const files = project.files ?? [];
  const folders = Array.isArray(project.assetFolders) && project.assetFolders.length ? [...project.assetFolders] : ["未分类"];
  for (const file of files) {
    const name = file.folder || "未分类";
    if (!folders.includes(name)) folders.push(name);
  }
  const groups = folders.map((name) => ({
    folder: name,
    items: files.filter((file) => (file.folder || "未分类") === name),
  }));

  const toggleFolder = (name: string) => {
    setOpenFolders((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  // Electron 不支持 window.prompt，改成页内输入行。
  const addFolder = async () => {
    const name = folderName.trim();
    if (!name || creatingBusy) return;
    setCreatingBusy(true);
    try {
      await createFolder(project.id, name);
      setOpenFolders((current) => new Set(current).add(name));
      setFolder(name);
      setCreating(false);
      setFolderName("");
      notify("文件夹建好了");
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setCreatingBusy(false);
    }
  };

  const upload = async (list: FileList | null) => {
    const picked = Array.from(list ?? []);
    if (!picked.length) return;
    setBusy(true);
    try {
      const count = await uploadFiles(project.id, folder, picked);
      notify(`已上传 ${count} 个文件到「${folder}」`);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  return (
    <div className="view-page">
      <PageHead
        title="资产"
        meta={`${files.length} 份资料`}
        actions={
          <>
            <select className="asset-folder-pick" title="上传到哪个文件夹" value={folder} onChange={(event) => setFolder(event.target.value)}>
              {folders.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <button
              className="btn btn-ghost btn-sm"
              type="button"
              onClick={() => {
                setCreating((open) => !open);
                setFolderName("");
              }}
            >
              新建文件夹
            </button>
            <button className="btn btn-ghost btn-sm" type="button" disabled={busy} onClick={() => inputRef.current?.click()}>
              <Icon name="upload" className="size-3.5" />
              {busy ? "上传中…" : "上传文件"}
            </button>
          </>
        }
      />
      <input ref={inputRef} type="file" multiple hidden onChange={(event) => void upload(event.target.files)} />
      {creating ? (
        <div className="asset-new-folder">
          <input
            className="inline-input"
            autoFocus
            placeholder="文件夹名字，例如：访谈记录"
            autoComplete="off"
            value={folderName}
            onChange={(event) => setFolderName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void addFolder();
              if (event.key === "Escape") setCreating(false);
            }}
          />
          <button className="btn btn-dark btn-sm" type="button" disabled={creatingBusy || !folderName.trim()} onClick={() => void addFolder()}>
            {creatingBusy ? "创建中…" : "建好"}
          </button>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => setCreating(false)}>
            取消
          </button>
        </div>
      ) : null}
      {groups.map(({ folder: name, items }) => (
        <section className="asset-folder" key={name}>
          <button className="asset-folder-head" type="button" title="点击折叠或展开" onClick={() => toggleFolder(name)}>
            <span className="folder-caret">{openFolders.has(name) ? "▾" : "▸"}</span>
            <strong>{name}</strong>
            <span>{items.length} 份</span>
          </button>
          {openFolders.has(name) ? (
            items.length ? (
              <div className="asset-grid">
                {items.map((file) => (
                  <FileCard key={file.id} file={file} project={project} />
                ))}
              </div>
            ) : (
              <p className="page-hint">这个文件夹还是空的。</p>
            )
          ) : null}
        </section>
      ))}
    </div>
  );
}
