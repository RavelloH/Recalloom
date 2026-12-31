# Search evaluation

Run from the repository root with Node.js 24 and the frozen dependencies.

```sh
pnpm exec tsx scripts/search-eval/run.ts --validate
pnpm exec tsx scripts/search-eval/run.ts --output .agents/search-v2/p0-local.json
pnpm exec tsx scripts/search-eval/run.ts --cloud --output .agents/search-v2/p0-cloud.json
pnpm exec tsx scripts/search-eval/run.ts --cloud --with-lexical-index --granularity passage --output .agents/search-v2/candidate-ann.json
pnpm exec tsx scripts/search-eval/run.ts --cloud --exact --cache .agents/search-v2/embedding-cache.json --with-lexical-index --granularity passage --rerank --output .agents/search-v2/candidate-rerank.json
pnpm exec tsx scripts/search-eval/d1.ts
```

Create the ignored output directory before running. The offline run uses the 13 metadata, literal and empty-query probes. The cloud run needs `CLOUDFLARE_API_TOKEN` and, for a multi-account token, `CLOUDFLARE_ACCOUNT_ID`. It uses the existing isolated `recalloom-memory-v2-rc1-knowledge` index, a random namespace, and Workers AI. It uploads only public or synthetic test text and cleans up only IDs from its own run. No production records or index are used. Local SQLite runs all repository migrations.

The corpus contains eight public documentation files read from the pinned source tree and ten synthetic records. The 118 queries divide into 32 tuning and 86 locked by document family. Evidence labels use one-based inclusive lines at the fixture revision. A hit earns at most one evidence label and only when it covers the full labeled interval. Navigation labels judge identity and revision. The locked queries cover routing, multiline evidence, scope, negation, technical tokens, freshness and no-answer probes. This is a small editorial benchmark with no production corpus, user feedback or independent annotation.

Use `--limit` to compare identical effective result limits (defaults to 20 in the evaluator). Use `--implementation` to point at a separately extracted source tree and `--granularity` to test an explicit result shape. For the baseline, extract `src/` from commit `3c7f4c043a8febbdf0cfb381000c2f3c9ddd79b6` into an ignored directory under the repository so it can resolve the installed dependencies. Use the identical fixture and switch only the implementation when comparing. The runner records per-query rankings, errors, returned positions, scope violations and call counts. Wall time includes network round trips in cloud mode. Node process CPU and local SQL call counts are separate from Workers CPU, D1 rows read or billed usage.

Use `--exact` to compare rankings against the same cached Gemma embeddings with exhaustive cosine similarity. Use `--rerank` to opt into the actual Workers AI adapter. An exact run excludes ANN effects and reuses embeddings preloaded into the local cache. Its timing results are separate from the managed Vectorize and uncached baselines. The D1 experiment needs the empty isolated RC database, creates prefixed temporary FTS tables there, tests the actual publication SQL and compares tokenizers, then removes its fixtures and schema objects.

## Baseline snapshot

| Split | Queries | Passage Recall@10 | nDCG@10 | MRR | Document Recall@10 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tuning | 32 | 50.00% | 0.4885 | 0.4844 | 84.38% |
| Locked | 86 | 73.42% | 0.6933 | 0.6878 | 88.61% |

The locked run returned one result for seven no-answer queries, with zero stale or out-of-scope results. The scorer verified original line location for 144 of 164 returned hits. The existing source renderer includes supplemental context in some excerpts, which can fail the strict contiguous-source check. The two Kestrel facts in the same record demonstrate the baseline's document-cardinality ceiling. The isolated ANN probe returned 50 matches with full metadata and 64 with IDs only, with the same set in the first 50. The corpus has 64 vectors, so this probe could not validate a full 100-result response. The locked auto mode measured 943 ms P50 and 1,742 ms P95 from the local client through the REST adapters.

## Strict evidence and native preview

