> Unqualified draft — not reviewed for scientific accuracy.
> Partial — see delivery-report.md.

# Prefill/Decode Scheduling and Tensor-Parallel Consistency in mini-sglang

## Abstract {#sec-abstract}

This codebase paper describes, from inspection of the pinned snapshot, how mini-sglang's scheduler chooses between prefill and decode batches and how it keeps the schedule identical across tensor-parallel (TP) ranks. All statements are observations of source code or my interpretation of it. No experiments were run, and no performance results are reported.

## Scope and evidence {#sec-scope}

The only source is the repository snapshot [@repo]. I read the scheduler package (`scheduler.py`, `prefill.py`, `decode.py`, `io.py`) and grepped the engine. Several modules the scheduler depends on were not read or were absent from the Python file listing I obtained: `Batch` and `Req` in `minisgl.core`, the cache and table managers, and the CUDA-graph runner's `pad_batch`. Claims about them are limited to how the scheduler uses them (see [Section 1.6](#sec-gaps)).

## Scheduler structure {#sec-structure}

Each TP rank runs its own `Scheduler`. It owns an `Engine`, a `TableManager`, a `CacheManager`, a `DecodeManager` and a `PrefillManager` [@repo, python/minisgl/scheduler/scheduler.py:46-65]. It also creates a separate CUDA stream for metadata processing, so that CPU-side preparation can overlap with computation on the engine stream [@repo, python/minisgl/scheduler/scheduler.py:51-55].

## How batches are chosen {#sec-policy}

### Prefill first {#sec-prefillfirst}

The policy is a single expression. The scheduler asks the prefill manager for a batch, and only if that returns nothing does it ask the decode manager [@repo, python/minisgl/scheduler/scheduler.py:219-225]. A code comment records that other policies, such as decode-first, are a TODO [@repo, python/minisgl/scheduler/scheduler.py:220]. Batches are therefore never mixed. Each is tagged `phase="prefill"` or `phase="decode"` [@repo, python/minisgl/scheduler/prefill.py:151; @repo, python/minisgl/scheduler/decode.py:35].

My interpretation is that pending prefill work always preempts decoding. Under sustained arrivals this favours time-to-first-token over inter-token latency. I did not measure this.

### Prefill batch construction {#sec-prefill}

`PrefillManager.schedule_next_batch` builds a `PrefillAdder` with two quantities [@repo, python/minisgl/scheduler/prefill.py:126-136]:

- a token budget, taken from `config.max_extend_tokens` via `prefill_budget` [@repo, python/minisgl/scheduler/scheduler.py:72];
- a reserved size, initialised to the decode manager's in-flight tokens.

It then walks the pending list in order and stops at the first request that cannot be added [@repo, python/minisgl/scheduler/prefill.py:139-147]. Admission is first-come and does not skip ahead.

For a new request, `_try_allocate_one` applies these checks [@repo, python/minisgl/scheduler/prefill.py:39-63]:

1. A free table slot must exist.
2. The prefix cache is matched, and the uncached length is `input_len - cached_len`.
3. The estimated need is the uncached length plus `output_len`. Together with the reserved size it must fit in the cache manager's available size. The check is repeated after locking the matched handle, and the lock is released if the second check fails.

`_add_one_req` then takes `min(token_budget, remain_len)` tokens. If that is less than the remaining prompt, the request becomes a `ChunkedReq`, which is chunked prefill. It subtracts the chunk from the budget and adds the full remaining length plus `output_len` to the reserved size [@repo, python/minisgl/scheduler/prefill.py:65-90].

A partially prefilled request stays at the head of the pending list. The new list is `chunked_list + pending_list[len(reqs):]` [@repo, python/minisgl/scheduler/prefill.py:150]. A later call resumes it from its stored cache handle, table index and cached length [@repo, python/minisgl/scheduler/prefill.py:96-102].

`ChunkedReq.can_decode` is always false, and `append_host` raises. The result is that a chunk never has a token sampled into it and never enters the decode set [@repo, python/minisgl/scheduler/prefill.py:23-29; @repo, python/minisgl/scheduler/scheduler.py:147-149].

### Decode batch construction {#sec-decode}

