import { create } from 'zustand';

/** Client-only UI state. Server data never belongs here. */
export const useUiStore = create((set) => ({
  navOpen: false,
  setNavOpen: (navOpen) => set({ navOpen }),
  toggleNav: () => set((state) => ({ navOpen: !state.navOpen })),
}));
