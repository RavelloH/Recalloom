# MCP and Web coverage

MCP and Web should share service-layer operations, rather than duplicate the HTTP API or bypass OAuth boundaries. This iteration adds 14 tools:

- Formal memory: memory_search, memory_create, memory_update, memory_reinforce, memory_invalidate, memory_scene_list, memory_scene_read.
- Smart collections: list_collections, get_collection, collection_results, parse_collection, preview_collection, manage_collection.
- Feed: manage_feed_state.

Existing document, folder, task, tag, link, search, revision, archive, knowledge snapshot, graph and feed tools remain available. New tools use the same service implementations as their Web or Provider counterparts. Knowledge tools use notes scopes; Memory tools use memory scopes.

Remaining Web parity gaps (not claimed implemented in this iteration): newest-first activity, activity details and analytics, recent updates, Wiki resolution/projection/backfill, individual index-task details and listing, storage diagnostics, richer browse/archive filters, task-list and view-specific projections, and direct folder/editor metadata. Some of these can be approximated by existing MCP tools, but their response contracts are not identical.

Owner boundaries remain intentionally separate: account sessions and OAuth grant management, raw memory source text, memory withdrawal/restoration and permanent forgetting, scene lifecycle administration, Memory backup/restore and diagnostics, full index rebuild, login and browser-only image proxy. Review a separately scoped owner administration design before expanding these capabilities to agents. Existing knowledge backup tools retain their previous permissions.

Provider parity (V1.1): the Hermes Provider reaches every non-Memory MCP tool through `POST /mcp/provider/v1/knowledge/call`, which runs the same tool definition, scope check, validation and error mapping as MCP. Its compact `knowledge/search` and `knowledge/help` endpoints are Provider-only conveniences, not separate implementations. All MCP and Provider ID arguments accept a unique 8+ character prefix; see the Short IDs section of [memory.md](memory.md).

## Compact MCP discovery (Memory V2, first increment)

The default HTTP MCP tool catalogue exposes high-frequency tools (get_help, search, browse, read_record, edit_record, memory_search, memory_read) and available groups (knowledge_query, knowledge_manage, memory_query, memory_manage, maintenance). Groups accept only `{operation, args}` at discovery; the underlying operation schemas, scope checks, short-ID expansion, validation and execution remain canonical in the existing registry. Example: `get_help({tool:"knowledge_manage",operation:"create_record"})` returns the exact inputSchema; `knowledge_manage({operation:"create_record",args:{name:"Example.md",content:"Hello"}})` executes it. Call get_help with only tool for the authorized operation list. Group membership prevents routing writes through query tools; maintenance is mixed and uses conservative annotations.

Both legacy (2025-06-18) and modern (2026-07-28) stateless HTTP calls route by the bounded, parsed JSON-RPC request; the SDK still validates the request and modern routing headers. Old names remain callable without appearing in tools/list. This is a server-side compatibility guarantee, not a guarantee that all MCP clients expose undiscovered tools to models. The current Provider knowledge endpoints retain their old operation names. Read-only discovery omits write-only tools/groups and group help only lists authorized operations; direct legacy calls still undergo the original scope checks.

Current full-scope compact discovery contains 12 tools versus 59 in the compatibility catalogue. Local HTTP fixture measurements: 14,076 vs 74,934 JSON bytes (81% reduction); actual model token consumption is not yet measured. scene_manage and additional Memory operations are later Memory V2 work; no new Memory management or OAuth privileges are granted by this increment.

Memory V2 archive increment: renewed memory:write grants can call memory_archive / memory_restore through memory_manage or Provider memory/call; explicit includeArchived reads and history support authorized archived short IDs. The normal recall path excludes archives. Permanent forgetting and raw evidence remain owner-only. Compact discovery remains 12 public tools.

Memory V2 edit/delete increment: memory_edit and memory_forget are hidden registry operations in memory_manage, also available to renewed Provider grants. The Web property editor and deletion confirmation reuse these services. Permanent deletion is no longer owner-only for renewed grants, but agents must archive, preview, obtain user authorization, and execute against the same impact fingerprint. No increase in public tool count. Raw source evidence remains owner-only.

Memory V2 scene increment: scene_manage is the thirteenth public MCP tool. It exposes hidden scene create/edit/members/checkpoint/forget operations with renewed management consent. Web and Provider reuse the same services. Scene list/read remain in memory_query. Automatic Curator uses its own evidence-bound protocol. Scene deletion retains members, with tombstones preventing old-backup resurrection. Scene history and alias/semantic search remain future work.

Memory V2 scene recall increment: scene create/edit accept aliases and return them on scene reads. Indexed name/alias matching, explicit selection, previous-message continuation and existing memory-member hits support scene recall without increasing public MCP tools or adding a query embedding. Indirect and ambiguous matches are suggestions rather than automatic resumption.

Memory V2 scene audit increment: memory_scene_history is a hidden read operation in memory_query and the Provider active registry; Web exposes paginated scene/checkpoint audit summaries. memory_scene_checkpoint supports independent unverified reported progress, distinct from verified outcomes and proposals. No additional public tools. Metadata-only history cannot restore old bodies.

Memory V2 restructuring increment: memory_restructure is a hidden operation in memory_manage, available through the Provider active registry and Web. It previews and atomically archives originals while creating unverified derived entries. Lineage, current evidence and scene memberships are preserved; original histories are not rewritten. Protected identity/normative entries are excluded. No extra public tool or migration.

Memory V2 identity increment: memory_identity, memory_archive_repair and memory_confirm_evidence are hidden operations in memory_manage and available to renewed Provider grants. Web exposes identity preview and unknown archive repair; existing owner trust UI remains. Identity conflicts are returned without overwriting or moving a historical timeline. Evidence confirmation requires an already admitted matching user source and cannot fabricate approval. No new public tools or migration.

Memory V2 relation increment: memory_lineage and memory_evidence_candidates are hidden read operations in memory_query; memory_scene_checkpoint adds typed record links with notes:read and renewed management authorization, and memory_confirm_evidence supports explicit dispute resolution with stored matching user evidence. Web adds matching source selection, lineage and linked record editing. The compact public tool count remains unchanged. The derived index and evidence hash index are added by 0042; no snapshot version bump.
