import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Fiber, Schema } from "effect"
import { CodeMode, Tool } from "@opencode/codemode"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeRepl } from "@opencode/core/codemode/repl"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { Snapshot } from "@opencode/core/snapshot"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { initGit } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      CodeModeRepl.node,
      Job.node,
      SessionProjector.node,
      SessionInbox.node,
      Session.node,
      LocationServiceMap.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(tempGlobalLayer),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      offlineModels,
    ],
  ),
)

describe("Session.revert files", () => {
  it.live(
    "undoes and restores a file rename without losing either path",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "project")
        const original = path.join(directory, "old name.txt")
        const renamed = path.join(directory, "new name.txt")
        yield* Effect.promise(async () => {
          await fs.mkdir(directory)
          await Bun.write(original, "Preserve this content.\n")
          await Bun.write(path.join(directory, "unrelated.txt"), "Unrelated content.\n")
          await $`git init -q`.cwd(directory).quiet()
          await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
        })

        const session = yield* Session.Service
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const created = yield* session.create({ location: { directory: AbsolutePath.make(directory) } })
        const prompt = yield* session.prompt({ sessionID: created.id, text: "Rename the file", resume: false })
        yield* SessionInbox.promote(database.db, bus, created.id, "steer")

        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const snapshot = yield* Snapshot.Service
          const before = yield* snapshot.capture()
          if (!before) throw new Error("Initial snapshot missing")
          const assistantMessageID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: created.id,
            assistantMessageID,
            agent: Agent.defaultID,
            model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
            snapshot: before,
            started: 0,
          })
          yield* Effect.promise(() => fs.rename(original, renamed))
          const after = yield* snapshot.capture()
          if (!after) throw new Error("Renamed snapshot missing")
          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID: created.id,
            assistantMessageID,
            finish: "stop",
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            snapshot: after,
            files: yield* snapshot.files({ from: before, to: after }),
          })

          yield* Effect.promise(() => Bun.write(path.join(directory, "unrelated.txt"), "Keep this later edit.\n"))
          const reverted = yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id })
          expect({
            original: yield* Effect.promise(() => Bun.file(original).exists()),
            renamed: yield* Effect.promise(() => Bun.file(renamed).exists()),
          }).toEqual({ original: true, renamed: false })
          expect(yield* Effect.promise(() => Bun.file(original).text())).toBe("Preserve this content.\n")
          expect(reverted.files?.map((file) => [file.file, file.status])).toEqual([
            ["new name.txt", "deleted"],
            ["old name.txt", "added"],
          ])
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "unrelated.txt")).text())).toBe(
            "Keep this later edit.\n",
          )

          yield* session.revert.clear(created.id)
          expect(yield* Effect.promise(() => Bun.file(original).exists())).toBe(false)
          expect(yield* Effect.promise(() => Bun.file(renamed).text())).toBe("Preserve this content.\n")
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "unrelated.txt")).text())).toBe(
            "Keep this later edit.\n",
          )
          expect((yield* session.get(created.id)).revert).toBeUndefined()

          yield* session.revert.stage({ sessionID: created.id, messageID: assistantMessageID })
          yield* session.requestResume(created.id)
          const remaining = yield* session.messages({ sessionID: created.id })
          expect(remaining.filter((message) => message.type === "user").map((message) => message.id)).toEqual([
            prompt.id,
          ])
          expect(remaining.some((message) => message.id === assistantMessageID)).toBe(false)
          expect((yield* session.get(created.id)).revert).toBeUndefined()
          expect(yield* Effect.promise(() => Bun.file(original).text())).toBe("Preserve this content.\n")
        }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      }),
    // Real Location/plugin startup and Git snapshots can exceed five seconds under CI load.
    { timeout: 15_000 },
  )

  it.live("preserves edits made after staging files: false when later staging and clearing a file revert", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const directory = path.join(tmp.path, "project")
      const tracked = path.join(directory, "tracked.txt")
      yield* Effect.promise(async () => {
        await initGit(directory)
        await Bun.write(tracked, "Original content.\n")
        await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
      })

      const session = yield* Session.Service
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const created = yield* session.create({ location: { directory: AbsolutePath.make(directory) } })
      const prompt = yield* session.prompt({ sessionID: created.id, text: "Edit the file", resume: false })
      yield* SessionInbox.promote(database.db, bus, created.id, "steer")

      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const snapshot = yield* Snapshot.Service
        const before = yield* snapshot.capture()
        if (!before) throw new Error("Initial snapshot missing")
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: created.id,
          assistantMessageID,
          agent: Agent.defaultID,
          model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
          snapshot: before,
          started: 0,
        })
        yield* Effect.promise(() => Bun.write(tracked, "Assistant edit.\n"))
        const after = yield* snapshot.capture()
        if (!after) throw new Error("Edited snapshot missing")
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: created.id,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          snapshot: after,
          files: yield* snapshot.files({ from: before, to: after }),
        })

        const metadataOnly = yield* session.revert.stage({
          sessionID: created.id,
          messageID: prompt.id,
          files: false,
        })
        expect(metadataOnly.snapshot).toBeUndefined()
        expect(metadataOnly.files).toEqual([])
        expect(yield* Effect.promise(() => Bun.file(tracked).text())).toBe("Assistant edit.\n")

        yield* Effect.promise(() => Bun.write(tracked, "User edit after files:false.\n"))
        const withFiles = yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id })
        expect(withFiles.snapshot).toBeDefined()
        expect(yield* Effect.promise(() => Bun.file(tracked).text())).toBe("Original content.\n")

        yield* session.revert.clear(created.id)
        expect(yield* Effect.promise(() => Bun.file(tracked).text())).toBe("User edit after files:false.\n")
        expect((yield* session.get(created.id)).revert).toBeUndefined()
      }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
    }),
  )

  it.live(
    "forks before or through an assistant message and reverts an assistant message's own edits",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "project")
        const file = path.join(directory, "note.txt")
        yield* Effect.promise(async () => {
          await fs.mkdir(directory)
          await Bun.write(file, "v0\n")
          await $`git init -q`.cwd(directory).quiet()
          await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
        })

        const sessions = yield* Session.Service
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const created = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
        const prompt = yield* sessions.prompt({ sessionID: created.id, text: "Edit note", resume: false })
        yield* SessionInbox.promote(database.db, bus, created.id, "steer")

        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const snapshot = yield* Snapshot.Service
          const s0 = yield* snapshot.capture()
          if (!s0) throw new Error("Initial snapshot missing")

          const firstAssistant = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: created.id,
            assistantMessageID: firstAssistant,
            agent: Agent.defaultID,
            model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
            snapshot: s0,
            started: 0,
          })
          yield* Effect.promise(() => Bun.write(file, "v1\n"))
          const s1 = yield* snapshot.capture()
          if (!s1) throw new Error("Second snapshot missing")
          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID: created.id,
            assistantMessageID: firstAssistant,
            finish: "tool-calls",
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            snapshot: s1,
            files: yield* snapshot.files({ from: s0, to: s1 }),
          })

          const secondAssistant = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: created.id,
            assistantMessageID: secondAssistant,
            agent: Agent.defaultID,
            model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
            snapshot: s1,
            started: 1,
          })
          yield* Effect.promise(() => Bun.write(file, "v2\n"))
          const s2 = yield* snapshot.capture()
          if (!s2) throw new Error("Third snapshot missing")
          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID: created.id,
            assistantMessageID: secondAssistant,
            finish: "stop",
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            snapshot: s2,
            files: yield* snapshot.files({ from: s1, to: s2 }),
          })

          const forkThrough = yield* sessions.fork({ sessionID: created.id, after: firstAssistant })
          const throughMessages = yield* sessions.messages({ sessionID: forkThrough.id })
          expect(throughMessages.map((m) => m.type)).toEqual(["assistant", "user"])

          const forkBefore = yield* sessions.fork({ sessionID: created.id, before: firstAssistant })
          const beforeMessages = yield* sessions.messages({ sessionID: forkBefore.id })
          expect(beforeMessages.map((m) => m.type)).toEqual(["user"])

          yield* sessions.revert.stage({ sessionID: created.id, messageID: secondAssistant })
          expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("v1\n")

          yield* sessions.revert.stage({ sessionID: created.id, messageID: firstAssistant })
          expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("v0\n")
          expect((yield* sessions.get(created.id)).revert?.messageID).toBe(firstAssistant)
          expect((yield* sessions.messages({ sessionID: created.id })).some((m) => m.id === prompt.id)).toBe(true)
        }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      }),
    { timeout: 15_000 },
  )

  it.live(
    "cancels user-backgrounded and directly backgrounded REPL jobs on revert without touching non-REPL jobs",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const session = yield* Session.Service
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const repl = yield* CodeModeRepl.Service
        const created = yield* session.create({ location: { directory: AbsolutePath.make(tmp.path) } })
        const prompt = yield* session.prompt({ sessionID: created.id, text: "seed", resume: false })
        yield* SessionInbox.promote(database.db, bus, created.id, "steer")

        const userStarted = yield* Deferred.make<void>()
        const directStarted = yield* Deferred.make<void>()
        const runtime = CodeMode.make({
          tools: {
            waitUser: Tool.make({
              description: "wait",
              input: Schema.Struct({}),
              execute: () => Deferred.succeed(userStarted, undefined).pipe(Effect.andThen(Effect.never)),
            }),
            waitDirect: Tool.make({
              description: "wait",
              input: Schema.Struct({}),
              execute: () => Deferred.succeed(directStarted, undefined).pipe(Effect.andThen(Effect.never)),
            }),
          },
        })

        const userRunID = "cm_user_bg"
        const directRunID = "cm_direct_bg"
        const plainRunID = "cm_plain_bg"
        try {
          yield* jobs.start({
            id: userRunID,
            type: "codemode",
            title: "user bg repl",
            recovery: { kind: "codemode", sessionID: created.id, jobID: userRunID },
            run: repl
              .program({
                db: database.db,
                sessionID: created.id,
                messageID: prompt.id,
                runID: userRunID,
                runtime,
                extensions: [],
                modeKey: "full:plain",
                code: "await tools.waitUser({})",
                bindings: undefined,
              })
              .run()
              .pipe(Effect.as("")),
          })
          const blocker = yield* jobs
            .block({ id: userRunID, sessionID: created.id })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(userStarted)
          // Ensure Session.background marks active REPL runs immediately before any waiter handles the wake.
          yield* session.background(created.id)
          expect(repl.backgroundRuns(created.id)).toContain(userRunID)
          expect(yield* Fiber.join(blocker)).toMatchObject({ type: "backgrounded" })

          yield* jobs.start({
            id: directRunID,
            type: "codemode",
            title: "direct bg repl",
            recovery: { kind: "codemode", sessionID: created.id, jobID: directRunID },
            run: repl
              .program({
                db: database.db,
                sessionID: created.id,
                messageID: prompt.id,
                runID: directRunID,
                runtime,
                extensions: [],
                modeKey: "full:plain",
                code: "await tools.waitDirect({})",
                bindings: undefined,
              })
              .run()
              .pipe(Effect.as("")),
          })
          yield* Deferred.await(directStarted)
          // Background directly without calling repl.markBackground.
          yield* jobs.background(directRunID)
          expect(repl.backgroundRuns(created.id)).not.toContain(directRunID)

          yield* jobs.start({
            id: plainRunID,
            type: "codemode",
            title: "non-repl bg",
            recovery: { kind: "codemode", sessionID: created.id, jobID: plainRunID },
            background: true,
            run: Effect.never,
          })

          yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id, files: false })

          expect((yield* jobs.get(userRunID))?.status).toBe("cancelled")
          expect((yield* jobs.get(directRunID))?.status).toBe("cancelled")
          expect((yield* jobs.get(plainRunID))?.status).toBe("running")
        } finally {
          yield* jobs.cancel(userRunID, { quiet: true })
          yield* jobs.cancel(directRunID, { quiet: true })
          yield* jobs.cancel(plainRunID, { quiet: true })
          repl.forget(created.id)
        }
      }).pipe(Effect.scoped),
  )
})

