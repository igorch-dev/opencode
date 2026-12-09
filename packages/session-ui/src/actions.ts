import type { PromptAttachment } from "@opencode/client/promise"

export type SessionUserComment =
  | {
      type?: "file"
      path: string
      comment: string
      selection?: {
        startLine: number
        endLine: number
      }
    }
  | {
      /** A comment on something other than file lines, such as an element picked in a page. */
      type: "note"
      comment: string
      label: string
      title?: string
      subtitle?: string
      icon: string
    }
  | {
      /** Plain text quoted from the session timeline, or from the named source, with an optional comment. */
      type: "quote"
      text: string
      comment?: string
      source?: { label: string; icon: string }
    }

/** An attachment delivered to the model as a path on the server instead of inline bytes. */
export type SessionUserAttachmentReference = {
  name: string
  mime: string
  path: string
  mentions?: ReadonlyArray<{ start: number; end: number; text: string }>
}

export type SessionQuestionChoice = {
  header: string
  question: string
  options: ReadonlyArray<{ label: string; description: string }>
  multiple?: boolean
  custom?: boolean
}

export type SessionQuestionRevisionInput = {
  sessionID: string
  messageID: string
  callID: string
  questions: ReadonlyArray<SessionQuestionChoice>
  answers: string[][]
  mode?: "fork" | "revert"
}

export type SessionUserActions = {
  openAttachment?: (file: PromptAttachment) => void
  /** Opens the model picker, which a budget notice offers when a budget pauses the model in use. */
  chooseModel?: () => void
  revert?: (input: { sessionID: string; messageID: string }) => Promise<void> | void
  /** Starts a new session branching before or after a message. */
  fork?: (input: { sessionID: string; messageID: string; mode?: "before" | "after" }) => Promise<void> | void
  /** Opens editor / commits revised answers for a completed question tool call. */
  reviseQuestion?: (input: SessionQuestionRevisionInput) => Promise<void> | void
  /** Resumes execution from a reverted boundary without requiring a new prompt. */
  resume?: (input: { sessionID: string }) => Promise<void> | void
  /**
   * An input the server has not delivered yet. Like the TUI, a pending steer can move to the queue or be deleted;
   * it shows as waiting only while `steering` behind delivered work or `stranded` by an execution that ended.
   * `sending` is a prompt this client shows before it can send it; it waits without actions until the server has it.
   */
  pending?: {
    status: (messageID: string) => "starting" | "steering" | "stranded" | "queued" | "sending" | undefined
    queue: (input: { sessionID: string; messageID: string }) => Promise<void>
    remove: (input: { sessionID: string; messageID: string }) => Promise<void>
  }
}
