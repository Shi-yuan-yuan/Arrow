import type { ReactNode } from "react";

export function PageHead({ title, meta, actions }: { title: string; meta?: string; actions?: ReactNode }) {
  return (
    <div className="page-bar">
      <div className="page-title">
        <h2>{title}</h2>
        {meta ? <span>{meta}</span> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </div>
  );
}
