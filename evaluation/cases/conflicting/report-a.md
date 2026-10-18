# Internal benchmark note A (constructed evaluation fixture)

Run date: 2026-03-02. Hardware: one A100-80GB. Model: 7B decoder, batch size 32.

Throughput with paged attention was 4,120 tokens per second.
Throughput without paged attention was 2,980 tokens per second.
Latency at p50 was 41 ms per token with paged attention.
The note does not report memory usage.
