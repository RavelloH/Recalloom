# MCP and Web coverage

MCP, Provider and Web share service-layer operations, rather than duplicating business logic or bypassing permission checks.

## Compact MCP discovery

A fully authorized, renewed Memory V2 grant discovers 13 public tools: get_help, search, browse, read_record, edit_record, memory_search, memory_read, knowledge_query, knowledge_manage, memory_query, memory_manage, scene_manage and maintenance. The compatibility registry contains 76 underlying operations. Discovery is filtered by scope and management consent; read-only and legacy grants see fewer capabilities.

Groups advertise {operation, args}, with canonical parameter schemas available on demand through get_help({tool:"knowledge_manage",operation:"create_record"}). Calling get_help with only tool lists authorized operations. Group membership prevents writes through query groups; maintenance is mixed and has conservative annotations.

Old operation names remain directly callable by clients that support undiscovered tools. This is a server compatibility guarantee, not a guarantee that every MCP client's model can access hidden names. Both supported stateless HTTP protocol versions retain SDK validation; bounded request parsing does not bypass the SDK. Provider knowledge/call and memory/call use the same registry, validation and permission checks. Help never grants permission.

## Memory V2 parity

Renewed Memory write grants can actively record unverified assertions, archive/restore, edit properties, preview deletion and restructuring, reclassify identity, explicitly confirm existing matching evidence, manage scenes and edit Checkpoints. Scene creation, aliases, members, reported progress, typed record links and metadata-only history use shared services. New management operations require explicit renewed consent, not merely a refreshed token. Legacy evidence-based memory operations remain available. See [Memory](memory.md) for full authorization, evidence and deletion rules.

Raw Memory evidence bodies, Memory backup/restore and diagnostics, account sessions, OAuth grant management, full index rebuild, login and browser-only image proxy remain owner surfaces. Existing knowledge backup tools retain their permissions. Adding a typed knowledge link requires notes:read; pointers do not grant access to knowledge content.

Remaining Web parity gaps include activity analytics (the newest-first feed is available as `knowledge_query` operation `activity`), recent updates, Wiki projection/backfill, individual index task details, richer browse/archive filters, task-list and view-specific projections, and direct folder/editor metadata. Some can be approximated through existing tools, but response contracts differ.
