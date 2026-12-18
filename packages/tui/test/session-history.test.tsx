import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_history",
  title: "History UX",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

function makeMessages() {
  return [
    {
      type: "assistant",
      id: "msg_a2",
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      finish: "stop",
      time: { created: 5, completed: 6 },
      content: [{ type: "text", text: "Agent final answer" }],
    },
    { type: "user", id: "msg_u2", text: "Second prompt", time: { created: 4 } },
    {
      type: "assistant",
      id: "msg_a1",
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      finish: "tool-calls",
      time: { created: 2, completed: 3 },
      content: [
        { type: "text", text: "Agent first step" },
        {
          type: "tool",
          name: "write",
          id: "call_write_1",
          time: { created: 2, completed: 3 },
          state: {
            status: "completed",
            input: { filePath: "src/app.ts", content: "export const app = 1\n" },
            metadata: {},
            content: [{ type: "text", text: "Wrote file" }],
          },
        },
      ],
    },
    { type: "user", id: "msg_u1", text: "First prompt", time: { created: 1 } },
  ]
}

test("clicking agent text opens Message Actions with Fork from here, Fork before, Revert, and Revert after", async () => {
  const forks: unknown[] = []
  const forked = { ...session, id: "ses_forked_after", title: "Forked branch" }

  await using setup = await createAppFixture({
    width: 112,
    height: 36,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: async (url, req) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${forked.id}`) return json({ data: forked })
      if (url.pathname === `/api/session/${session.id}/fork`) {
        forks.push(await req.json())
        return json({ data: forked })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: url.pathname.endsWith("/message") ? makeMessages() : [], cursor: {} })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((f) => f.includes("Agent first step"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  const rows = setup.captureCharFrame().split("\n")
  const y = rows.findIndex((r) => r.includes("Agent first step"))
  const x = rows[y]!.indexOf("Agent first step") + 2
  await setup.mockMouse.click(x, y)

  await setup.waitForFrame(
    (f) =>
      f.includes("Message Actions") &&
      f.includes("Fork from here") &&
      f.includes("Fork before") &&
      f.includes("Revert") &&
      f.includes("Revert after"),
  )

  await setup.mockInput.typeText("Fork from here")
  setup.mockInput.pressEnter()

  await setup.waitForFrame(() => forks.length > 0)
  expect(forks).toEqual([{ after: "msg_a1" }])
})

test("reverting an assistant message shows step count, resume hint, and resumes on Enter", async () => {
  const reverts: unknown[] = []
  const resumes: string[] = []
  const location = { directory, project: { id: "proj_test", directory, canonical: directory } }
  let activeSession: typeof session & { revert?: { messageID: string; files: [] } } = { ...session }

  await using setup = await createAppFixture({
    width: 112,
    height: 36,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: async (url, req) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
      if (url.pathname === "/api/session") return json({ data: [activeSession], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: activeSession })
      if (
        url.pathname === `/api/session/${session.id}/agent` ||
        url.pathname === `/api/session/${session.id}/model`
      )
        return new Response(null, { status: 204 })
      if (url.pathname === `/api/session/${session.id}/revert/stage`) {
        const body = (await req.json()) as { messageID: string }
        reverts.push(body)
        activeSession = { ...activeSession, revert: { messageID: body.messageID, files: [] } }
        queueMicrotask(() => {
          setup.events.emit({
            id: "evt_revert_staged",
            created: 10,
            type: "session.revert.staged",
            data: { sessionID: session.id, revert: { messageID: body.messageID, files: [] } },
          } as never)
        })
        return json({ data: activeSession })
      }
      if (url.pathname === `/api/session/${session.id}/resume`) {
        resumes.push(session.id)
        activeSession = { ...session }
        return new Response(null, { status: 204 })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: url.pathname.endsWith("/message") ? makeMessages() : [], cursor: {} })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((f) => f.includes("Agent final answer"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  const rows = setup.captureCharFrame().split("\n")
  const y = rows.findIndex((r) => r.includes("Agent final answer"))
  const x = rows[y]!.indexOf("Agent final answer") + 2
  await setup.mockMouse.click(x, y)

  await setup.waitForFrame((f) => f.includes("Message Actions") && f.includes("Revert"))
  await setup.mockInput.typeText("Revert")
  setup.mockInput.pressEnter()

  await setup.waitForFrame(
    (f) => f.includes("1 step reverted") && f.includes("Enter or /resume-here to continue"),
  )
  await setup.waitForVisualIdle({ quietFrames: 2 })
  expect(reverts).toEqual([{ messageID: "msg_a2" }])

  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => resumes.length > 0)
  expect(resumes).toEqual([session.id])
})

test("/timeline and /fork list assistant messages and support after/before forking", async () => {
  const forks: unknown[] = []
  const forked = { ...session, id: "ses_fork_timeline", title: "Fork timeline" }

  await using setup = await createAppFixture({
    width: 112,
    height: 36,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: async (url, req) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${forked.id}`) return json({ data: forked })
      if (url.pathname === `/api/session/${session.id}/fork`) {
        forks.push(await req.json())
        return json({ data: forked })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: url.pathname.endsWith("/message") ? makeMessages() : [], cursor: {} })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((f) => f.includes("Agent first step"))

  await setup.mockInput.typeText("/timeline")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((f) => f.includes("Timeline") && f.includes("Agent first step"))
  await setup.mockInput.typeText("Agent first step")
  setup.mockInput.pressEnter()

  await setup.waitForFrame((f) => f.includes("Message Actions") && f.includes("Fork before"))
  await setup.mockInput.typeText("Fork before")
  setup.mockInput.pressEnter()

  await setup.waitForFrame(() => forks.length === 1)
  expect(forks[0]).toEqual({ before: "msg_a1" })
})

