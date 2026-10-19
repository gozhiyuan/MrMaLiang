# Prefill/Decode Scheduling and Cross-Rank Consistency in mini-sglang

## Introduction {#sec:intro}

This paper describes, from inspection of the pinned source snapshot, how mini-sglang chooses between prefill and decode batches and what mechanisms keep the scheduler's view of work identical across tensor-parallel (TP) ranks. All statements are observations of code or my interpretation of it. No experiment was run and no performance claim is made. Scope is the scheduler package (`scheduler/`) plus the parts of the engine it touches [@repo, python/minisgl/scheduler/scheduler.py:45-76]. Model execution, attention backends, the CUDA-graph runner and the sampler were not read in detail (see @sec:gaps).

## Scheduler structure {#sec:structure}

Each TP rank runs one `Scheduler`. It owns an `Engine`, a `TableManager`, a `CacheManager`, a `DecodeManager` and a `PrefillManager` [@repo, python/minisgl/scheduler/scheduler.py:45-65]. Every iteration of the main loop does four things: receive messages, pick one batch, run it, and process the results of the previous batch [@repo, python/minisgl/scheduler/scheduler.py:83-106].

With overlap scheduling enabled, the loop launches the new batch on the engine's CUDA stream and only then processes the previous batch's outputs on the scheduler stream, so CPU-side bookkeeping overlaps GPU compute [@repo, python/minisgl/scheduler/scheduler.py:83-106]. The `DISABLE_OVERLAP_SCHEDULING` environment flag selects a non-overlapped loop that processes each batch's results right after launching it [@repo, python/minisgl/scheduler/scheduler.py:108-131]. Both loops block on message receipt only when there is nothing to run [@repo, python/minisgl/scheduler/scheduler.py:90-94; python/minisgl/scheduler/scheduler.py:109].

## Choosing between prefill and decode {#sec:policy}

### Policy {#sec:policy-rule}

The policy is a fixed priority: a batch from the prefill manager is used if one exists, otherwise a decode batch is built [@repo, python/minisgl/scheduler/scheduler.py:219-225]. A code comment marks other policies, such as decode-first, as a TODO. Prefill and decode requests are therefore never mixed in one batch: `Batch` is constructed with `phase="prefill"` or `phase="decode"` [@repo, python/minisgl/scheduler/prefill.py:151; python/minisgl/scheduler/decode.py:35].

Interpretation: under sustained arrivals, pending prefills always pre-empt decoding, which favours time-to-first-token over inter-token latency. The code does not measure this. Whether decode starvation occurs in practice is untested.

### Prefill batch construction {#sec:prefill}

`PrefillManager.schedule_next_batch` walks the FIFO `pending_list` and asks a `PrefillAdder` to admit each request in order. It stops at the first request that cannot be admitted, so a blocked head request blocks those behind it [@repo, python/minisgl/scheduler/prefill.py:126-151]. The adder starts with two quantities:

- a token budget, taken from `max_extend_tokens` (default 8192) [@repo, python/minisgl/scheduler/config.py:14-18; python/minisgl/scheduler/scheduler.py:72];
- a reserved size initialised to the decode manager's in-flight tokens [@repo, python/minisgl/scheduler/prefill.py:130-136].

Admitting a new request requires a free table slot. It then matches the prefix cache and computes the extend length (input length minus cached prefix). It estimates the memory need as extend length plus the requested output length. The request is refused if that estimate plus the reserved size exceeds the cache's available size. The check is repeated after locking the matched cache handle, and the lock is released if the second check fails [@repo, python/minisgl/scheduler/prefill.py:39-63]. Each admitted request adds its remaining input and its output length to the reserved size [@repo, python/minisgl/scheduler/prefill.py:76-77]. The source marks the estimate policy as a TODO [@repo, python/minisgl/scheduler/prefill.py:46].

**Chunked prefill.** The chunk size is the smaller of the remaining token budget and the request's remaining input. If it is smaller than the remaining input, the request becomes a `ChunkedReq` [@repo, python/minisgl/scheduler/prefill.py:72-76]. `ChunkedReq.can_decode` is always false, and its `append_host` raises, so a chunk never samples a token and never enters the decode set [@repo, python/minisgl/scheduler/prefill.py:23-29]. The pending entry keeps a reference to the chunked request. The next round resumes from its table slot and cached length without re-allocating [@repo, python/minisgl/scheduler/prefill.py:92-102]. Chunked entries are placed at the front of the pending list for the next iteration [@repo, python/minisgl/scheduler/prefill.py:139-151]. When results are processed, chunked requests are skipped [@repo, python/minisgl/scheduler/scheduler.py:147-149].

### Decode batch construction {#sec:decode}

`DecodeManager` holds a set of running requests. After each forward pass, `filter_reqs` merges the batch's requests into the set and keeps only those that `can_decode` [@repo, python/minisgl/scheduler/decode.py:14-15; python/minisgl/scheduler/scheduler.py:227-233]. A decode batch contains every running request, with no cap on batch size in this file beyond what `TableManager` admitted (`max_running_req`) [@repo, python/minisgl/scheduler/decode.py:32-35; python/minisgl/scheduler/scheduler.py:58]. Its `inflight_tokens` property feeds the prefill admission check. It sums each running request's remaining length plus `page_size - 1` tokens per request as a one-page reservation [@repo, python/minisgl/scheduler/decode.py:27-30]. Prefill admission therefore reserves room for the decodes already in flight.

