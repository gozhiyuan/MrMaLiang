# Internal benchmark note B (constructed evaluation fixture)

Run date: 2026-03-09. Hardware: one A100-80GB. Model: 7B decoder, batch size 32.

Throughput with paged attention was 3,310 tokens per second.
Throughput without paged attention was 3,050 tokens per second.
The authors suspect thermal throttling during the paged-attention run but did not repeat it.
Peak memory with paged attention was 61 GB; without it, 74 GB.
