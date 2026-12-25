import { apiRequest, refreshSession } from './apiClient.js';
import { useAuthStore } from '../stores/authStore.js';

const json = (body) => ({ method: 'POST', body });

export const authService = {
  register: (input) => apiRequest('/auth/register', { ...json(input), client: true }),

  async login(input) {
    const payload = await apiRequest('/auth/login', { ...json(input), client: true });
    useAuthStore.getState().setSession({ user: payload.user, accessToken: payload.accessToken });
    return payload.user;
  },

  /** Restores the session after a page reload using the httpOnly refresh cookie. */
  async restoreSession() {
    try {
      await refreshSession();
      return true;
    } catch {
      useAuthStore.getState().clearSession();
      return false;
    }
  },

  async logout() {
    try {
      await apiRequest('/auth/logout', { ...json(undefined), client: true });
    } finally {
      useAuthStore.getState().clearSession();
    }
  },
};
