## Why

`ctx index --force` embeds every chunk again. YodaMan runs it after each save, so a one-line edit in a project of 26,702 chunks cost 2 hours 20 minutes, of which scanning, splitting and storing were under 2 minutes.

## What Changes

- A forced re-index keeps the stored vector of each chunk whose text is unchanged and embeds the rest.
- The project's row is saved in the same transaction as its chunks, so a failed re-index cannot name a new model against old vectors, which reuse would then trust.

No new option: the result is the same index, sooner.

## Impact

- Specs: `indexing`
- Code: `src/indexer/pipeline.ts`, `src/database/operations.ts`
- YodaMan needs no change.
