import { describe, expect } from "bun:test"
import { Mcp } from "@opencode/core/mcp/index"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { Plugin } from "@opencode/plugin/effect"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { Effect, Layer, Queue, Stream } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { testEffect } from "../../oc/packages/core/test/lib/effect"
import { eventually } from "../../oc/packages/core/test/lib/eventually"
import { codeModeListings, executeTool, registerToolPlugin, toolIdentity } from "../../oc/packages/core/test/lib/tool"
import { tmpdirScoped } from "../../oc/packages/core/test/fixture/tmpdir"
import { world } from "../../oc/packages/core/test/mcp/harness"
import { plugin } from "../src/plugin"

const it = testEffect(Layer.empty)
const SESSION = Session.ID.make("ses_mcp_fs_ext")
const LOCALFS = path.join(import.meta.dir, "../../mcp-ext-fs/reference/localfs/dist/cli.js")
const SFTP = path.join(import.meta.dir, "../../mcp-ext-fs/reference/sftp/dist/cli.js")

/** The plugin context's MCP domain over the real service; extension setup captures the connected client. */
const mcpDomain = (mcp: Mcp.Interface): Plugin.Context["mcp"] => ({
  list: () => mcp.servers().pipe(Effect.map((data) => ({ location: undefined as never, data }))),
  transform: () => Effect.die("unused mcp.transform"),
  reload: () => Effect.void,
  extension: (extension) => mcp.extension(extension),
})

const setup = Effect.gen(function* () {
  const directory = (yield* tmpdirScoped()).path
  yield* Effect.promise(() => fs.mkdir(path.join(directory, "notes")))
  yield* Effect.promise(() => fs.writeFile(path.join(directory, "hello.md"), "# hello\n"))
  yield* Effect.promise(() => fs.writeFile(path.join(directory, "notes", "alpha.md"), "alpha\n"))

  const places = yield* world
  const place = yield* places.open({
    directory,
    servers: {
      localfs: new ConfigMCP.Local({
        type: "local",
        command: [process.execPath, LOCALFS, directory],
      }),
      sftp: new ConfigMCP.Local({
        type: "local",
        command: [process.execPath, SFTP, "--read-only"],
      }),
    },
  })
  yield* place.settled("localfs")
  yield* place.settled("sftp")
  const statusChanged = yield* Queue.unbounded<{ readonly type: string }>()
  yield* registerToolPlugin(plugin, {
    mcp: mcpDomain(place.mcp),
    event: { subscribe: () => Stream.fromQueue(statusChanged) as never },
    permission: { assert: () => Effect.void } as never,
  }).pipe(Effect.provideService(Tool.Service, place.tools))

  yield* eventually(
    Effect.gen(function* () {
      yield* Queue.offer(statusChanged, { type: "mcp.status.changed" })
      const servers = yield* place.mcp.servers()
      const snapshot = yield* place.tools.snapshot()
      return {
        paths:
          snapshot.codeModeCatalog === undefined
            ? []
            : codeModeListings(snapshot.codeModeCatalog).map((entry) => entry.path),
        connected:
          servers.find((server) => server.name === "localfs")?.status.status === "connected" &&
          servers.find((server) => server.name === "sftp")?.status.status === "connected",
      }
    }),
    (state) =>
      state.connected &&
      state.paths.includes("opencode.stat_mcp_resource") &&
      state.paths.includes("opencode.read_mcp_directory"),
  )

  const call = (name: string, input: Record<string, unknown>) =>
    executeTool(place.tools, {
      sessionID: SESSION,
      ...toolIdentity,
      call: {
        type: "tool-call",
        id: `call_${name}_${String(input.uri ?? "").replaceAll(/[^a-z0-9]+/gi, "_")}`,
        name,
        input,
      },
    })
  return { directory, place, call }
})

