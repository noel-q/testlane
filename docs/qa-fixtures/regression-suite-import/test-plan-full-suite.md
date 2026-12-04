# Test plan: Regression Suite — Full (402 cases)

**Prerequisite:** all 25 CSVs in this folder imported into a dedicated project (recommended key
`REGRESSION`), per `README.md`.

## Setup

Testlane's Test Plans support a dynamic condition query as well as a static case list (per
`docs/_authoritative/FRONTEND_CONTRACTS.md` and the `filtering`/Epic 11 work — the same
`ConditionBuilder` used on Test Cases, in single-AND-group mode). The simplest reliable way to build a
plan that always covers every imported case, with no risk of an "empty condition" edge case, is a
single condition that every row in this batch — and only this batch, if the project is dedicated to
it — satisfies:

1. **Test Plans → New plan.**
2. **Name:** `Regression Suite — Full (402 cases)`.
3. **Condition:** `Type` **equals** `Regression`. Every imported case has `Type = Regression` (see
   `README.md`), and if this project holds nothing else, this condition alone matches all 402.
4. Save, then check the plan's case count reads **402**. If it doesn't (e.g. you later add a
   non-regression case to the same project), tighten the condition — e.g. add
   `Tags contains regression-suite-2026-09-05` as a second AND condition, which every row in this
   batch also carries uniquely.
5. Spawn a run from the plan when ready to execute or to record the 2026-09-05/06 results (see
   `README.md`'s "Filling in results" section for how to use `results-reference.csv` against that run).

## Why a dynamic query, not a static 402-case list

A static list would need to be built and maintained by hand (adding all 402 cases one by one, or via
whatever bulk-add-to-plan mechanism the Plans UI offers) and would silently go stale if any case is
later archived, renamed, or added. A condition-based plan stays accurate automatically as long as the
condition still uniquely identifies this batch — the standard pattern already used by every other
condition-driven plan in Testlane (see `GAP-01`/`FLT-` in `work-items-master-2026-08-27.md`).
