// What question forms and connect cards share: where they sit, and their keys.
import { useEffect, useRef, type ReactNode } from 'react'

/** Esc and Enter while a card is open. Capture phase, so Esc answers the card instead of stopping the run. */
export function useCardKeys(onEscape: () => void, onEnter: (e: KeyboardEvent) => boolean | void) {
  const escape = useRef(onEscape)
  const enter = useRef(onEnter)
  escape.current = onEscape
  enter.current = onEnter
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        escape.current()
      } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && enter.current(e) !== false) {
        // Returning false leaves Enter to the focused control (a button, a select).
        e.preventDefault()
        e.stopImmediatePropagation()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
}

/**
 * A dialog over the window, or, docked, a card where the composer of the chat that asked is.
 * Questions and connect cards belong to the conversation; tool approvals always interrupt.
 */
export function CardShell({ docked, className, labelledBy, children }: { docked?: boolean; className: string; labelledBy: string; children: ReactNode }) {
  if (docked)
    return (
      <div className={`dock-card ${className}`} role="group" aria-labelledby={labelledBy}>
        {children}
      </div>
    )
  return (
    <div className="overlay approval-overlay">
      <div className={`panel approval ${className}`} role="dialog" aria-labelledby={labelledBy}>
        {children}
      </div>
    </div>
  )
}
