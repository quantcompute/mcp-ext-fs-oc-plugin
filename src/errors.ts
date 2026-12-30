import { Schema } from "effect"
import { REASONS } from "./resource-operations.js"

/**
 * A `resources/stat|create|update|delete|directory/read` call the server refused with a stable
 * `data.reason`. The numeric code is provisional and deliberately not kept.
 */
export class ResourceOperationError extends Schema.TaggedError<ResourceOperationError>()(
  "McpFsExt.ResourceOperationError",
  {
    server: Schema.String,
    method: Schema.String,
    reason: Schema.Literals(REASONS),
    uri: Schema.optional(Schema.String),
    currentRevision: Schema.optional(Schema.String),
    message: Schema.String,
  },
) {}
