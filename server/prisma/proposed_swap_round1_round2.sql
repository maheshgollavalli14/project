-- ============================================================================
-- PROPOSED PRODUCTION MIGRATION (FOR REVIEW ONLY - DO NOT EXECUTE UNAPPROVED)
-- Purpose: Non-destructively swap ContestRound positions 1 and 2
--   Before:
--     roundNumber = 1  -> OPTIMIZATION       (Algorithmic Optimization Arena)
--     roundNumber = 2  -> DEBUGGING_JUMBLED  (Jumbled Code & Debugging Arena)
--     roundNumber = 3  -> FINAL_CODING       (Grand Competitive Final - UNCHANGED)
--   After:
--     roundNumber = 1  -> DEBUGGING_JUMBLED  (Jumbled Code & Debugging Arena)
--     roundNumber = 2  -> OPTIMIZATION       (Algorithmic Optimization Arena)
--     roundNumber = 3  -> FINAL_CODING       (Grand Competitive Final - UNCHANGED)
--
-- SAFETY GUARANTEES:
--   - Uses a single atomic transaction (BEGIN ... COMMIT).
--   - NO DROP, NO TRUNCATE, NO DELETE, NO schema alterations.
--   - Preserves ALL ContestRound.id UUIDs, Question.id UUIDs, Submission rows,
--     Score rows, ParticipantRoundProgress rows, Violation rows, SavedCode,
--     QuestionLanguageDraft, and QuestionHintUsage records.
--   - Leaves Round 3 completely untouched.
--   - Only swaps rows for contests where roundNumber=1 is OPTIMIZATION and
--     roundNumber=2 is DEBUGGING_JUMBLED (idempotent guard).
-- ============================================================================

-- 1. READ-ONLY INSPECTION QUERY (Run FIRST to verify current production state)
SELECT
  cr."contestId",
  c."title" AS contest_title,
  cr."id" AS round_id,
  cr."roundNumber",
  cr."type",
  cr."title",
  cr."status",
  (SELECT COUNT(*) FROM "Question" q WHERE q."roundId" = cr."id") AS question_count,
  (SELECT COUNT(*) FROM "Submission" s WHERE s."roundId" = cr."id") AS submission_count,
  (SELECT COUNT(*) FROM "Score" sc WHERE sc."roundId" = cr."id") AS score_count,
  (SELECT COUNT(*) FROM "ParticipantRoundProgress" pr WHERE pr."roundId" = cr."id") AS progress_count
FROM "ContestRound" cr
JOIN "Contest" c ON c."id" = cr."contestId"
ORDER BY cr."contestId", cr."roundNumber";

-- 2. PROPOSED ATOMIC SWAP (Execute ONLY after inspecting query #1 and approving)
/*
BEGIN;

-- Identify contests that currently have R1=OPTIMIZATION and R2=DEBUGGING_JUMBLED
WITH target_contests AS (
  SELECT r1."contestId"
  FROM "ContestRound" r1
  JOIN "ContestRound" r2
    ON r1."contestId" = r2."contestId"
   AND r1."roundNumber" = 1
   AND r2."roundNumber" = 2
  WHERE r1."type" = 'OPTIMIZATION'
    AND r2."type" = 'DEBUGGING_JUMBLED'
)
-- Step A: Temporarily park old Round 1 (OPTIMIZATION) at roundNumber = -1
--         to satisfy @@unique([contestId, roundNumber])
UPDATE "ContestRound"
SET "roundNumber" = -1,
    "updatedAt" = NOW()
WHERE "contestId" IN (SELECT "contestId" FROM target_contests)
  AND "roundNumber" = 1
  AND "type" = 'OPTIMIZATION';

-- Step B: Move old Round 2 (DEBUGGING_JUMBLED) -> Round 1
UPDATE "ContestRound"
SET "roundNumber" = 1,
    "title" = 'Round 1: Jumbled Code & Debugging Arena',
    "updatedAt" = NOW()
WHERE "roundNumber" = 2
  AND "type" = 'DEBUGGING_JUMBLED'
  AND EXISTS (
    SELECT 1 FROM "ContestRound" parked
    WHERE parked."contestId" = "ContestRound"."contestId"
      AND parked."roundNumber" = -1
      AND parked."type" = 'OPTIMIZATION'
  );

-- Step C: Move parked old Round 1 (OPTIMIZATION) -> Round 2
UPDATE "ContestRound"
SET "roundNumber" = 2,
    "title" = 'Round 2: Algorithmic Optimization Arena',
    "updatedAt" = NOW()
WHERE "roundNumber" = -1
  AND "type" = 'OPTIMIZATION';

-- Verify post-swap state BEFORE committing
SELECT
  cr."contestId",
  cr."id" AS round_id,
  cr."roundNumber",
  cr."type",
  cr."title",
  cr."status",
  (SELECT COUNT(*) FROM "Question" q WHERE q."roundId" = cr."id") AS question_count,
  (SELECT COUNT(*) FROM "Submission" s WHERE s."roundId" = cr."id") AS submission_count,
  (SELECT COUNT(*) FROM "Score" sc WHERE sc."roundId" = cr."id") AS score_count
FROM "ContestRound" cr
ORDER BY cr."contestId", cr."roundNumber";

COMMIT;
*/
