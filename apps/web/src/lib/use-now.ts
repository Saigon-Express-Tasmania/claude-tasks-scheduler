import { useEffect, useState } from 'react'

/** Re-renders relative times without any network traffic. */
export function useNow(interval = 1000): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()) }, interval)
    return () => clearInterval(timer)
  }, [interval])
  return now
}
