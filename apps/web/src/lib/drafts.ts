/** Unsaved editor text, kept only in this browser. */
export interface LocalDraft<T> { values: T; savedAt: number; baseUpdatedAt: string | null }

const PREFIX = 'scheduler:draft:'
const keyFor = (userId: string, id: string) => `${PREFIX}${userId}:${id}`

export function saveDraft<T>(userId: string, id: string, values: T, baseUpdatedAt: string | null): boolean {
  try {
    localStorage.setItem(keyFor(userId, id), JSON.stringify({ values, savedAt: Date.now(), baseUpdatedAt }))
    return true
  } catch {
    return false // storage full or blocked
  }
}

export function loadDraft<T>(userId: string, id: string): LocalDraft<T> | null {
  try {
    return JSON.parse(localStorage.getItem(keyFor(userId, id)) ?? 'null') as LocalDraft<T> | null
  } catch {
    return null
  }
}

export const clearDraft = (userId: string, id: string) => localStorage.removeItem(keyFor(userId, id))

const draftKeys = () => Object.keys(localStorage).filter((key) => key.startsWith(PREFIX))
export const countDrafts = () => draftKeys().length
export const clearAllDrafts = () => draftKeys().forEach((key) => localStorage.removeItem(key))
