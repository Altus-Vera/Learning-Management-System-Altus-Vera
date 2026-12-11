import { useAuthStore } from '../store/authStore'
import { queryClient } from './queryClient'

/** Browser storage keys that hold one person's data. Theme and the remembered e-mail are device settings and stay. */
const USER_KEYS = ['lms-auth', 'lms-prefs-v1', 'lms-ui', 'lms-last-active']

/** Minutes without any activity before the session ends (default 30). */
const IDLE_MINUTES = Number(import.meta.env.VITE_IDLE_TIMEOUT_MINUTES ?? 30)

export type EndReason = 'idle' | 'expired' | 'signed-out-elsewhere' | 'revoked'

export const END_MESSAGES: Record<EndReason, string> = {
  idle: `You were signed out after ${IDLE_MINUTES} minutes without activity.`,
  expired: 'Your session has expired. Please log in again.',
  'signed-out-elsewhere': 'You signed out in another tab.',
  revoked: 'Your session is no longer valid. Please log in again.',
}

/** Removes every trace of the previous user from this browser: cached queries, stored preferences and the token. */
export function clearClientData() {
  queryClient.clear()
  for (const k of USER_KEYS) localStorage.removeItem(k)
  sessionStorage.clear()
}

/**
 * Ends the session on this device. A full page load (not client-side navigation) is used on purpose,
 * so no in-memory data of the previous user (courses, messages, grades) survives.
 */
export function endSession(reason?: EndReason) {
  clearClientData()
  window.location.replace(reason ? `/login?reason=${reason}` : '/login')
}

function tokenExpiry(token: string | undefined): number | null {
  try {
    const exp = JSON.parse(atob(token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp
    return typeof exp === 'number' ? exp * 1000 : null
  } catch { return null }
}

const LAST_ACTIVE_KEY = 'lms-last-active'

/**
 * Watches the signed-in session: ends it when idle (shared across tabs), when the token expires,
 * and when the user signs out or a different user signs in from another tab. Returns a cleanup function.
 */
export function startSessionWatch(onIdle: () => void): () => void {
  const user = useAuthStore.getState().user
  if (!user) return () => {}
  const idleMs = IDLE_MINUTES * 60_000
  const exp = tokenExpiry(user.token)

  let lastWrite = 0
  const markActive = () => {
    const now = Date.now()
    if (now - lastWrite > 15_000) { lastWrite = now; localStorage.setItem(LAST_ACTIVE_KEY, String(now)) }
  }
  markActive()
  const events = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const
  events.forEach((e) => window.addEventListener(e, markActive, { passive: true }))

  const check = () => {
    const now = Date.now()
    if (exp && now >= exp) return endSession('expired')
    const last = Number(localStorage.getItem(LAST_ACTIVE_KEY) ?? now)
    if (idleMs > 0 && now - last >= idleMs) onIdle()
  }
  const timer = window.setInterval(check, 15_000)
  document.addEventListener('visibilitychange', check)

  // Another tab signed out, or signed in as someone else: never keep showing this user's data.
  const onStorage = (e: StorageEvent) => {
    if (e.key !== 'lms-auth' && e.key !== null) return
    let other: string | null = null
    try { other = e.newValue ? JSON.parse(e.newValue)?.state?.user?.userId ?? null : null } catch { other = null }
    if (other !== user.userId) endSession(other ? undefined : 'signed-out-elsewhere')
  }
  window.addEventListener('storage', onStorage)

  return () => {
    events.forEach((e) => window.removeEventListener(e, markActive))
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', check)
    window.removeEventListener('storage', onStorage)
  }
}

// The Back button can restore a page from memory (back/forward cache) after sign-out, with the old user's data
// still on screen. If the restored page's session is gone from storage, reload so the login page is shown instead.
window.addEventListener('pageshow', (e) => {
  if (!e.persisted) return
  const memUser = useAuthStore.getState().user?.userId ?? null
  let stored: string | null = null
  try { stored = JSON.parse(localStorage.getItem('lms-auth') ?? 'null')?.state?.user?.userId ?? null } catch { stored = null }
  if (memUser !== stored) window.location.reload()
})
