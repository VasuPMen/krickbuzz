import { create } from 'zustand';

/**
 * Session state. The access token lives only in memory: it is never written to localStorage or
 * sessionStorage, so script running on another origin cannot read it after a page reload.
 * The refresh token is an httpOnly cookie that browser code cannot read at all.
 */
export const useAuthStore = create((set) => ({
  status: 'unknown', // 'unknown' | 'authenticated' | 'anonymous'
  user: null,
  accessToken: null,
  setSession: ({ user, accessToken }) => set({ status: 'authenticated', user, accessToken }),
  clearSession: () => set({ status: 'anonymous', user: null, accessToken: null }),
  setAccessToken: (accessToken) => set({ accessToken }),
}));
