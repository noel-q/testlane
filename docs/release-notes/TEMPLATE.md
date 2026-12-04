> Draft, under Noel's review (WI-153, release notes for every build). Agreed copy replaces this line.

# Testlane <version>: <the two or three headline outcomes, in plain words>

Released <date> · Build <version>+<short sha> (shown in the avatar menu)

## Summary
<Up to three sentences: what this build does for testers and users, and anything they must do differently.>

## All changes
- New: [<change heading>](#bkmrk-<anchor>)
- Fixed: [<change heading>](#bkmrk-<anchor>)
- Changed: [<change heading>](#bkmrk-<anchor>)

## New
### <change heading>
<One or two sentences: what it is and who it helps.> (<ID>, <title>)

| Before | After |
| --- | --- |
| <screenshot, or one line on what happened> | <screenshot, or one line on what happens now> |

## Fixed
### <change heading>
<One sentence: what went wrong, and when you would have seen it.> (<ID>, <title>)

| Before | After |
| --- | --- |
| … | … |

## Changed
### <change heading>
<One sentence on the change and why.> (<ID>, <title>)

| Before | After |
| --- | --- |
| … | … |

## Known issues
- <What you may hit, and how to get round it> (<ID>, <title>)

## Confirmation checklist
Steps anyone can follow on Dev to see each change for themselves.
- [ ] <Where to go> → <what to do> → <what you should see> ([<change heading>](#bkmrk-<anchor>))
- Covered by QA, nothing to check by hand: <change headings, linked>

<!-- Rules (WI-153 draft, under review in the Claude Doc):
New = you couldn't do it before; Fixed = it was broken; Changed = it works differently on purpose. "None in this build" rather than drop a section.
Every ID with its title. Screenshots from ~/Documents/Testlane-QA/<branch>/ when the change is on screen; two short lines when it isn't.
No people's names ("the migration tool", not whose tool it is), branch names, file paths, MR or migration numbers, or code.
Change headings: plain words, no punctuation, first 20 characters unique on the page; the anchor is bkmrk- plus those 20 characters, lower case, spaces as hyphens (Case IDs stay visible in deep folders -> #bkmrk-case-ids-stay-visibl). "Dev", never "production". -->
