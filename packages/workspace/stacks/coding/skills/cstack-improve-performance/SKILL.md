---
name: cstack-improve-performance
description: "Diagnose and improve Cotal latency, throughput or resource usage using comparable measurements and a proven bottleneck."
---

# Improve performance

**Use by:** Performance investigator or builder, when slowness, saturation or waste is measured.

## Workflow

1. Name the user-visible metric, workload, versions, sample size and environment. Record queue wait separately from runtime and report cold/warm conditions and relevant tail behavior.
2. Trace the expensive boundary and rule out likely confounders. A success status with a long stall still matters; temporal overlap does not by itself identify the slow hop. Count useful work rather than roster entries or retries.
3. Change one limiting mechanism at a time. Preserve access checks, correctness, cleanup and continuity. Never gain apparent speed by discarding valid work or treating unknown as success.
4. Repeat the same workload against base and candidate, reporting distribution, failures, resources and limitations. Prefer the cheapest check that can decide; don’t repeat an unchanged experiment without a reason.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Comparable before/after measurements, mechanism, tradeoff, unchanged correctness evidence and exact limiting resource.
