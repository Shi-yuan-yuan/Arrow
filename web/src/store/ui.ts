import { create } from "zustand";

export type Overlay = "agents" | "executions" | "parallel" | "login" | "settings" | "agentSuggest" | "repo";

interface UiStore {
  overlay: Overlay | null;
  open: (overlay: Overlay) => void;
  close: () => void;
}

export const useUi = create<UiStore>((set) => ({
  overlay: null,
  open: (overlay) => set({ overlay }),
  close: () => set({ overlay: null }),
}));