`DecodeManager` holds a set `running_reqs`. After each forward pass, `filter_reqs` unions the just-run requests into that set and keeps those with `can_decode` true. This is how a finished prefill joins decoding [@repo, python/minisgl/scheduler/scheduler.py:227-233; @repo, python/minisgl/scheduler/decode.py:14-15]. A decode batch contains all running requests. There is no size cap in this code.

`inflight_tokens` estimates memory still owed to running requests. It is the sum of `remain_len`, plus `(page_size - 1)` per request as a one-page reservation [@repo, python/minisgl/scheduler/decode.py:27-30]. This is what prefill admission subtracts from available cache. It is the mechanism that stops new prefills from starving requests already decoding.

### Overlap {#sec-overlap}

In `overlap_loop`, the scheduler receives messages and schedules a batch. It launches the forward pass on the engine stream, and only then processes the previous iteration's results [@repo, python/minisgl/scheduler/scheduler.py:83-106]. A flag, `DISABLE_OVERLAP_SCHEDULING`, selects a non-overlapped loop [@repo, python/minisgl/scheduler/scheduler.py:120-131]. Because results lag by one step, a request may be seen as finished after it was already scheduled again. The code guards against freeing it twice with the `finished_reqs` set [@repo, python/minisgl/scheduler/scheduler.py:158-166].

## Keeping ranks consistent {#sec-tp}

No collective is used to compare batches. Each rank runs the same deterministic scheduling code. Consistency comes from giving every rank the same inputs in the same order. I identify three mechanisms.

**1. Rank 0 owns the request queue and rebroadcasts raw messages.** Only the primary rank creates the ZMQ pull socket from the tokenizer and the push socket to the detokenizer [@repo, python/minisgl/scheduler/io.py:35-45]. With `tp_info.size > 1`, rank 0 also creates a publish queue. Other ranks subscribe to it [@repo, python/minisgl/scheduler/io.py:49-62]. In the non-blocking path, rank 0 drains the tokenizer queue, broadcasts the message count over the TP CPU group, and publishes each raw message. Other ranks read the count and then read exactly that many messages [@repo, python/minisgl/scheduler/io.py:88-122]. In the blocking (idle) path, the first message is published right away. The comments say the count broadcast is there to ensure all ranks have the same number of raw messages [@repo, python/minisgl/scheduler/io.py:115]. Every rank therefore feeds the same message sequence into `_process_one_msg`.

**2. Deterministic batch ordering.** `running_reqs` is a Python set. The decode batch is built with `sorted(..., key=lambda req: req.uid)` [@repo, python/minisgl/scheduler/decode.py:35]. Set iteration order is not guaranteed to match across processes, so I interpret the sort as the step that makes decode batch order identical on every rank. The code does not state this intent. The pending list is an ordered list, and it is walked in order, so prefill order is also fixed by arrival order [@repo, python/minisgl/scheduler/prefill.py:139].

**3. Replicated state and a single reply path.** Every rank updates its own managers from the same messages and the same sampled tokens. Only rank 0 replies to the detokenizer. Other ranks' `_reply_tokenizer_rank1` does nothing [@repo, python/minisgl/scheduler/io.py:124-133]. A CPU-group barrier is available as `sync_all_ranks` and is called at shutdown [@repo, python/minisgl/scheduler/scheduler.py:133-136; @repo, python/minisgl/scheduler/io.py:76-77].

### Limits of this argument {#sec-limits}

The argument holds only if the following do not diverge across ranks. I did not verify them in the code I read:

- the prefix-cache state and eviction decisions;
- the free-page counts used in admission;
- the sampled tokens (the sampler must give each rank the same tokens).

Both the admission check and the in-flight estimate depend on cache availability. Replicated state is my interpretation of the design, not something the code asserts. I found no runtime check that compares batches across ranks.

## Gaps and proposed work {#sec-gaps}

- `minisgl.core` (`Batch`, `Req`), `cache.py`, `table.py`, the sampler and the CUDA-graph runner were not inspected in detail. Their cross-rank determinism is unverified.
- No benchmark or experiment exists in the sources. The prefill-first latency effect and the overlap benefit are untested here.
- Proposed future work: an evaluation of time-to-first-token and inter-token latency under prefill-first versus a decode-first policy. A test that logs batch uid sequences per rank, to check that they match, would also help.
