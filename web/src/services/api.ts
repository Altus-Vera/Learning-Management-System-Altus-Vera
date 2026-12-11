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

api.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401 && !err.config?.url?.includes('/api/auth/')) {
      endSession(String(err.response?.data?.error ?? '').includes('signed out') ? 'revoked' : 'expired')
    }
    return Promise.reject(err)
  }
)

/** Signs out on the server too, so the token cannot be reused, then wipes this browser's copy of the user's data. */
export async function signOut(reason?: 'idle') {
  try { if (useAuthStore.getState().user) await api.post('/api/auth/logout', undefined, { timeout: 8_000 }) } catch { /* already invalid or offline: clear locally anyway */ }
  endSession(reason)
}
