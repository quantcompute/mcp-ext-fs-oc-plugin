# opencode-ext-fs-plugin

A standalone OpenCode plugin that exposes the MCP Filesystems working group's resource
operations extension (`io.modelcontextprotocol/resource-operations`) as tools:
`stat_mcp_resource`, `read_mcp_directory`, `create_mcp_resource`, `update_mcp_resource`
and `delete_mcp_resource`.

Tools are offered only while a connected MCP server declares the extension, and
`read_mcp_directory` only when a server declares `directoryRead`. Registration is
reconciled on `mcp.status.changed`.

## Enable

```jsonc
{
  "plugins": ["./opencode-ext-fs-plugin"]
}
```

or by package name once published. The loader reads the package's default export.

## Use

| Tool | Method | Notes |
|---|---|---|
| `stat_mcp_resource` | `resources/stat` | returns the revision writes require |
| `read_mcp_directory` | `resources/directory/read` | follows `nextCursor`, hard cap 1000 pages |
| `create_mcp_resource` | `resources/create` | fails when the URI already exists |
| `update_mcp_resource` | `resources/update` | requires `ifMatch` |
| `delete_mcp_resource` | `resources/delete` | requires `ifMatch` |

All calls require the `server` field and a resource `uri`. A stale `ifMatch` fails with
the server's current revision; stat again and retry.

## Develop

`bun test` runs the E2E test against `../ts-fs-ext/reference/localfs/dist/cli.js`.
`bun run typecheck` typechecks the package. The local `link:` dependencies point at the
`oc` checkout in this repository; a published package would use version ranges instead.
