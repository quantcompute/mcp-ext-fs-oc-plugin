import { Tool, type ClientExtension } from "@opencode/plugin/effect"
import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema, Stream } from "effect"
import { ResourceOperationError } from "./errors.js"
import * as McpResourceOperations from "./resource-operations.js"

type Client = Parameters<ClientExtension["setup"]>[0]["client"]

/** Hard stop for a directory listing whose pages never exhaust. */
const MAX_DIRECTORY_PAGES = 1000

const BASE_NAMES: Readonly<Record<string, true>> = {
  stat_mcp_resource: true,
  read_mcp_directory: true,
  create_mcp_resource: true,
  update_mcp_resource: true,
  delete_mcp_resource: true,
}

const ServerField = Schema.String.annotate({ description: "MCP server name as configured." })
const UriField = Schema.String.annotate({
  description: "Resource URI, usually one returned by list_mcp_resources or read_mcp_directory.",
})
const RevisionField = Schema.String.annotate({
  description:
    "The revision returned by stat_mcp_resource, create_mcp_resource or a previous update. The server refuses the call when it no longer matches.",
})

const StatResultSchema = Schema.toStandardSchemaV1(McpResourceOperations.StatResult)
const WriteResultSchema = Schema.toStandardSchemaV1(McpResourceOperations.WriteResult)
const DeleteResultSchema = Schema.toStandardSchemaV1(McpResourceOperations.DeleteResult)
const DirectoryReadResultSchema = Schema.toStandardSchemaV1(McpResourceOperations.DirectoryReadResult)

const unavailable = (server: string) =>
  `MCP server "${server}" is not connected or does not declare io.modelcontextprotocol/resource-operations.`

const directoryUnavailable = (server: string) =>
  `MCP server "${server}" does not declare directoryRead in io.modelcontextprotocol/resource-operations.`

const failure = (server: string, uri: string, verb: string, error: unknown) => {
  const message = (() => {
    if (error instanceof ResourceOperationError) {
      switch (error.reason) {
        case "notFound":
          return `No resource at ${uri} on MCP server "${server}".`
        case "invalidUri":
          return `MCP server "${server}" rejected ${uri} as an invalid resource URI.`
        case "revisionMismatch":
          return `Revision mismatch for ${uri}: the server's current revision is ${error.currentRevision ?? "unknown"}. Run stat_mcp_resource and retry the ${verb} with the returned revision.`
        case "alreadyExists":
          return `A resource already exists at ${uri}. Use update_mcp_resource instead of create_mcp_resource.`
        case "notSupported":
          return `MCP server "${server}" cannot ${verb} ${uri}.`
      }
    }
    return error instanceof Error ? error.message : String(error)
  })()
  return new Tool.Error({ message, error })
}

const guard =
  (input: { readonly server: string; readonly uri: string }, verb: string) =>
    (error: unknown): Tool.Error =>
      error instanceof Tool.Error ? error : failure(input.server, input.uri, verb, error)

const optionalString = (data: unknown, key: string): string | undefined => {
  if (data === null || typeof data !== "object" || !(key in data)) return undefined
  const value: unknown = Reflect.get(data, key)
  return typeof value === "string" ? value : undefined
}

/** A request failure the server discriminated with `data.reason`, as the extension's typed error. */
const resourceOperationError = (server: string, method: string, error: unknown): unknown => {
  const data = error !== null && typeof error === "object" && "data" in error ? error.data : undefined
  const reason = McpResourceOperations.reasonOf(data)
  if (reason === undefined) return error
  return new ResourceOperationError({
    server,
    method,
    reason,
    uri: optionalString(data, "uri"),
    currentRevision: optionalString(data, "currentRevision"),
    message: error instanceof Error ? error.message : String(error),
  })
}

const assert = (
  ctx: Context,
  action: string,
  input: { readonly server: string; readonly uri: string },
  context: Tool.Context,
  save?: ReadonlyArray<string>,
) =>
  ctx.permission.assert({
    action,
    resources: [`${input.server}:${input.uri}`],
    ...(save === undefined ? {} : { save }),
    metadata: { server: input.server, uri: input.uri },
    sessionID: context.sessionID,
    agent: context.agent,
    source: { type: "tool", messageID: context.messageID, id: context.id },
  })

const declaresExtension = (extensions: Readonly<Record<string, unknown>> | undefined) =>
  McpResourceOperations.capabilityOf(extensions) !== undefined

const clientFor = (ctx: Context, clients: ReadonlyMap<string, Client>, server: string) =>
  Effect.gen(function*() {
    const client = clients.get(server)
    if (client === undefined || !declaresExtension(client.getServerCapabilities()?.extensions))
      return yield* Effect.fail(new Tool.Error({ message: unavailable(server) }))
    const servers = (yield* ctx.mcp.list().pipe(Effect.orDie)).data
    if (!servers.some((info) => info.name === server && info.status.status === "connected"))
      return yield* Effect.fail(new Tool.Error({ message: unavailable(server) }))
    return client
  })

