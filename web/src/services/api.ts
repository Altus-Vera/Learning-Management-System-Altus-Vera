import axios from 'axios'
import { useAuthStore } from '../store/authStore'
import { endSession } from './session'

export const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL ?? '',
  timeout: 120_000,
  headers: { 'Content-Type': 'application/json' },
})

api.interceptors.request.use((config) => {
  const token = useAuthStore.getState().user?.token
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

// A free-plan API sleeps when idle and answers 502/503/504 (or nothing) for up to a minute while it wakes.
// Safe requests (GET, and sign-in) are retried quietly; changes are never repeated automatically.
const WAKE_RETRIES = 6
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const retryable = (err: { config?: { method?: string; url?: string }; response?: { status: number } }) => {
  const status = err.response?.status
  const waking = !err.response || status === 502 || status === 503 || status === 504
  const safe = err.config?.method === 'get' || err.config?.url === '/api/auth/login'
  return waking && safe
}

api.interceptors.response.use(
  (res) => res,
  async (err) => {
    const cfg = err.config as (typeof err.config & { _wakeTry?: number }) | undefined
    if (cfg && retryable(err) && (cfg._wakeTry ?? 0) < WAKE_RETRIES) {
      cfg._wakeTry = (cfg._wakeTry ?? 0) + 1
      await sleep(5_000)
      return api.request(cfg)
    }
    if (err.response?.status === 401 && !err.config?.url?.includes('/api/auth/')) {
      endSession(String(err.response?.data?.error ?? '').includes('signed out') ? 'revoked' : 'expired')
    }
    return Promise.reject(err)
  }
)

/** Wakes a sleeping API early (called when the sign-in page opens), so it is ready when the user signs in. */
export function warmUpApi() { api.get('/api/health', { timeout: 90_000 }).catch(() => undefined) }

/** Signs out on the server too, so the token cannot be reused, then wipes this browser's copy of the user's data. */
export async function signOut(reason?: 'idle') {
  try { if (useAuthStore.getState().user) await api.post('/api/auth/logout', undefined, { timeout: 8_000 }) } catch { /* already invalid or offline: clear locally anyway */ }
  endSession(reason)
}
