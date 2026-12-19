import { AgentAutoSetupModal } from "@/components/AgentAutoSetupModal";
import { AgentSettingsModal } from "@/components/AgentSettingsModal";
import { CodebuddyLoginModal } from "@/components/CodebuddyLoginModal";
import { ExecutionsModal } from "@/components/ExecutionsModal";
import { ParallelModal } from "@/components/ParallelModal";
import { RepoModal } from "@/components/RepoModal";
import { SettingsModal } from "@/components/SettingsModal";
import type { Project } from "@/lib/types";
import { useUi } from "@/store/ui";

export function ModalHost({ project }: { project: Project | null }) {
  const overlay = useUi((store) => store.overlay);
  const close = useUi((store) => store.close);

  if (!overlay) return null;
  if (overlay === "settings") return <SettingsModal onClose={close} />;
  if (overlay === "agents") return <AgentSettingsModal onClose={close} />;
  if (overlay === "executions") return <ExecutionsModal onClose={close} />;
  if (overlay === "login") return <CodebuddyLoginModal onClose={close} />;
  if (overlay === "parallel" && project) return <ParallelModal project={project} onClose={close} />;
  if (overlay === "agentSuggest" && project) return <AgentAutoSetupModal project={project} onClose={close} />;
  if (overlay === "repo" && project) return <RepoModal project={project} onClose={close} />;
  return null;
}