test("right-clicking a tool row opens Message Actions for its assistant message", async () => {
  await using setup = await createAppFixture({
    width: 112,
    height: 36,
    config: { animations: false, session: { verbosity: "high" }, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: url.pathname.endsWith("/message") ? makeMessages() : [], cursor: {} })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((f) => f.includes("# Wrote"))
  await setup.waitForVisualIdle({ quietFrames: 3 })

  const rows = setup.captureCharFrame().split("\n")
  const y = rows.findIndex((r) => r.includes("# Wrote"))
  expect(y).toBeGreaterThan(-1)
  const x = Math.max(4, rows[y]!.indexOf("# Wrote") + 2)
  await setup.mockMouse.click(x, y, 2)

  await setup.waitForFrame((f) => f.includes("Message Actions") && f.includes("Fork from here"))
})

test("/fork on assistant message forks keeping that response (after)", async () => {
  const forks: unknown[] = []
  const forked = { ...session, id: "ses_fork_cmd", title: "Fork cmd" }

  await using setup = await createAppFixture({
    width: 112,
    height: 36,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: async (url, req) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${forked.id}`) return json({ data: forked })
      if (url.pathname === `/api/session/${session.id}/fork`) {
        forks.push(await req.json())
        return json({ data: forked })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: url.pathname.endsWith("/message") ? makeMessages() : [], cursor: {} })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((f) => f.includes("Agent first step"))

  await setup.mockInput.typeText("/fork")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((f) => f.includes("Fork session") && f.includes("Agent first step"))
  await setup.mockInput.typeText("Agent first step")
  setup.mockInput.pressEnter()

  await setup.waitForFrame(() => forks.length === 1)
  expect(forks[0]).toEqual({ after: "msg_a1" })
})

test("/resume-here works with 204 No Content and recovers or reports clearly on missing /resume endpoint (404 non-JSON)", async () => {
  const revertedSession = { ...session, revert: { messageID: "msg_a2", files: [] as unknown[] } }
  let activeSession: typeof session & { revert?: { messageID: string; files: unknown[] } } = { ...revertedSession }
  let serverHasResumeRoute = false
  let restarted = 0
  let resumed = 0

  await using setup = await createAppFixture({
    width: 112,
    height: 36,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    service: {
      reconnect: async () => ({ url: "http://127.0.0.1:0" }),
      restart: async () => {
        restarted += 1
        serverHasResumeRoute = true
      },
    },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [activeSession], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: activeSession })
      if (url.pathname === `/api/session/${session.id}/resume`) {
        if (!serverHasResumeRoute) return new Response(null, { status: 404 })
        resumed += 1
        activeSession = { ...session }
        return new Response(null, { status: 204 })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: url.pathname.endsWith("/message") ? makeMessages() : [], cursor: {} })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((f) => f.includes("Enter or /resume-here to continue"))

  await setup.mockInput.typeText("/resume-here")
  setup.mockInput.pressEnter()

  await setup.waitForFrame(() => restarted === 1 && resumed === 1)
  expect(restarted).toBe(1)
  expect(resumed).toBe(1)
})

test("/resume-here shows a clear error toast instead of UnsupportedContentType when unrecoverable", async () => {
  const revertedSession = { ...session, revert: { messageID: "msg_a2", files: [] } }

  await using setup = await createAppFixture({
    width: 112,
    height: 36,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [revertedSession], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: revertedSession })
      if (url.pathname === `/api/session/${session.id}/resume`) return new Response(null, { status: 404 })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: url.pathname.endsWith("/message") ? makeMessages() : [], cursor: {} })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((f) => f.includes("Enter or /resume-here to continue"))

  await setup.mockInput.typeText("/resume-here")
  setup.mockInput.pressEnter()

  await setup.waitForFrame((f) => f.includes("does not support /resume-here"))
  expect(setup.captureCharFrame()).not.toContain("UnsupportedContentType")
})
