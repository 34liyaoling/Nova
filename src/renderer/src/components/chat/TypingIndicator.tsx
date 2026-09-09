/**
 * Three bouncing dots used to indicate that the assistant is
 * composing a response. Uses the .typing-dot CSS animation
 * defined in index.css.
 */
export function TypingIndicator() {
  return (
    <div
      className="flex items-center gap-1 px-2 py-1"
      role="status"
      aria-label="正在输入"
    >
      <span className="typing-dot h-2 w-2 rounded-full bg-muted-foreground" />
      <span className="typing-dot h-2 w-2 rounded-full bg-muted-foreground" />
      <span className="typing-dot h-2 w-2 rounded-full bg-muted-foreground" />
    </div>
  )
}