describe("MCP filesystem extension plugin", () => {
  it.live("stat, create, update with revisions, read a directory, and delete", () =>
    Effect.gen(function* () {
      const { directory, place, call } = yield* setup

      const stat = yield* call("opencode_stat_mcp_resource", { server: "localfs", uri: "localfs://hello.md" })
      expect(stat.status).toBe("completed")
      const helloRevision = (stat.output as { revision: string }).revision
      expect(stat.output).toMatchObject({
        resource: { uri: "localfs://hello.md" },
        revision: expect.any(String),
      })

      const created = yield* call("opencode_create_mcp_resource", {
        server: "localfs",
        uri: "localfs://e2e.md",
        contents: { text: "created by test", mimeType: "text/markdown" },
      })
      expect(created.status).toBe("completed")
      const createdRevision = (created.output as { revision: string }).revision
      expect(createdRevision).toEqual(expect.any(String))
      expect(yield* Effect.promise(() => fs.readFile(path.join(directory, "e2e.md"), "utf8"))).toBe("created by test")

      const stale = yield* call("opencode_update_mcp_resource", {
        server: "localfs",
        uri: "localfs://e2e.md",
        contents: { text: "stale" },
        ifMatch: helloRevision,
      })
      expect(stale).toMatchObject({ status: "error" })
      expect(String((stale as { error: { message: string } }).error.message)).toContain("Revision mismatch")

      const updated = yield* call("opencode_update_mcp_resource", {
        server: "localfs",
        uri: "localfs://e2e.md",
        contents: { text: "updated by test", mimeType: "text/markdown" },
        ifMatch: createdRevision,
      })
      expect(updated.status).toBe("completed")
      const updatedRevision = (updated.output as { revision: string }).revision
      expect(yield* Effect.promise(() => fs.readFile(path.join(directory, "e2e.md"), "utf8"))).toBe("updated by test")

      const directoryRead = yield* call("opencode_read_mcp_directory", { server: "localfs", uri: "localfs://notes" })
      expect(directoryRead.status).toBe("completed")
      expect(
        (directoryRead.output as { resources: ReadonlyArray<{ uri: string }> }).resources.map(
          (resource) => resource.uri,
        ),
      ).toContain("localfs://notes/alpha.md")

      const deleted = yield* call("opencode_delete_mcp_resource", {
        server: "localfs",
        uri: "localfs://e2e.md",
        ifMatch: updatedRevision,
      })
      expect(deleted.status).toBe("completed")
      expect(
        yield* Effect.promise(() =>
          fs.stat(path.join(directory, "e2e.md")).then(
            () => true,
            () => false,
          ),
        ),
      ).toBe(false)

      const missing = yield* call("opencode_stat_mcp_resource", { server: "localfs", uri: "localfs://missing.md" })
      expect(missing).toMatchObject({ status: "error" })
      expect(String((missing as { error: { message: string } }).error.message)).toContain("No resource")

      const catalog = (yield* place.tools.snapshot()).codeModeCatalog
      expect(catalog).toBeDefined()
      expect(codeModeListings(catalog!).map((entry) => entry.path)).toEqual(
        expect.arrayContaining([
          "opencode.stat_mcp_resource",
          "opencode.create_mcp_resource",
          "opencode.update_mcp_resource",
          "opencode.delete_mcp_resource",
          "opencode.read_mcp_directory",
        ]),
      )
    }),
  )

  it.live("passes create arguments to a server-defined mount create", () =>
    Effect.gen(function* () {
      const { call } = yield* setup
      // Port 1 refuses immediately; the message proves the arguments reached the
      // SFTP store (without them it fails earlier with "requires one of ...").
      const failed = yield* call("opencode_create_mcp_resource", {
        server: "sftp",
        uri: "sftp://demo@127.0.0.1:1/",
        contents: { text: "" },
        arguments: { password: "wrong", readyTimeout: 1000 },
      })
      expect(failed.status).toBe("error")
      const error = "error" in failed ? failed.error : undefined
      const message =
        typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
          ? error.message
          : String(error)
      expect(message).toContain("Failed to connect")
      expect(message).not.toContain("requires one of")
    }),
  )

  it.live("withdraws the tools when no connected server declares the extension", () =>
    Effect.gen(function* () {
      const { place } = yield* setup
      yield* registerToolPlugin(plugin, {
        mcp: {
          ...mcpDomain(place.mcp),
          list: () =>
            Effect.succeed({
              location: undefined as never,
              data: [{ name: "localfs", status: { status: "connected" } } as never],
            }),
          extension: () => Effect.succeed({ dispose: Effect.void }),
        },
        event: { subscribe: () => Stream.never as never },
        permission: { assert: () => Effect.void } as never,
      }).pipe(Effect.provideService(Tool.Service, place.tools))

      const paths = codeModeListings((yield* place.tools.snapshot()).codeModeCatalog!).map((entry) => entry.path)
      expect(paths).not.toContain("opencode.stat_mcp_resource")
      expect(paths).not.toContain("opencode.read_mcp_directory")
    }),
  )
})
