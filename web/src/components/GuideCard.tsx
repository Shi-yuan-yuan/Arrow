import { useState } from "react";
import { Avatar } from "@/components/Avatar";

export function GuideCard() {
  const [open, setOpen] = useState(true);

  if (!open) {
    return (
      <div className="guide-collapsed">
        <span>项目使用说明</span>
        <button type="button" onClick={() => setOpen(true)}>
          展开
        </button>
      </div>
    );
  }

  return (
    <div className="guide-card">
      <div className="guide-top">
        <Avatar name="Arrow" color="#2f6f5e" size="sm" />
        <strong>Arrow</strong>
        <span>刚刚</span>
        <button type="button" onClick={() => setOpen(false)}>
          收起
        </button>
      </div>
      <div className="guide-body">
        <strong>这里是团队和 Agent 一起做事的地方</strong>
        <p>每个页签管一件事，别混着用：</p>
        <ul>
          <li>
            <b>协作群</b>：和 Agent 干活的地方。输入 @ 指定谁接，不写 @ 由主 Agent 兜底。
          </li>
          <li>
            <b>团队群</b>：只给真人沟通。需要总结讨论、研读资料时，@团队助手。
          </li>
          <li>
            <b>成员动态</b>：公告 + 谁在干活 + 每个人的任务进度。
          </li>
          <li>
            <b>计划</b>给自己列；<b>任务</b>派给别人；<b>与我相关</b>是 @ 你的消息和手上的事。
          </li>
        </ul>
      </div>
    </div>
  );
}
