# MCP and Web coverage

MCP and Web should share service-layer operations, rather than duplicate the HTTP API or bypass OAuth boundaries. This iteration adds 14 tools:

- Formal memory: memory_search, memory_create, memory_update, memory_reinforce, memory_invalidate, memory_scene_list, memory_scene_read.
- Smart collections: list_collections, get_collection, collection_results, parse_collection, preview_collection, manage_collection.
- Feed: manage_feed_state.

Existing document, folder, task, tag, link, search, revision, archive, knowledge snapshot, graph and feed tools remain available. New tools use the same service implementations as their Web or Provider counterparts. Knowledge tools use notes scopes; Memory tools use memory scopes.

Remaining Web parity gaps (not claimed implemented in this iteration): newest-first activity, activity details and analytics, recent updates, Wiki resolution/projection/backfill, individual index-task details and listing, storage diagnostics, richer browse/archive filters, task-list and view-specific projections, and direct folder/editor metadata. Some of these can be approximated by existing MCP tools, but their response contracts are not identical.

Owner boundaries remain intentionally separate: account sessions and OAuth grant management, raw memory source text, memory withdrawal/restoration and permanent forgetting, scene lifecycle administration, Memory backup/restore and diagnostics, full index rebuild, login and browser-only image proxy. Review a separately scoped owner administration design before expanding these capabilities to agents. Existing knowledge backup tools retain their previous permissions.

Provider parity (V1.1): the Hermes Provider reaches every non-Memory MCP tool through `POST /mcp/provider/v1/knowledge/call`, which runs the same tool definition, scope check, validation and error mapping as MCP. Its compact `knowledge/search` and `knowledge/help` endpoints are Provider-only conveniences, not separate implementations. All MCP and Provider ID arguments accept a unique 8+ character prefix; see the Short IDs section of [memory.md](memory.md).
