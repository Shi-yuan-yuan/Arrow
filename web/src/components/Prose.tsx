import type { ReactNode } from "react";

const MENTION_RE = /@([^\s@，。；：、,.!?]{1,20})/g;

function inline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(MENTION_RE)) {
    const index = match.index ?? 0;
    if (index > last) parts.push(text.slice(last, index));
    parts.push(
      <span className="at-chip" key={`m-${index}`}>
        @{match[1]}
      </span>,
    );
    last = index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function withBold(line: string): ReactNode {
  const segments = line.split(/\*\*(.+?)\*\*/g);
  return segments.map((segment, index) =>
    index % 2 ? <strong key={`b-${index}`}>{segment}</strong> : <span key={`t-${index}`}>{inline(segment)}</span>,
  );
}

/** 轻量正文：段落、- 列表、**加粗**、@提及，和旧前端的 prose 保持一致。 */
export function Prose({ text, className = "" }: { text: string; className?: string }) {
  const lines = String(text ?? "").split("\n");
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];
  let bullets: string[] = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    blocks.push(
      <p key={`p-${blocks.length}`}>
        {paragraph.map((line, index) => (
          <span key={index}>
            {index ? <br /> : null}
            {withBold(line)}
          </span>
        ))}
      </p>,
    );
    paragraph = [];
  };

  const flushBullets = () => {
    if (!bullets.length) return;
    blocks.push(
      <ul key={`u-${blocks.length}`}>
        {bullets.map((item, index) => (
          <li key={index}>{withBold(item)}</li>
        ))}
      </ul>,
    );
    bullets = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushParagraph();
      flushBullets();
      continue;
    }
    if (/^[-·]\s*/.test(line)) {
      flushParagraph();
      bullets.push(line.replace(/^[-·]\s*/, ""));
    } else {
      flushBullets();
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushBullets();

  return <div className={`prose-arrow ${className}`.trim()}>{blocks}</div>;
}
