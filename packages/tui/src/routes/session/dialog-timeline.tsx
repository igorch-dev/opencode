import { createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"
import { DialogSelect, type DialogSelectOption } from "../../ui/dialog-select"
import { DialogMessage } from "./dialog-message"
import { DIALOG_LIST_INSET, useDialog } from "../../ui/dialog"
import { useToast } from "../../ui/toast"
import { historyEntries } from "./history-entries"

export function DialogTimeline(props: {
  sessionID: string
  onQuestion?: (messageID: string, callID: string, mode?: "fork" | "revert") => void
  onMove: (messageID: string) => void
  beforePublish?: () => void
}) {
  const data = useData()
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const [loading, setLoading] = createSignal(data.session.message.more(props.sessionID))

  onMount(() => {
    dialog.setSize("large")
  })

  createEffect(
    on([() => props.sessionID, () => data.session.message.more(props.sessionID)], ([sessionID, more]) => {
      if (!more) return setLoading(false)
      const controller = new AbortController()
      setLoading(true)
      onCleanup(() => {
        controller.abort()
        setLoading(false)
      })
      void data.session.message
        .loadMore(sessionID, { all: true, signal: controller.signal, beforePublish: props.beforePublish })
        .catch((error) => {
          if (!controller.signal.aborted) toast.error(error)
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false)
        })
    }),
  )

  const options = createMemo((): DialogSelectOption<string>[] => {
    return historyEntries(data.session.message.list(props.sessionID)).map((entry): DialogSelectOption<string> => {
      if (entry.kind === "question") {
        return {
          title: entry.title,
          description: entry.description,
          value: entry.value,
          footer: entry.footer,
          onSelect: () => props.onQuestion?.(entry.messageID, entry.callID),
        }
      }
      return {
        title: entry.title,
        description: entry.description,
        value: entry.value,
        footer: entry.footer,
        onSelect: (d) => {
          d.replace(() => (
            <DialogMessage
              messageID={entry.messageID}
              sessionID={props.sessionID}
              onQuestion={props.onQuestion}
              onMove={props.onMove}
            />
          ))
        },
      }
    })
  })

  const status = (text: string) => (
    <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
      <text fg={theme.text.muted}>{text}</text>
    </box>
  )

  return (
    <DialogSelect
      onMove={(option) => props.onMove(option.value.split(":")[0])}
      title="Timeline"
      searchInTitle
      titlePlaceholder="Search timeline"
      preserveSelection
      footer={
        loading() && options().length > 0 ? <text fg={theme.text.muted}>Loading session history…</text> : undefined
      }
      emptyView={loading() ? status("Loading session history…") : undefined}
      noMatchView={
        loading() ? status(options().length > 0 ? "No matches yet…" : "Loading session history…") : undefined
      }
      options={options()}
    />
  )
}
