## Transcript rendering of hand-overs

The duplex server sends a `live_ask` request after an optional call digest. For verification it appends `The voice model has already answered the person: "<voiced answer>"` and instructions. Its reply contains an independent answer followed by `CONFIRMED` or a correction beginning with `Actually,` or `Not quite,`.

The iPhone client parses the last nonempty line leniently, ignoring case, surrounding whitespace and trailing punctuation on confirmations. It folds the reply into the check and marks the matching earlier voice line, falling back to the nearest earlier voice line. Unknown verdicts leave the reply intact without a mark. Other requests appear as delegations with a separate answer bubble.
