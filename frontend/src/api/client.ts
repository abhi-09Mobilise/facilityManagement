import axios from 'axios';

/**
 * Axios instance shared by every API call.
 *
 * - In dev the `/api` prefix is proxied by Vite (see vite.config.ts).
 * - In other envs, set VITE_API_BASE_URL to an absolute origin like
 *   "https://api.example.com" and we'll prepend it.
 */
const baseURL = (import.meta.env.VITE_API_BASE_URL || '') + '/api';

// withCredentials so the HttpOnly Embassy SSO session cookie (fm_session) rides
// along on same-origin API calls. Harmless for normal Bearer/localStorage logins.
const api = axios.create({ baseURL, withCredentials: true });

// Attach JWT to every outgoing request (normal login path). SSO cookie sessions
// have no localStorage token and rely on the cookie instead.
api.interceptors.request.use((cfg) => {
  const token = localStorage.getItem('fm_token');
  if (token) cfg.headers.Authorization = `Bearer ${token}`;
  return cfg;
});

// Globally bounce the user to /login on 401 — EXCEPT the /auth/me session probe
// (AuthContext uses it to detect a cookie session; a 401 there just means "no
// session", not "kick the user out").
api.interceptors.response.use(
  (res) => res,
  (err) => {
    const isMeProbe = typeof err?.config?.url === 'string' && err.config.url.includes('/auth/me');
    if (err?.response?.status === 401 && !isMeProbe && window.location.pathname !== '/login') {
      localStorage.removeItem('fm_token');
      localStorage.removeItem('fm_user');
      window.location.assign('/login');
    }
    return Promise.reject(err);
  }
);

export default api;