it.live(
  "revises the same question in a fork or in place with native file rollback",
  () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped()).path
      const file = path.join(directory, "choice.txt")
      yield* Effect.promise(async () => {
        await Bun.write(file, "before")
        await $`git init -q`.cwd(directory).quiet()
        await $`git add choice.txt`.cwd(directory).quiet()
      })
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const db = yield* Database.Service
      const parent = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
      const sessionID = parent.id
      yield* sessions.prompt({ sessionID, text: "Choose colours", resume: false })
      yield* SessionInbox.promote(db.db, bus, sessionID, "steer")
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const snapshots = yield* Snapshot.Service
        const before = yield* snapshots.capture()
        if (!before) throw new Error("Missing initial snapshot")
        const messageID = SessionMessage.ID.create()
        const nextID = SessionMessage.ID.create()
        const step = {
          sessionID,
          agent: Agent.defaultID,
          model: { id: Model.ID.make("test"), providerID: Provider.ID.make("test") },
          snapshot: before,
          started: 0,
        }
        const finish = {
          sessionID,
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }
        yield* bus.publish(SessionEvent.Step.Started, { ...step, assistantMessageID: messageID })
        const ref = { sessionID, assistantMessageID: messageID, id: "colour-call" }
        const questions = [
          {
            header: "Palette",
            question: "Which colours?",
            multiple: true,
            options: [{ label: "blue", description: "Cool" }],
          },
          { header: "Name", question: "What name?", options: [] },
        ]
        const previous = [["blue"], ["first name"]]
        const answers = [["blue", "violet"], ["new name"]]
        yield* bus.publish(SessionEvent.Tool.Input.Started, { ...ref, name: "question" })
        yield* bus.publish(SessionEvent.Tool.Called, { ...ref, executed: true, input: { questions } })
        yield* bus.publish(SessionEvent.Tool.Success, {
          ...ref,
          executed: true,
          metadata: { answers: previous },
          content: [{ type: "text", text: "original" }],
        })
        yield* bus.publish(SessionEvent.Step.Ended, { ...finish, assistantMessageID: messageID, finish: "tool-calls" })
        yield* bus.publish(SessionEvent.Step.Started, { ...step, assistantMessageID: nextID })
        yield* Effect.promise(() => Bun.write(file, "after"))
        const after = yield* snapshots.capture()
        if (!after) throw new Error("Missing final snapshot")
        yield* bus.publish(SessionEvent.Step.Ended, {
          ...finish,
          assistantMessageID: nextID,
          finish: "stop",
          snapshot: after,
          files: yield* snapshots.files({ from: before, to: after }),
        })
        const revision = { callID: ref.id, answers }
        for (const mode of ["fork", "revert"] as const) {
          const target = yield* sessions.reviseQuestion({ sessionID, messageID, mode, revision, previous })
          const history = yield* sessions.messages({ sessionID: target.id })
          const step = history.find((msg) => msg.type === "assistant")
          const part = step?.type === "assistant" && step.content.find((item) => item.type === "tool")
          if (!part || part.state.status !== "completed") throw new Error("Missing revised question")
          expect(part.state.input.questions).toEqual(questions)
          expect(part.state.metadata?.answers).toEqual(answers)
          expect(part.state.content).toEqual([
            {
              type: "text",
              text: `User has answered your questions: "Which colours?"="blue, violet", "What name?"="new name". You can now continue with the user's answers in mind.`,
            },
          ])
          expect(history.filter((msg) => msg.type === "assistant")).toHaveLength(1)
          expect(target.id === parent.id).toBe(mode === "revert")
          expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(mode === "fork" ? "after" : "before")
          if (mode === "fork") {
            const original = yield* sessions.message({ sessionID, messageID })
            const tool = original?.type === "assistant" && original.content.find((item) => item.type === "tool")
            expect(tool && tool.state.status === "completed" && tool.state.metadata?.answers).toEqual(previous)
            expect(yield* sessions.message({ sessionID, messageID: nextID })).toBeDefined()
          }
        }
        const stale = yield* sessions
          .reviseQuestion({ sessionID, messageID, revision, previous, mode: "revert" })
          .pipe(Effect.flip)
        expect(stale._tag).toBe("Session.QuestionRevisionError")
      }).pipe(Effect.provide(LocationServiceMap.Service.get(parent.location)))
    }),
  60_000,
)
