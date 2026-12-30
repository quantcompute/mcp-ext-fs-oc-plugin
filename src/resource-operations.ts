import { Schema } from "effect"

/**
 * Wire types for the Filesystems WG "resource operations" extension
 * (`io.modelcontextprotocol/resource-operations`), as consumed by the
 * filesystem tools. The identifier, method names and error codes are
 * provisional until the working group settles them; `data.reason` is the
 * stable discriminator.
 */

export const EXTENSION_ID = "io.modelcontextprotocol/resource-operations"
export const STAT_METHOD = "resources/stat"
export const CREATE_METHOD = "resources/create"
export const UPDATE_METHOD = "resources/update"
export const DELETE_METHOD = "resources/delete"
export const DIRECTORY_READ_METHOD = "resources/directory/read"
export const REVISION_META_KEY = "io.modelcontextprotocol/resource-revision"
export const PRECONDITION_FAILED_CODE = -32010
export const NOT_SUPPORTED_CODE = -32011
export const DIRECTORY_MIME_TYPE = "inode/directory"

export const REASONS = ["notFound", "invalidUri", "revisionMismatch", "alreadyExists", "notSupported"] as const
export type Reason = (typeof REASONS)[number]

export const ChangeEffect = Schema.Literals(["created", "updated", "deleted"])

export const Resource = Schema.Struct({
  uri: Schema.String,
  name: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  mimeType: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Schema.Number),
  annotations: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  _meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
}).annotate({ identifier: "Mcp.ResourceOperationResource" })
export type Resource = typeof Resource.Type

/** Create/update content: core text or blob contents without `uri`; `blob` is base64 on the wire. */
export const Contents = Schema.Union([
  Schema.Struct({ text: Schema.String, mimeType: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ blob: Schema.String, mimeType: Schema.optionalKey(Schema.String) }),
]).annotate({ identifier: "Mcp.ResourceOperationContents" })
export type Contents = typeof Contents.Type

export const ChangeEntry = Schema.Struct({
  uri: Schema.String,
  effect: ChangeEffect,
  previousRevision: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Mcp.ResourceOperationChange" })
export type ChangeEntry = typeof ChangeEntry.Type

export const Changes = Schema.Array(ChangeEntry)

export const StatResult = Schema.Struct({
  resource: Resource,
  revision: Schema.String,
  ttlMs: Schema.optionalKey(Schema.Number),
  cacheScope: Schema.optionalKey(Schema.Literals(["public", "private"])),
}).annotate({ identifier: "Mcp.ResourceOperationStat" })
export type StatResult = typeof StatResult.Type

export const WriteResult = Schema.Struct({
  resource: Resource,
  revision: Schema.String,
  changes: Changes,
}).annotate({ identifier: "Mcp.ResourceOperationWrite" })
export type WriteResult = typeof WriteResult.Type

export const DeleteResult = Schema.Struct({
  changes: Changes,
}).annotate({ identifier: "Mcp.ResourceOperationDelete" })
export type DeleteResult = typeof DeleteResult.Type

export const DirectoryReadResult = Schema.Struct({
  resources: Schema.Array(Resource),
  nextCursor: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Mcp.ResourceOperationDirectoryRead" })
export type DirectoryReadResult = typeof DirectoryReadResult.Type

/** The extension's advertised settings: declaring it commits to the four write-path methods. */
export interface Capability {
  readonly directoryRead?: boolean
}

export const capabilityOf = (extensions: Readonly<Record<string, unknown>> | undefined): Capability | undefined => {
  const raw = extensions?.[EXTENSION_ID]
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== "object") return {}
  return { directoryRead: "directoryRead" in raw && raw.directoryRead === true }
}

export const supportsDirectoryRead = (extensions: Readonly<Record<string, unknown>> | undefined): boolean =>
  capabilityOf(extensions)?.directoryRead === true

/** `data.reason` of an extension-defined JSON-RPC error, when present. */
export const reasonOf = (data: unknown): Reason | undefined => {
  if (data === null || typeof data !== "object") return undefined
  const reason = (data as { reason?: unknown }).reason
  return typeof reason === "string" && (REASONS as ReadonlyArray<string>).includes(reason)
    ? (reason as Reason)
    : undefined
}