### Request lifecycle {#sec:lifecycle}

Finished requests are detected in `_process_last_data`: a request ends when it cannot decode further, or when it samples the EOS token and `ignore_eos` is unset [@repo, python/minisgl/scheduler/scheduler.py:152-156]. Finished requests are removed from the decode set and their table slot and cache entries are released. A comment notes that overlap scheduling may cause a double free, which is avoided by remembering the previous iteration's finished set [@repo, python/minisgl/scheduler/scheduler.py:158-166]. Non-chunked prefill requests that did not finish have their prefix inserted into the cache [@repo, python/minisgl/scheduler/scheduler.py:163-164]. Incoming requests whose input already fills the maximum sequence length are dropped, and `max_tokens` is clamped to the remaining room [@repo, python/minisgl/scheduler/scheduler.py:176-189].

## Keeping ranks consistent {#sec:consistency}

In TP every rank must run the same batch at the same step, because each forward pass contains collective operations. This implementation has no central scheduler process deciding batches. Each rank schedules independently, so consistency rests on two things: identical input messages, and deterministic scheduling code on those inputs. I found three supporting mechanisms.

### Replicated message stream {#sec:messages}

Only the primary rank holds the ZMQ pull socket from the tokenizer and the push socket to the detokenizer [@repo, python/minisgl/scheduler/io.py:35-45]. With `tp_info.size > 1`, rank 0 also publishes on a ZMQ pub socket and the other ranks subscribe [@repo, python/minisgl/scheduler/io.py:49-62]. In the non-blocking path, rank 0 drains its queue and broadcasts the *count* of raw messages through the TP CPU process group. It then publishes each raw message to the other ranks. The other ranks receive the count and then read exactly that many messages from their subscription [@repo, python/minisgl/scheduler/io.py:96-107; python/minisgl/scheduler/io.py:115-122]. In the blocking path (idle scheduler), rank 0 forwards the first blocking message before the count is determined, and the other ranks block on their subscription for it [@repo, python/minisgl/scheduler/io.py:90-94; python/minisgl/scheduler/io.py:111-113].

Interpretation: the count broadcast acts as a barrier, so every rank consumes the same message set in the same iteration even though the data path (pub/sub) is asynchronous. The scheduling code has no other cross-rank agreement step. Given the same ordered messages and the same initial state, the prefill and decode decisions follow from local state alone.

### Deterministic batch ordering {#sec:ordering}

Decode requests are held in a Python `set`, whose iteration order is not guaranteed to match across processes. `schedule_next_batch` sorts them by `uid` before building the batch [@repo, python/minisgl/scheduler/decode.py:32-35]. This is the only explicit ordering step for decode. Interpretation: I infer the sort exists so all ranks present requests to the model in the same order. The code does not state that purpose. The prefill path uses the FIFO list, which is ordered by message arrival, identical across ranks under the mechanism above [@repo, python/minisgl/scheduler/prefill.py:123-124].

### Shared resource view and seeding {#sec:resources}

Admission depends on local cache and table capacity, so ranks could diverge if their capacity differed. At engine start the ranks all-reduce free memory with a MIN reduction. The engine raises an error if the min–max gap exceeds 2 GiB [@repo, python/minisgl/engine/engine.py:170-189]. The number of KV pages is derived from this synchronised quantity, but I did not verify that the page count is identical across ranks; the code I read computes it in a function I only partially inspected [@repo, python/minisgl/engine/engine.py:165-168]. Each engine also calls `torch.manual_seed(42)` at construction [@repo, python/minisgl/engine/engine.py:37]. Interpretation: this would make any seeded sampling identical across ranks, but I did not read the sampler, so I cannot confirm that sampled tokens agree across ranks.

Only rank 0 replies to the tokenizer. Other ranks ignore the reply list [@repo, python/minisgl/scheduler/io.py:124-133]. `sync_all_ranks` (a CPU barrier) is used at shutdown [@repo, python/minisgl/scheduler/scheduler.py:133-136].

## Limitations of the evidence {#sec:gaps}

- No experiment, trace or test was run. Nothing here shows that ranks never diverge, nor how the policy behaves under load.
- The sampler, `Batch.padded_reqs`, `graph_runner.pad_batch` and the cache implementation were not read. Padding and the radix cache may add rank-dependent state that I did not examine.
- Per-rank cache state is assumed to evolve identically because inputs and code are identical. I did not verify that the cache eviction logic is deterministic.
- No source in the snapshot (such as a paper or design document) states the design intent. The purposes given for the sort and the seed are my inferences.
- Failure modes (a rank crashing, message loss on the pub/sub socket) were not examined.

## Proposed evaluation {#sec:future}

Proposed future work, not performed: (1) log per-iteration batch composition on every rank in a TP run and check for equality; (2) measure time-to-first-token and inter-token latency under mixed load to test the prefill-first policy; (3) implement the decode-first policy mentioned in the TODO and compare.
