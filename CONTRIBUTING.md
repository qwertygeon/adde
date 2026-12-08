_English | [한국어](CONTRIBUTING.ko.md)_

# Contributing

Thanks for contributing to ADDE. This document walks through the flow from setting up a development environment to opening a PR.

## Table of Contents

- [Prerequisites](#prerequisites)
- [Development setup](#development-setup)
- [Verification (required before committing)](#verification-required-before-committing)
- [Code style](#code-style)
- [Branch / PR flow](#branch--pr-flow)
- [Issues / security](#issues--security)

## Prerequisites

- Node.js >= 22
- [pnpm](https://pnpm.io) (the repo uses pnpm — see the `packageManager` pin)

## Development setup

```bash
pnpm install          # install dependencies
pnpm build            # TypeScript build
pnpm dev <command>    # run locally (tsx, e.g. pnpm dev --version)
```

### Offline Notion and Orca example

With the dependencies installed, run this command from the repository root.

```bash
pnpm exec tsx scripts/notion-orca-pilot.ts
```

The example uses an in-memory Notion inbox and Orca worker in a single process and requires no tokens.
It links two submissions from the same page to one work item. The result block proposes changing
`demo show` on line 4 of the guide to `demo list` from line 2 of the saved help. The run identifiers
belong to the simulation. See the [guide](examples/notion-orca/안내서.md) and [saved help](examples/notion-orca/help.txt).

### Read the Notion inbox once

Give a dedicated Notion connection `Read content` access to the two test databases. In a private editor, set
`NOTION_TOKEN`, `NOTION_INBOX_DATA_SOURCE_ID`, and `NOTION_WORK_DATA_SOURCE_ID` in the project's
`~/.config/adde/projects/<name>/.env` (or `$ADDE_HOME/projects/<name>/.env`). Use the two **data source IDs**.
The file must be owned by your account with mode `0600`. Keep the token in that file.

The reader selects inbox rows with `종류` (Select) set to `실행 요청` and `처리 상태` (Select or Status) set to
`제출됨`. The `작업` relation must point to one page in the work data source.
On that page, put paragraphs under the Heading 2 sections `목표`, `범위와 제약`, and `완료 기준`.
From the repository root, substitute your prepared project name for `pilot-demo`.

```bash
pnpm exec tsx scripts/notion-read.ts --project pilot-demo
```

The read-only command counts submitted run requests, complete instructions, requests held during the read,
submissions with an observed author, and submissions awaiting confirmation. Every matching submission awaits
confirmation, including ones with a complete instruction. An incomplete read exits with status 1 and a fixed
diagnostic. To test offline, run
`pnpm exec vitest run test/pilot/notion-read.test.ts`.

### Wait for a pilot submission confirmation

On the Mac configured for the bound `notion-orca-pilot` trial, run:

```bash
pnpm exec tsx scripts/notion-trial-watch.ts --project notion-orca-pilot --watch
```

The command checks immediately. While a confirmation comment is pending, it waits 30 seconds after each completed read before checking again. It reports `ready` and exits when it verifies the comment and instruction on the bound submission. A conflict or read error also ends the command. Press `Ctrl-C` to stop waiting. Its scope ends at confirmation.

In a one-time check, `--watch`, or question mode, `held / confirmation-text-mismatch` means the authorized person posted a fresh direct comment on the execution request with different wording. Post `이 제출의 두 파일 비교 실행을 확인합니다.` as a new comment on that row. `mismatchCount` counts distinct eligible comments with different wording in the current read. Both polling modes check every 30 seconds and report changes in status or count with the UTC observation time in `observedAt`. Posting the same wording in a second comment changes the count from 1 to 2.

### Run one confirmed example

On the Mac configured for the trial submission, sign in to Orca and Codex. In the pilot project configuration directory, provision an owner-only `pilot-trial-workspace.json` file (mode `0600`). Its contents are a JSON string with the absolute canonical path of the dedicated, read-only directory (mode `0500`). It must contain exactly the two files from `examples/notion-orca`, each with mode `0400`.

```sh
pnpm exec tsx scripts/notion-trial-run.ts --project notion-orca-pilot
```

ADDE verifies the confirmation, instruction and result target before assigning an Orca worker. It checks the worker's command names and line numbers against both files, writes the result to the original paragraph, and prints `published` after reading the result back. The project's `live-trial` directory preserves the original attempt for subsequent invocations. This pilot reads the completed turn from the local Codex account's version-specific record format.

New assignments run in a temporary Git worktree under the `feature/notion-orca-read` checkout. Codex starts in the dedicated two-file directory. After verifying publication, ADDE closes the worker terminal and removes the released checkout and its local trial branch. If another session is using the checkout or it contains changes, the command prints `{"status":"published","cleanup":"pending"}`. Running the command again verifies the existing publication receipt and resumes cleanup.

If an older controller stopped at `terminal-create`, first confirm that its process has exited. In that attempt’s `live-trial` or `live-scope-trial` directory, create an owner-only `before-dispatch-recovery.json` (mode `0600`). Copy `dispatchKey` from the `notion_trial.attempt` record in that directory’s `trial.sqlite`. Set `providerAccount` to the canonical path of the Codex account used by the original controller. Add `--check-before-dispatch` to the original command, retaining its scope mode. The check reads the confirmation, child worktree, starter shell’s PTY history, current terminal and agent inventories, and provider threads. After `before-dispatch-verified`, change the flag to `--recover-before-dispatch` to repeat the checks and prepare the first worker for that attempt. An existing create reservation with a missing receipt holds at `terminal-create-uncertain`.

For a trial requesting scope clarification, leave one empty paragraph under the work page’s `열린 질문` heading (Heading 2). ADDE saves the first verified question with its version and original worker in the trial database. It prints `{"status":"question-open"}` after reading the question back. Keep the worker and its checkout available. If question publication is uncertain, rerun the same command to check the original paragraph.

For the first phone-answer example, the submitted `답변 제출` inbox row must link to that work page. Its `답변 사본` and `대상 질문 키` text properties contain `한국어 예시만` and the open question’s key, and `대상 질문 버전` is the number `1`. Use the authorized person’s original, unedited submission. For an automation-created row, that person confirms the copy by commenting `한국어 예시만` directly on the answer row after its last edit. Rerun the command to save the verified copy. A fresh answer stays at `{"status":"answer-not-delivered"}`. Sending an answer to a product worker still requires a host that can accept it once for the open question.

If a send was already reserved and its reply was lost, rerun the same command. The CLI looks up the original assignment and terminal instance, then reads the worker’s local thread. It confirms delivery when the user input in the turn immediately after the question matches the stored delivery ID, question key, version and answer. Missing evidence leaves the reservation at `answer-delivery-pending`. Conflicting inputs or histories put the trial on hold. Recovery uses the existing worker.

Once delivery is independently observed, the same command can collect the original worker’s next completed turn. It checks the delivery ID, the Korean-only scope and both file references. In the local trial, the result identifies `demo show` on line 4 of `안내서.md` and suggests `demo list` from line 2 of `help.txt`. The command prints `{"status":"published"}` after rereading that result in the original paragraph. Rerun after a lost publication reply to check the same paragraph. Existing different text is preserved.

### Answer an open question from a phone

Prepare a separate work page with a single empty paragraph under each of the `열린 질문` and `결과` Heading 2 sections. Create a new `실행 요청` submission linked to that page. In the project configuration directory, create `pilot-scope-binding.json` and `pilot-scope-workspace.json`, both mode `0600`. The binding uses the existing trial format with the new `submissionId`, `pageId`, `authorizedUserId`, `instruction` and `confirmationNotBefore`. The workspace file is a JSON string containing the absolute path to a separate copy of the two-file directory with the permissions described above.

```sh
pnpm exec tsx scripts/notion-trial-watch.ts --project notion-orca-pilot --scope-tool
```

This read-only check verifies the selected submission and its linked work page once. Older requests can stay in the same inbox. If an operator prefills the answer row under the authorized person's account, add `"answerConfirmation": "direct-comment"` to that trial's `pilot-scope-binding.json` before dispatch. An attempt already waiting for execution confirmation keeps its ID. Once the question is published and the answer row is ready, the authorized person posts `한국어 예시만` once as a page comment **on the answer row itself**. Its creation time must be later than the last edit to both the question paragraph and the answer row. Keep the comment in place. Result verification checks the original row and comment against the same worker's question again.

```sh
pnpm exec tsx scripts/notion-trial-run.ts --project notion-orca-pilot --scope-tool
```

On the trial Mac this first waits for confirmation. At `held / confirmation-required`, the authorized person can comment `이 제출의 두 파일 비교 실행을 확인합니다.` directly on the execution submission from their phone. The controller checks every 30 seconds and starts a two-file worker after confirmation. The worker has one MCP tool, `ask_trial_scope`, and the controller records the attempt in `live-scope-trial/trial.sqlite`. When the command prints `question-open`, submit the answer copy, question key and version in a `답변 제출` row for that work page as described above. To prepare the form, the operator can read `key` and `version` from the published question’s `notion_trial_question.record` where `observed=1`. Leave the command running. It checks for an answer for up to 55 minutes. After an interruption, rerun it to inspect the same call. At `answer-delivery-pending` the controller is waiting for evidence of receipt. It prints `published` after verifying the native tool result, the final report from the same turn, and the result paragraph.

To keep the original scoped trial and run one separate trial, create `scope-trials/phone-02/` (mode `0700`) in the project configuration directory. Place a new `pilot-scope-binding.json` and `pilot-scope-workspace.json` there, each mode `0600`. Pin a new work page, execution submission and confirmation start time, and a separate copy of the two-file directory. Both trials use the project's single `.env` file.

```sh
pnpm exec tsx scripts/notion-trial-watch.ts --project notion-orca-pilot --scope-tool --trial phone-02
pnpm exec tsx scripts/notion-trial-run.ts --project notion-orca-pilot --scope-tool --trial phone-02
```

The first command reads the new submission's confirmation status. The second verifies the execution comment directly on that submission and records the attempt in `scope-trials/phone-02/run/trial.sqlite`. Use the same `--trial phone-02` when restarting.

To request more work after publication, submit a separate `추가 지시` row with status `제출됨` linked to the same work page. Set the text properties `지시 사본` to the instruction and `대상 결과 문단` to the original result block ID. The number properties `대상 결과 버전` and `대상 지시 버전` are both `1` in this example. For an automation-created row, the authorized person confirms the instruction by posting its exact text directly on that row after its last edit.

```sh
pnpm exec tsx scripts/notion-trial-run.ts --project notion-orca-pilot --scope-tool --additional-instructions
```

This command saves the verified copy and its disposition in SQLite. Use `--additional-instructions` alone for the default trial’s result. When the installed host cannot conditionally accept one input for the original thread and last turn, the body stays on the Mac and the command reports `cannot-resume-original` with a reason. Exercise both paths locally with the following tests.

```sh
pnpm exec vitest run test/pilot/notion-trial-{scope-mcp,run-command,directive}.test.ts
```

## Verification (required before committing)

Run every gate with one command — CI runs this exact script, so a green run locally means a green run in CI:

```bash
pnpm gates
```

It chains the individual gates, which you can also run on their own:

```bash
pnpm typecheck        # type checking
pnpm lint             # ESLint
pnpm format:check     # Prettier format check (fix with pnpm format)
pnpm i18n:check       # en/ko catalog parity
pnpm usage:check      # flag declarations vs. usage text
pnpm build            # TypeScript build (must precede tests — spawn tests run dist/)
pnpm test             # vitest
```

A `pre-push` hook runs `pnpm gates` and blocks the push if any gate fails. It activates
automatically on `pnpm install` (which points `core.hooksPath` at `.githooks/`). To push past it
deliberately, use `ADDE_SKIP_HOOKS=1 git push` or `git push --no-verify`.

Coverage measurement (optional):

```bash
pnpm test:coverage    # generate a coverage report (coverage/)
```

Mutation testing of the workflow domain (optional, report-only — not part of `pnpm gates`, the
`pre-push` hook, or CI):

```bash
pnpm run mutation    # Stryker over src/workflow/domain (report: .artifacts/mutation/)
```

A full run is slow and CPU/memory-heavy. `stryker.config.json` caps the worker processes at 4 (Stryker's
default is one fewer than the logical CPU count when there are more than four); `--concurrency <n>`
overrides it for one run. `vitest.config.ts` likewise caps test-file parallelism at 4 workers.

## Code style

- Prettier enforces formatting and ESLint enforces linting. Editors follow `.editorconfig`.
- TypeScript strict mode. Match the surrounding code's comment density, naming, and idioms.
- User-facing strings are collected in `src/core/messages.ts` (CLI copy) and `src/shared/notify.ts` (block/exception notices).

## Branch / PR flow

- Start work on a `feature/<topic>` branch.
- PRs target **`develop`** (not a direct PR to `main`).
- Fill in the PR template checklist. When user-facing behavior changes, update `docs/` and `CHANGELOG.md` too.
- Prefix commit messages with the change type: `[feat]` / `[fix]` / `[docs]` / `[refactor]`, etc.

## Issues / security

- Bugs and feature proposals: use the GitHub issue templates.
- **Do not open a public issue for security vulnerabilities** — follow the private reporting path in [SECURITY.md](SECURITY.md).
