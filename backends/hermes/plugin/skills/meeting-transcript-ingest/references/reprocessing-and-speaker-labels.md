# Reprocessing and speaker labels

## Rerun the actual speaker pass

1. Resolve the exact capture ID and read its live metadata. Compare duration, last transcript timestamp and content hash with the version previously summarized. If late audio expanded the meeting, reread the complete new version and explicitly supersede the partial summary.
2. Confirm the installed backend's route before invoking it. The verified Parley operation is `POST /api/parley/captures/{id}/diarize` on the local Parley server. For example: `curl -sS --max-time 580 -X POST "http://127.0.0.1:3001/api/parley/captures/$CAPTURE_ID/diarize"`. Use a foreground tool timeout long enough for the request. This reruns the speaker pass on saved audio for a completed capture; it is not merely an ingest or summary operation.
3. Require a successful response, then read back that capture's metadata and transcript. Inspect actual speaker turns rather than trusting a `diarized` header or a count alone. The operation rewrites the transcript and pushes it to Docs; a server push does not prove what an already-open client displays.
4. Refresh the exact transcript path with `display_doc(path=..., title=...)` when necessary. Inspect the rendered view when available; otherwise report that processing and the document refresh succeeded without claiming visual verification.
5. Read all transcript windows through EOF before revising the summary. Do not equate the recording-duration header with the final spoken timestamp or claim missing time was recovered without evidence.

## Assign names conservatively

For a request to apply an already-discussed identity mapping, edit the existing transcript labels rather than rerunning audio diarization. A naming correction and a new speaker-segmentation pass are different operations; rerunning the latter can erase useful annotations.

1. Use user-confirmed quotations and arrival/departure information as anchors. Verify an unfamiliar executive's name through a targeted reliable source. Preserve the user's supplied spelling for other names unless verified; label inferred identities explicitly.
2. Inspect each cluster across the whole meeting before replacement. Reused IDs after a departure, autobiographical contradictions and question/answer pairs inside one turn indicate mixed attribution. Do not globally rename such a cluster from one confirmed passage.
3. Apply names to supported turns or time ranges; retain `Uncertain speaker` for unresolved fragments. Even within an early time range, do not assign a name to a clearly contradictory turn merely because its ID matches. Split mixed turns only where the boundary and attribution are supported; otherwise label them mixed/uncertain rather than inventing precise timing.
4. Preserve original speaker IDs and spoken text when the requested change is naming only. Add a concise provenance note distinguishing confirmed anchors from inferred names and explaining remaining mixed turns. Keep available raw transcription/audio artifacts intact; rerunning diarization may overwrite manual names.
5. Make targeted label edits in bounded batches, check every edit result and stop on failure. Use labels such as `**Name (inferred; Speaker 0)**` and `**Uncertain / mixed speaker (Speaker 1)**` so attribution and original cluster remain visible together. Do not interpret the diarizer's speaker count as the participant count: an extra cluster dominated by fragments and overlapping exchanges may mix existing participants. For programmatic batches, assert each result's success before continuing and print success/count summaries, not truncated result strings or full transcript diffs; truncated strings can hide errors while full diffs flood context.
6. Refresh the same Docs path after edits so the user sees the changed artifact rather than a stale shelf copy. Report the mapping and residual uncertainty concisely. A named transcript is not proof that all within-turn diarization errors are fixed.