Use the same current runner for the pinned baseline and candidate, with matching `labelsHash` and `corpusHashes`. Reproduction in document mode omits `--granularity`, preserving the old client entry point. Current scoring requires the annotated minimal line interval to be covered by verified source offsets or the actual snippet text. Malformed source locations earn no passage credit. Earlier metrics above were produced before this stricter evidence check. The first exploratory baseline hash differed from the frozen Git file by one extra trailing LF.

Run `native-profile.ts` only with the existing isolated RC1 resources. The temporary preview entry imports `nativeSearchWorker`, the extracted baseline's `search` from `3c7f4c0`, and the previous candidate's `search` from `ff79fdd` as the source-read control. Export `nativeSearchWorker(baseline,control)`. Configure only the isolated `recalloom-memory-v2-rc1` D1 and `recalloom-memory-v2-rc1-knowledge` Vectorize index, and bind the existing Workers AI service. With a fresh 12-hex-character run ID, set `BENCH_PREFIX=sv2r_<id>_`, `BENCH_NAMESPACE=sv2r-<id>`, and `BENCH_KEY_HASH` to the SHA-256 hex digest of a temporary key stored in a local ignored file whose name is the config filename plus `.key`.

```sh
pnpm exec wrangler dev --remote --config .agents/search-v2/native.json --ip 127.0.0.1 --port 8818
pnpm exec tsx scripts/search-eval/native-profile.ts .agents/search-v2/native.json http://127.0.0.1:8818 .agents/search-v2/native-results.json
```

The default profile uses 108 requests per version at each of 12, 120 and 480 documents with growing ANN indexes. It interleaves versions with a fixed shuffle seed and runs three paired sequences concurrently. It records raw round, isolate and stage measurements, per-request D1 metadata, source bytes, model calls, ANN expansion, long indexing, injected search channel failures and rollback to the legacy reader. Run `native-profile.ts` with `--long-only` and a fresh prefix to measure 100 pairs each of lexical and semantic long-source reads against the previous candidate. Verify fixture cleanup after Vectorize's asynchronous deletions complete.

Use `--long-pairs` to include both long-source workloads after the default workloads. For an interrupted run, use the same config, output and owned fixture prefix with `--resume`. The runner preserves completed rounds and verifies a retained ANN fixture before sampling it. Store provider telemetry separately, keyed by the response Ray ID where available.

To quantify wrapper cost, run `--wrapping-control --sizes=480` on the same pinned implementation. Its baseline and candidate columns are the lightweight and detailed wrappers around that control. Use `--lean --closure` for the performance run. It adds a lightweight 480-document control and keeps source bytes and per-stage rows-read diagnostics in a separate cohort. `--capped-port=` points at a loopback proxy for a separate temporary Worker configured with an equivalent 10 ms CPU limit. Its terminated requests remain in the separate capped cohort. All deployments and fixture data must stay in the isolated test environment.

For the release decision, pass the pinned implementations' production web API and MCP handlers as the third argument to `nativeSearchWorker`. Run `--release --sizes=480,1000 --capped-port=8842` against an owned fixture on RC1. The primary API runs omit the limit to exercise the default and explicitly request 30. The capped cohort alternates API and MCP calls over a paced six-minute interval at 1,000 records. The web request checks an isolated session through the actual API router. MCP uses the actual stateless server and read scope after the outer harness credential. Forward `X-Bench-Meta` and `CF-Ray` through the loopback proxy, and keep the Paid-account 10 ms configuration and platform outcomes with the samples.

`firstRoundP95` describes the first group for that corpus size. The per-isolate sequence identifies observed first invocations. Worker wall time, D1 response metadata and client time cannot establish billed Worker CPU, measured Free usage or a controlled cold-start distribution.

For the search settings release, use `--release-settings --sizes=480,1000 --capped-port=8842` with the pre-settings candidate as the baseline. The paired cohorts cover the API and MCP defaults, Web grouped requests that omit the limit, an explicit 30 capped at 10, and an explicit 30 after raising the maximum. Detailed samples measure the singleton row and source bytes separately.
