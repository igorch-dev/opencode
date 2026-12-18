import { describe, expect } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { OpenCode, ClientError } from "@opencode/client/promise"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { Session } from "@opencode/core/session"
import { Agent } from "@opencode/core/agent"
import { App } from "@opencode/core/app"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Model } from "@opencode/core/model"
import { ModelsDev } from "@opencode/core/models-dev"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Location } from "@opencode/schema/location"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { createEmbeddedRoutes } from "../src/routes"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const makeClient = (handler: (request: Request) => Promise<Response>) =>
  OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })

describe("HTTP question history, revert, fork, and resume", () => {
  it.live("session.resume returns 204 cleanly via OpenCode client after revert.stage and handles 400/404/409 JSON errors", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-http-resume-")).path
      const resumed: string[] = []
      let busy = false

      const fakeExecution = makeGlobalNode({
        service: SessionExecution.Service,
        layer: Layer.succeed(
          SessionExecution.Service,
          SessionExecution.Service.of({
            active: Effect.succeed(new Set()),
            isActive: () => Effect.succeed(busy),
            resume: (sessionID) =>
              Effect.sync(() => {
                resumed.push(sessionID)
              }),
            wake: () => Effect.void,
            interrupt: () => Effect.succeed(false),
            awaitIdle: () => Effect.void,
          }),
        ),
        deps: [],
      })

      const handler = yield* ServerFetch.make(
        {
          app: { version: "test" },
          database: { path: path.join(root, "opencode.db") },
          config: { directory: root, project: false },
          models: { fetch: false },
          fs: { filewatcher: false },
        },
        { overrides: [SessionExecution.node.replace(fakeExecution)] },
      )

      const client = makeClient(handler)
      const projectDir = path.join(root, "repo")
      yield* Effect.promise(() => fs.mkdir(projectDir, { recursive: true }))

      const session = yield* Effect.promise(() =>
        client.session.create({ title: "Resume HTTP", location: { directory: projectDir } }),
      )

      // Populate a real persisted shell turn so session.message.list has persisted messages.
      yield* Effect.promise(async () => {
        await client.session.shell({ sessionID: session.id, command: "echo first" })
      })
      const listBefore = yield* Effect.promise(() => client.message.list({ sessionID: session.id }))
      expect(listBefore.data.length).toBeGreaterThanOrEqual(1)
      const firstID = listBefore.data[0]!.id

      // Stage revert -> expect revert metadata
      const staged = yield* Effect.promise(() =>
        client.session.revert.stage({ sessionID: session.id, messageID: firstID, files: false }),
      )
      expect(staged.messageID).toBe(firstID)

      // Invoke via OpenCode client (verifies real 204 decoding & commit without UnsupportedContentType)
      const sdkResult = yield* Effect.promise(() => client.session.resume({ sessionID: session.id }))
      expect(sdkResult).toBeUndefined()
      expect(resumed).toContain(session.id)

      // Also verify raw HTTP status is 204 cleanly on second call
      const raw204 = yield* Effect.promise(() =>
        handler(new Request(`http://opencode.local/api/session/${session.id}/resume`, { method: "POST" })),
      )
      expect(raw204.status).toBe(204)

      const afterResume = yield* Effect.promise(() => client.session.get({ sessionID: session.id }))
      expect(afterResume.revert).toBeUndefined()

      // Calling resume on an idle non-reverted session succeeds with 204 cleanly
      const secondResume = yield* Effect.promise(() => client.session.resume({ sessionID: session.id }))
      expect(secondResume).toBeUndefined()

      // Calling resume when session is busy returns structured 409 SessionBusyError, never UnsupportedContentType
      busy = true
      const busyError = yield* Effect.promise(() =>
        client.session.resume({ sessionID: session.id }).then(
          () => undefined,
          (err) => err,
        ),
      )
      busy = false
      expect(busyError).toBeInstanceOf(Error)
      expect((busyError as { _tag?: string })._tag).toBe("SessionBusyError")

      // Calling resume on missing session returns structured 404 SessionNotFoundError
      const missingError = yield* Effect.promise(() =>
        client.session.resume({ sessionID: "ses_00000000000000000000000000" }).then(
          () => undefined,
          (err) => err,
        ),
      )
      expect((missingError as { _tag?: string })._tag).toBe("SessionNotFoundError")

      // Calling resume on invalid session ID returns structured 400 InvalidRequestError
      const invalidError = yield* Effect.promise(() =>
        client.session.resume({ sessionID: "not_a_session" as never }).then(
          () => undefined,
          (err) => err,
        ),
      )
      expect((invalidError as { _tag?: string })._tag).toBe("InvalidRequestError")

      // Verify ClientError UnsupportedContentType only happens when hitting an unimplemented 404 route (like official server)
      const unimplemented = yield* Effect.promise(() =>
        makeClient(async () => new Response(null, { status: 404 })).session.resume({ sessionID: session.id }).then(
          () => undefined,
          (err) => err,
        ),
      )
      expect(unimplemented).toBeInstanceOf(ClientError)
      expect((unimplemented as ClientError).reason).toBe("UnsupportedContentType")
    }),
  )

  it.live("session.fork supports before, after, and rejects specifying both; session.reviseQuestion revises answers in revert and fork modes", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-http-revise-")).path
      const resumed: string[] = []

      const fakeExecution = makeGlobalNode({
        service: SessionExecution.Service,
        layer: Layer.succeed(
          SessionExecution.Service,
          SessionExecution.Service.of({
            active: Effect.succeed(new Set()),
            isActive: () => Effect.succeed(false),
            resume: (sessionID) =>
              Effect.sync(() => {
                resumed.push(sessionID)
              }),
            wake: () => Effect.void,
            interrupt: () => Effect.succeed(false),
            awaitIdle: () => Effect.void,
          }),
        ),
        deps: [],
      })

      const handler = yield* ServerFetch.make(
        {
          app: { version: "test" },
          database: { path: path.join(root, "opencode.db") },
          config: { directory: root, project: false },
          models: { fetch: false },
          fs: { filewatcher: false },
        },
        { overrides: [SessionExecution.node.replace(fakeExecution)] },
      )
      const client = makeClient(handler)
      const projectDir = path.join(root, "repo")
      yield* Effect.promise(() => fs.mkdir(projectDir, { recursive: true }))

      // Create two sequential shell messages so fork after/before and revert are exercised end-to-end.
      const s = yield* Effect.promise(() =>
        client.session.create({ title: "Fork and Revise", location: { directory: projectDir } }),
      )
      yield* Effect.promise(() => client.session.shell({ sessionID: s.id, command: "echo one" }))
      const afterTurn1 = yield* Effect.promise(() => client.message.list({ sessionID: s.id }))
      const m1 = afterTurn1.data[0]!.id

      yield* Effect.promise(() => client.session.shell({ sessionID: s.id, command: "echo two" }))
      const afterTurn2 = yield* Effect.promise(() => client.message.list({ sessionID: s.id }))
      const m2 = afterTurn2.data.find((m) => m.id !== m1)!.id
      expect(m2).not.toBe(m1)

      const forkedBefore = yield* Effect.promise(() => client.session.fork({ sessionID: s.id, before: m2 }))
      const forkedBeforeMsgs = yield* Effect.promise(() =>
        client.message.list({ sessionID: forkedBefore.id }),
      )
      expect(forkedBeforeMsgs.data.map((m) => (m.type === "shell" ? m.command : ""))).toEqual(["echo one"])

      const forkedAfter = yield* Effect.promise(() => client.session.fork({ sessionID: s.id, after: m1 }))
      const forkedAfterMsgs = yield* Effect.promise(() =>
        client.message.list({ sessionID: forkedAfter.id }),
      )
      expect(forkedAfterMsgs.data.map((m) => (m.type === "shell" ? m.command : ""))).toEqual(["echo one"])

      const conflict = yield* Effect.promise(() =>
        client.session.fork({ sessionID: s.id, before: m2, after: m1 }).then(
          () => undefined,
          (err) => err,
        ),
      )
      expect((conflict as { _tag?: string })._tag).toBe("InvalidRequestError")

      // Non-existent question revision returns structured InvalidRequestError / MessageNotFoundError (not UnsupportedContentType)
      const badRevise = yield* Effect.promise(() =>
        client.session
          .reviseQuestion({
            sessionID: s.id,
            messageID: m1,
            mode: "revert",
            revision: { callID: "call_missing", answers: [["Blue"]] },
            previous: [["Red"]],
          })
          .then(
            () => undefined,
            (err) => err,
          ),
      )
      expect((badRevise as { _tag?: string })._tag).toBe("InvalidRequestError")

      // Full HTTP round-trip for session.reviseQuestion (both fork and revert modes) with a real question tool message
      yield* Effect.gen(function* () {
        const replacements: LayerNode.Replacements = [
          Global.node.replace(tempGlobalLayer),
          Database.node.replace(Database.node),
          Bus.node.replace(Bus.node),
          App.node.replace(App.node),
          ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
          Watcher.node.replace(Watcher.configured({ enabled: false })),
          SessionExecution.node.replace(fakeExecution),
        ]
        const context = yield* Layer.build(
          createEmbeddedRoutes({}, replacements).pipe(Layer.provide(HttpServer.layerServices)),
        )
        const embSessions = Context.get(context, Session.Service)
        const bus = Context.get(context, Bus.Service)
        const instances = Context.get(context, Instance.Service)
        const embHandler = Context.get(context, HttpRouter.HttpRouter)
          .asHttpEffect()
          .pipe(HttpEffect.toWebHandlerWith(context))
        const embClient = makeClient(embHandler)

        const qDir = path.join(root, "question-repo")
        yield* Effect.promise(() => fs.mkdir(qDir, { recursive: true }))
        const qLocation = LocationServiceMap.canonical(
          Location.Ref.make({ directory: AbsolutePath.make(qDir) }),
        )
        const qSession = yield* embSessions.create({ location: qLocation, title: "Question HTTP" })
        const qMsgID = SessionMessage.ID.create()
        const callID = "call_question_http_1"
        const promptInput = {
          questions: [
            {
              header: "Colour",
              question: "Pick a colour?",
              options: [
                { label: "Blue", description: "Cool" },
                { label: "Red", description: "Warm" },
              ],
            },
          ],
        }
        const step = {
          sessionID: qSession.id,
          agent: Agent.defaultID,
          model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
          started: 0,
        }
        const finish = {
          sessionID: qSession.id,
          cost: Money.USD.zero,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }
        const ref = { sessionID: qSession.id, assistantMessageID: qMsgID, id: callID }
        yield* Effect.gen(function* () {
          yield* bus.publish(SessionEvent.Step.Started, { ...step, assistantMessageID: qMsgID })
          yield* bus.publish(SessionEvent.Tool.Input.Started, { ...ref, name: "question" })
          yield* bus.publish(SessionEvent.Tool.Called, { ...ref, executed: true, input: promptInput })
          yield* bus.publish(SessionEvent.Tool.Success, {
            ...ref,
            executed: true,
            content: [{ type: "text", text: 'User has answered your questions: "Pick a colour?"="Red".' }],
            metadata: { answers: [["Red"]] },
          })
          yield* bus.publish(SessionEvent.Step.Ended, { ...finish, assistantMessageID: qMsgID, finish: "tool-calls" })
        }).pipe(instances.provide(qSession))

        const laterMsgID = SessionMessage.ID.create()
        yield* Effect.gen(function* () {
          yield* bus.publish(SessionEvent.Step.Started, { ...step, assistantMessageID: laterMsgID, started: 4 })
          yield* bus.publish(SessionEvent.Step.Ended, { ...finish, assistantMessageID: laterMsgID, finish: "stop" })
        }).pipe(instances.provide(qSession))

        const forkedTarget = yield* Effect.promise(() =>
          embClient.session.reviseQuestion({
            sessionID: qSession.id,
            messageID: qMsgID,
            mode: "fork",
            revision: { callID, answers: [["Blue"]] },
            previous: [["Red"]],
          }),
        )
        expect(forkedTarget.id).not.toBe(qSession.id)
        expect(resumed).toContain(forkedTarget.id)
        const forkedMsgs = yield* Effect.promise(() => embClient.message.list({ sessionID: forkedTarget.id }))
        expect(forkedMsgs.data).toHaveLength(1)
        const forkedTool = forkedMsgs.data[0]?.type === "assistant" ? forkedMsgs.data[0].content.find((p) => p.type === "tool") : undefined
        expect(forkedTool?.type === "tool" && forkedTool.state.status === "completed" ? forkedTool.state.metadata : undefined).toEqual({
          answers: [["Blue"]],
        })

        const revertedTarget = yield* Effect.promise(() =>
          embClient.session.reviseQuestion({
            sessionID: qSession.id,
            messageID: qMsgID,
            mode: "revert",
            revision: { callID, answers: [["Blue"]] },
            previous: [["Red"]],
          }),
        )
        expect(revertedTarget.id).toBe(qSession.id)
        const origMsgs = yield* Effect.promise(() => embClient.message.list({ sessionID: qSession.id }))
        expect(origMsgs.data.map((m) => m.id)).toEqual([qMsgID])
      })
    }),
  )
})