export const plugin = define({
  id: "opencode.ext-fs-plugin",
  effect: Effect.fn("McpFsExt.Plugin")(function*(ctx: Context) {
    const clients = new Map<string, Client>()

    const reconcile = Effect.gen(function*() {
      const servers = (yield* ctx.mcp.list().pipe(Effect.orDie)).data.filter(
        (server) => server.status.status === "connected",
      )
      const capabilities = servers.map((server) => clients.get(server.name)?.getServerCapabilities()?.extensions)
      const resourceOperations = capabilities.some((extensions) => declaresExtension(extensions))
      const directoryRead = capabilities.some((extensions) => McpResourceOperations.supportsDirectoryRead(extensions))

      yield* ctx.tool.transform((editor) => {
        for (const tool of editor.list())
          if (tool.options?.namespace === "opencode" && BASE_NAMES[tool.name] === true) editor.remove(tool.id)
        if (!resourceOperations) return

        editor.add({
          name: "stat_mcp_resource",
          options: { namespace: "opencode", codemode: { idempotent: true } },
          description:
            "Read one MCP resource's metadata and current revision without fetching its contents. Use this before update_mcp_resource or delete_mcp_resource; both require the returned revision. Works only on servers that declare the resource operations extension.",
          input: Schema.Struct({ server: ServerField, uri: UriField }),
          output: McpResourceOperations.StatResult,
          execute: (input, context) =>
            Effect.gen(function*() {
              yield* assert(ctx, "opencode_read_mcp_resource", input, context, [`${input.server}:*`])
              const client = yield* clientFor(ctx, clients, input.server)
              const result = yield* Effect.tryPromise({
                try: () =>
                  client.request(
                    { method: McpResourceOperations.STAT_METHOD, params: { uri: input.uri } },
                    StatResultSchema,
                  ),
                catch: (error) => error,
              })
              return { output: result as McpResourceOperations.StatResult }
            }).pipe(
              Effect.mapError((error) =>
                guard(input, "stat")(resourceOperationError(input.server, McpResourceOperations.STAT_METHOD, error)),
              ),
            ),
        })

        if (directoryRead)
          editor.add({
            name: "read_mcp_directory",
            options: { namespace: "opencode", codemode: { idempotent: true } },
            description:
              "List every direct child of an MCP directory resource, following pagination. Use this instead of list_mcp_resources when a resource is a directory (mime type inode/directory) and you need its entries. Works only on servers that declare the resource operations extension with directoryRead.",
            input: Schema.Struct({ server: ServerField, uri: UriField }),
            output: Schema.Struct({ resources: Schema.Array(McpResourceOperations.Resource) }),
            execute: (input, context) =>
              Effect.gen(function*() {
                yield* assert(ctx, "opencode_read_mcp_resource", input, context, [`${input.server}:*`])
                const client = yield* clientFor(ctx, clients, input.server)
                if (!McpResourceOperations.supportsDirectoryRead(client.getServerCapabilities()?.extensions))
                  return yield* Effect.fail(new Tool.Error({ message: directoryUnavailable(input.server) }))
                const readPage = (cursor?: string) =>
                  Effect.tryPromise({
                    try: () =>
                      client.request(
                        {
                          method: McpResourceOperations.DIRECTORY_READ_METHOD,
                          params: cursor === undefined ? { uri: input.uri } : { uri: input.uri, cursor },
                        },
                        DirectoryReadResultSchema,
                      ),
                    catch: (error) => error,
                  })
                const decoded = (yield* readPage()) as McpResourceOperations.DirectoryReadResult
                const resources = [...decoded.resources]
                let cursor = decoded.nextCursor
                let pages = 1
                while (cursor !== undefined && pages < MAX_DIRECTORY_PAGES) {
                  const next = (yield* readPage(cursor)) as McpResourceOperations.DirectoryReadResult
                  resources.push(...next.resources)
                  cursor = next.nextCursor
                  pages++
                }
                if (cursor !== undefined)
                  return yield* Effect.fail(
                    new Tool.Error({
                      message: `Directory listing for ${input.uri} did not end within ${MAX_DIRECTORY_PAGES} pages.`,
                    }),
                  )
                return { output: { resources } }
              }).pipe(
                Effect.mapError((error) =>
                  guard(
                    input,
                    "list",
                  )(resourceOperationError(input.server, McpResourceOperations.DIRECTORY_READ_METHOD, error)),
                ),
              ),
          })

        editor.add({
          name: "create_mcp_resource",
          options: { namespace: "opencode" },
          description:
            "Create a new MCP resource with text or base64 blob contents. Fails when a resource already exists at the URI; update it instead. Works only on servers that declare the resource operations extension. Server-defined `arguments` are passed through, e.g. SFTP password/privateKey when creating a mount.",
          input: Schema.Struct({
            server: ServerField,
            uri: UriField,
            contents: McpResourceOperations.Contents.annotate({
              description: "Either { text, mimeType? } or { blob, mimeType? }; blob is base64.",
            }),
            arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)).annotate({
              description:
                "Server-defined create arguments, such as SFTP connection options (password, privateKey, passphrase, agent, readyTimeout) for a mount at sftp://user@host/.",
            }),
          }),
          output: McpResourceOperations.WriteResult,
          execute: (input, context) =>
            Effect.gen(function*() {
              yield* assert(ctx, "opencode_create_mcp_resource", input, context)
              const client = yield* clientFor(ctx, clients, input.server)
              const result = yield* Effect.tryPromise({
                try: () =>
                  client.request(
                    {
                      method: McpResourceOperations.CREATE_METHOD,
                      params: {
                        uri: input.uri,
                        contents: input.contents,
                        ...(input.arguments === undefined ? {} : { arguments: input.arguments }),
                      },
                    },
                    WriteResultSchema,
                  ),
                catch: (error) => error,
              })
              return { output: result as McpResourceOperations.WriteResult }
            }).pipe(
              Effect.mapError((error) =>
                guard(
                  input,
                  "create",
                )(resourceOperationError(input.server, McpResourceOperations.CREATE_METHOD, error)),
              ),
            ),
        })

        editor.add({
          name: "update_mcp_resource",
          options: { namespace: "opencode" },
          description:
            "Replace an MCP resource's contents. Requires ifMatch, the revision from stat_mcp_resource or the previous write; on revisionMismatch, stat again and retry with the new revision. Works only on servers that declare the resource operations extension.",
          input: Schema.Struct({
            server: ServerField,
            uri: UriField,
            contents: McpResourceOperations.Contents.annotate({
              description: "Either { text, mimeType? } or { blob, mimeType? }; blob is base64.",
            }),
            ifMatch: RevisionField,
          }),
          output: McpResourceOperations.WriteResult,
          execute: (input, context) =>
            Effect.gen(function*() {
              yield* assert(ctx, "opencode_update_mcp_resource", input, context)
              const client = yield* clientFor(ctx, clients, input.server)
              const result = yield* Effect.tryPromise({
                try: () =>
                  client.request(
                    {
                      method: McpResourceOperations.UPDATE_METHOD,
                      params: { uri: input.uri, contents: input.contents, ifMatch: input.ifMatch },
                    },
                    WriteResultSchema,
                  ),
                catch: (error) => error,
              })
              return { output: result as McpResourceOperations.WriteResult }
            }).pipe(
              Effect.mapError((error) =>
                guard(
                  input,
                  "update",
                )(resourceOperationError(input.server, McpResourceOperations.UPDATE_METHOD, error)),
              ),
            ),
        })

        editor.add({
          name: "delete_mcp_resource",
          options: { namespace: "opencode" },
          description:
            "Delete an MCP resource. Requires ifMatch, the revision from stat_mcp_resource or the previous write. Works only on servers that declare the resource operations extension.",
          input: Schema.Struct({ server: ServerField, uri: UriField, ifMatch: RevisionField }),
          output: McpResourceOperations.DeleteResult,
          execute: (input, context) =>
            Effect.gen(function*() {
              yield* assert(ctx, "opencode_delete_mcp_resource", input, context)
              const client = yield* clientFor(ctx, clients, input.server)
              const result = yield* Effect.tryPromise({
                try: () =>
                  client.request(
                    {
                      method: McpResourceOperations.DELETE_METHOD,
                      params: { uri: input.uri, ifMatch: input.ifMatch },
                    },
                    DeleteResultSchema,
                  ),
                catch: (error) => error,
              })
              return { output: result as McpResourceOperations.DeleteResult }
            }).pipe(
              Effect.mapError((error) =>
                guard(
                  input,
                  "delete",
                )(resourceOperationError(input.server, McpResourceOperations.DELETE_METHOD, error)),
              ),
            ),
        })
      })
    })

    const extension: ClientExtension = {
      id: McpResourceOperations.EXTENSION_ID,
      setup(extensionContext) {
        extensionContext.capability({})
      },
      enable(extensionContext, server) {
        clients.set(server, extensionContext.client)
      },
    }
    yield* ctx.event.subscribe({ types: ["mcp.status.changed"] }).pipe(
      Stream.runForEach(() => reconcile),
      Effect.forkScoped,
    )
    yield* ctx.mcp.extension(extension)
    yield* reconcile
  }),
})
