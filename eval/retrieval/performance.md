# Retrieval performance measurement

Run the existing frozen correctness evaluator with a separate, opt-in timing report:

```sh
pnpm eval:retrieval --performance --output-dir=/tmp/atlas-eval
```

The usual candidate JSON and Markdown retain their correctness schema. A separate
`retrieval-eval-performance.json` records three serial, alternating graph-off/on
requests per query after the fixture's normal correctness runs. It includes source
and dataset hashes, runtime, raw samples, and nearest-rank p50/p95 by split and
graph setting. Latencies are milliseconds; rendered context bytes and estimated
tokens are reported separately.

Interpretation limits:

- These are warm, parser-only synthetic fixtures with frozen semantic vectors,
  not live embedding/reranking, agent task success, or MCP wire latency.
- Internal vector and lexical timing can overlap; do not sum stage metrics.
  Context time includes both budget calculations. Wall time wraps the request.
- Process max RSS (KiB) is the entire harness high-water mark, including fixture
  indexing and correctness runs; it is not per-stage memory attribution.
- Compare only like-for-like source, dataset, runtime, hardware and run mode.
  Timing data does not participate in deterministic report comparison or frozen gates.
