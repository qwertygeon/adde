_[English](CONTRIBUTING.md) | 한국어_

# 기여 가이드

ADDE 에 기여해 주셔서 감사합니다. 이 문서는 개발 환경 구성부터 PR 까지의 흐름을 설명합니다.

## 목차

- [사전 준비](#사전-준비)
- [개발 환경 구성](#개발-환경-구성)
- [검증 (커밋 전 필수)](#검증-커밋-전-필수)
- [코드 스타일](#코드-스타일)
- [브랜치·PR 흐름](#브랜치pr-흐름)
- [이슈·보안](#이슈보안)

## 사전 준비

- Node.js >= 22
- [pnpm](https://pnpm.io) (저장소는 pnpm 을 사용합니다 — `packageManager` 핀 참조)

## 개발 환경 구성

```bash
pnpm install          # 의존성 설치
pnpm build            # 타입스크립트 빌드
pnpm dev <command>    # 로컬 실행(tsx, 예: pnpm dev --version)
```

### Notion·Orca 오프라인 예제

의존성이 설치된 저장소 루트에서 다음 명령을 실행합니다.

```bash
pnpm exec tsx scripts/notion-orca-pilot.ts
```

Notion 제출함과 Orca 워커를 한 프로세스의 메모리 대역으로 실행하므로 토큰 없이 결과를 볼 수 있습니다.
같은 페이지의 제출 두 건이 업무 하나로 연결되고, 결과 블록에는 안내서 4행의 `demo show`를 도움말 2행의 `demo list`로 바꾸라는 제안이 표시됩니다.
표시된 실행 ID는 시연용입니다. 예제 입력은 [안내서](examples/notion-orca/안내서.md)와 [저장된 도움말](examples/notion-orca/help.txt)입니다.

### Notion 제출함 한 번 읽기

전용 Notion 연결에 두 시험 데이터베이스의 `Read content` 권한을 부여합니다. 비공개 편집기에서 프로젝트의
`~/.config/adde/projects/<이름>/.env`(또는 `$ADDE_HOME/projects/<이름>/.env`)에 `NOTION_TOKEN`,
`NOTION_INBOX_DATA_SOURCE_ID`, `NOTION_WORK_DATA_SOURCE_ID`를 입력합니다. 두 ID는 각각 제출함과 작업의
**자료원(data source) ID**입니다. 파일 소유자는 본인 계정, 권한은 `0600`이어야 합니다. 토큰은 이 파일에만 둡니다.

제출함에서 `종류`(선택)가 `실행 요청`이고 `처리 상태`(선택 또는 상태)가 `제출됨`인 행을 조회합니다.
`작업` 관계는 작업 자료원의 페이지 하나를 가리켜야 합니다. 그 페이지에는 제목2 `목표`, `범위와 제약`,
`완료 기준` 아래에 문단을 작성합니다.
저장소 루트에서 `pilot-demo`를 준비한 프로젝트 이름으로 바꿔 실행합니다.

```bash
pnpm exec tsx scripts/notion-read.ts --project pilot-demo
```

읽기 전용 명령은 제출된 실행 요청, 본문 완독, 본문 보류, 작성자를 관측한 제출, 사용자 확인 대기 건수만 출력합니다.
본문을 완독한 제출도 사용자 확인 대기에 포함됩니다. 조회가 미완료면 고정 안내와 종료 코드 1을 반환합니다.
오프라인 시험은 `pnpm exec vitest run test/pilot/notion-read.test.ts`로 실행합니다.

### 파일럿 제출의 확인 댓글 기다리기

Mac에서 준비된 `notion-orca-pilot` 프로젝트의 시험 제출 한 건을 확인할 때 실행합니다.

```bash
pnpm exec tsx scripts/notion-trial-watch.ts --project notion-orca-pilot --watch
```

시작 즉시 한 번 읽고, 확인 댓글을 기다리는 동안에는 직전 조회가 끝난 뒤 30초 후 다시 읽습니다. 같은 제출의 확인 댓글과 지시가 일치하면 `ready`를 출력하고 종료합니다. 충돌이나 조회 오류도 출력을 남기고 종료합니다. `Ctrl-C`로 대기를 끝낼 수 있습니다. 이 명령의 역할은 댓글 확인까지입니다.

단발 조회, `--watch`, 질문 모드에서 `held / confirmation-text-mismatch`는 허용 사용자가 지정한 실행 요청에 남긴 새 댓글의 문구가 다르다는 뜻입니다. 그 행에 `이 제출의 두 파일 비교 실행을 확인합니다.`를 새 댓글로 남기세요. `mismatchCount`는 이번 조회에서 확인한 서로 다른 문구 불일치 댓글 수입니다. 대기 중인 두 모드는 30초마다 조회해 상태나 개수가 바뀌면 UTC 관측 시각(`observedAt`)과 함께 표시합니다. 같은 문구로 두 번째 댓글을 남기면 개수가 1에서 2로 바뀝니다.

### 확인한 예제 한 건 실행

Mac에서 Orca와 Codex에 로그인하고 전용 시험 제출을 연결한 뒤 사용합니다. 프로젝트 설정 폴더에 소유자 전용 파일 `pilot-trial-workspace.json`(권한 `0600`)을 준비합니다. 내용은 전용 폴더의 절대 경로를 나타내는 JSON 문자열입니다. 이 폴더는 권한 `0500`이며 저장소의 `examples/notion-orca`와 내용이 같은 `안내서.md`와 `help.txt` 두 파일(각각 `0400`)만 담습니다.

```sh
pnpm exec tsx scripts/notion-trial-run.ts --project notion-orca-pilot
```

ADDE가 확인 댓글·지시·결과 문단을 확인한 뒤 제한된 Orca 워커에 배정합니다. 같은 시도의 완료 보고에 나온 명령과 줄 번호를 두 파일에 대조하고, 원래 결과 문단에서 보고서를 다시 읽으면 `published`를 출력합니다. 프로젝트의 `live-trial` 폴더에 최초 시도와 접수 상태가 보존됩니다. 같은 명령을 다시 실행하면 그 시도를 조회합니다. 로컬 Codex의 완료 기록을 읽는 이 파일럿은 실행 계정의 기록 형식에 의존합니다.

새 배정은 `feature/notion-orca-read`의 임시 하위 Git 워크트리에서 실행합니다. Codex가 읽는 파일은 위에서 지정한 두 파일입니다. 게시를 확인하면 ADDE는 워커 터미널을 닫고 사용이 끝난 워크트리와 로컬 시험 브랜치를 회수합니다. 다른 사용자가 쓰고 있거나 보존할 변경이 있으면 `{"status":"published","cleanup":"pending"}`을 표시합니다. 정리 조건을 충족한 뒤 같은 명령을 실행하면 게시 영수증을 확인하고 정리를 이어갑니다.

이전 판이 `terminal-create`에서 멈췄다면 먼저 원 전경 컨트롤러가 종료됐는지 확인합니다. 해당 시도의 `live-trial` 또는 `live-scope-trial` 폴더에 소유자 전용 `before-dispatch-recovery.json`(권한 `0600`)을 둡니다. `dispatchKey`에는 같은 폴더의 `trial.sqlite`에서 `notion_trial.attempt`에 저장한 `dispatchKey`를, `providerAccount`에는 원 컨트롤러가 사용한 Codex 계정 폴더의 실제 절대 경로를 넣습니다. 원 명령의 질문 모드 선택을 유지한 채 `--check-before-dispatch`를 붙이면 원 확인 댓글·하위 워크트리·종료된 시작 셸의 전체 PTY 이력·현재 터미널 및 에이전트 목록·제공자 스레드를 대조합니다. `before-dispatch-verified`를 확인한 뒤 `--recover-before-dispatch`로 바꾸면 같은 근거를 다시 확인하고 원 시도의 첫 워커를 준비합니다. 생성 요청을 이미 예약했고 영수증이 없으면 `terminal-create-uncertain`에서 멈춥니다.

범위 확인을 요청할 때는 작업 페이지의 `열린 질문` 제목 2 아래에 빈 문단 하나를 둡니다. ADDE는 검증한 첫 질문과 버전, 원래 워커를 시험 DB에 저장합니다. 해당 문단에서 게시한 질문을 다시 읽으면 `{"status":"question-open"}`을 출력합니다. 워커와 워크트리를 유지합니다. 질문 게시 여부가 불확실하면 같은 명령으로 원래 문단을 다시 확인합니다.

첫 휴대폰 답변 예제는 같은 작업 페이지에 연결된 `답변 제출`·`제출됨` 행을 읽습니다. 텍스트 속성 `답변 사본`에는 `한국어 예시만`, `대상 질문 키`에는 열린 질문의 키, 숫자 속성 `대상 질문 버전`에는 `1`을 넣습니다. 허용 사용자가 직접 제출한 행은 최초 사본을 유지합니다. 자동화가 만든 행은 허용 사용자가 마지막 편집 뒤 그 답변 행의 페이지 댓글에 `한국어 예시만`을 직접 남깁니다. 같은 명령을 다시 실행하면 검증한 사본을 저장합니다. 새 답변의 상태는 `{"status":"answer-not-delivered"}`입니다. 실제 발신에는 열린 질문에 답을 한 번만 수락할 수 있는 호스트가 필요합니다.

발신이 이미 예약됐고 응답이 유실됐다면 같은 명령을 다시 실행합니다. CLI는 원래 배정과 터미널 인스턴스를 확인한 뒤 그 워커의 로컬 스레드를 읽습니다. 질문 바로 다음 턴의 사용자 입력에서 저장한 전달 ID·질문 키·버전·답변 사본이 모두 일치해야 전달을 확정합니다. 근거가 부족하면 `answer-delivery-pending`으로 기다리고, 다른 입력이나 갈라진 이력이 확인되면 보류합니다. 복구는 기존 워커에서 이어집니다.

답변 전달이 별도 조회로 확인되면 같은 명령이 원래 워커의 바로 다음 완료 턴을 읽습니다. 전달 ID와 한국어 예시로 한정한 범위, 두 파일의 줄 번호와 명령을 대조합니다. 로컬 시험에서 결과는 `안내서.md` 4행의 `demo show`를 `help.txt` 2행의 `demo list`로 고치자고 제안합니다. 원래 결과 문단에서 이 본문을 확인하면 `{"status":"published"}`를 표시합니다. 게시 응답이 유실되면 같은 명령으로 그 문단을 다시 조회합니다. 이미 다른 글이 있으면 보존합니다.

### 열린 질문에 휴대폰으로 답하기

별도 작업 페이지에 `열린 질문`과 `결과` 제목 2를 두고 각각 빈 문단 하나를 준비합니다. 그 페이지의 새 `실행 요청` 행을 만들고 프로젝트 설정 폴더에 `pilot-scope-binding.json`과 `pilot-scope-workspace.json`을 놓습니다(각각 `0600`). 첫 파일은 기존 시험과 같은 형식으로 새 제출의 `submissionId`, `pageId`, `authorizedUserId`, `instruction`과 `confirmationNotBefore`를 담습니다. 두 번째는 두 예제 파일을 둔 별도 폴더의 절대 경로를 담은 JSON 문자열입니다. 폴더와 파일의 권한은 위 예제와 같습니다.

```sh
pnpm exec tsx scripts/notion-trial-watch.ts --project notion-orca-pilot --scope-tool
```

이 조회는 지정한 제출과 연결된 작업 페이지의 준비 상태를 한 번 확인합니다. 같은 제출함에 이전 실행 요청을 보관해도 됩니다. 운영자가 허용 사용자 명의로 답변 행을 미리 채웠다면, 배정 전에 해당 `pilot-scope-binding.json`에 `"answerConfirmation": "direct-comment"`를 추가합니다. 이미 실행 확인을 기다리는 시도도 같은 ID로 이어집니다. 질문이 게시되고 답변 행 편집을 마치면 허용 사용자가 **그 답변 행의 페이지 댓글**에 `한국어 예시만`을 한 번 직접 남깁니다. 댓글의 생성 시각은 질문 문단과 답변 행의 마지막 편집 시각보다 늦어야 합니다. 결과 재조회 때도 같은 행·댓글과 원 워커의 질문을 확인하므로 해당 댓글을 유지합니다.

```sh
pnpm exec tsx scripts/notion-trial-run.ts --project notion-orca-pilot --scope-tool
```

실기용 Mac에서 실행하면 ADDE가 먼저 그 제출의 실행 확인 댓글을 기다립니다. `held / confirmation-required`가 보이면 허용 사용자가 휴대폰에서 실행 요청 행에 `이 제출의 두 파일 비교 실행을 확인합니다.`라고 댓글을 남깁니다. 30초 간격으로 확인하며 댓글을 검증한 뒤 이 시도의 제한 프로필에 `ask_trial_scope` 하나를 열고 두 파일을 검토할 워커를 시작합니다. 상태는 `live-scope-trial/trial.sqlite`에 저장합니다. `question-open`이 보이면 같은 작업의 `답변 제출` 행에 위 형식대로 답변 사본·질문 키·버전을 제출합니다. 폼을 준비하는 운영자는 DB의 `notion_trial_question.record`에서 게시 확인된 행(`observed=1`)의 `key`와 `version`을 확인할 수 있습니다. 전경 명령을 열어 두면 최대 55분 동안 답을 확인합니다. 중단됐을 때는 같은 명령으로 원 호출을 다시 조회합니다. `answer-delivery-pending`은 수신 확인 대기입니다. 원 제공자 기록에서 도구 수신과 같은 턴의 최종 보고를 대조하고 기존 결과 문단의 게시를 확인하면 `published`를 표시합니다.

기존 질문 시험을 보존하고 별도 시험 한 건을 진행하려면 프로젝트 설정 폴더의 `scope-trials/phone-02/`(권한 `0700`)에 새 `pilot-scope-binding.json`과 `pilot-scope-workspace.json`을 각각 `0600`으로 둡니다. 새 작업 페이지·실행 요청·확인 시작 시각과 별도로 복사한 두 파일 폴더를 지정합니다. 두 시험은 프로젝트의 `.env` 하나를 사용합니다.

```sh
pnpm exec tsx scripts/notion-trial-watch.ts --project notion-orca-pilot --scope-tool --trial phone-02
pnpm exec tsx scripts/notion-trial-run.ts --project notion-orca-pilot --scope-tool --trial phone-02
```

첫 명령은 새 제출의 확인 상태를 읽습니다. 두 번째 명령은 새 제출에 직접 남긴 실행 확인 댓글을 검증하고 `scope-trials/phone-02/run/trial.sqlite`에 시도를 기록합니다. 재시작에도 같은 `--trial phone-02`를 사용합니다.

결과에 새 요청을 덧붙이려면 같은 작업에 `추가 지시`·`제출됨` 행을 만듭니다. `지시 사본`과 `대상 결과 문단`은 텍스트이고 문단 값은 원 결과 블록 ID입니다. `대상 결과 버전`과 `대상 지시 버전`은 이 예제에서 숫자 `1`입니다. 자동화가 만든 행은 허용 사용자가 마지막 편집 뒤 그 행에 지시 사본과 동일한 댓글을 남깁니다.

```sh
pnpm exec tsx scripts/notion-trial-run.ts --project notion-orca-pilot --scope-tool --additional-instructions
```

이 명령은 검증한 추가 지시와 처리 사유를 SQLite에 보관합니다. 기존 기본 시험의 결과를 대상으로 할 때는 `--additional-instructions`만 사용합니다. 설치판에서 원 스레드와 마지막 턴을 조건으로 지시를 한 번 수락할 수 없으면 본문은 Mac에 남고 `cannot-resume-original`과 사유가 표시됩니다. 두 명령의 로컬 검증은 다음과 같이 실행합니다.

```sh
pnpm exec vitest run test/pilot/notion-trial-{scope-mcp,run-command,directive}.test.ts
```

## 검증 (커밋 전 필수)

게이트 전량을 한 명령으로 실행합니다 — CI 도 같은 스크립트를 그대로 돌리므로, 로컬에서 통과하면 CI 에서도 통과합니다:

```bash
pnpm gates
```

개별 게이트를 따로 돌릴 수도 있습니다:

```bash
pnpm typecheck        # 타입 검사
pnpm lint             # ESLint
pnpm format:check     # Prettier 포맷 확인 (수정: pnpm format)
pnpm i18n:check       # en/ko 카탈로그 패리티
pnpm usage:check      # 플래그 선언↔usage 문구 정합
pnpm build            # 타입스크립트 빌드 (테스트보다 먼저 — spawn 테스트가 dist/ 를 실행)
pnpm test             # vitest
```

`pre-push` 훅이 `pnpm gates` 를 실행해 게이트가 하나라도 실패하면 푸시를 막습니다. `pnpm install`
시점에 자동 활성화됩니다(`core.hooksPath` 를 `.githooks/` 로 지정). 의도적으로 넘기려면
`ADDE_SKIP_HOOKS=1 git push` 또는 `git push --no-verify` 를 씁니다.

커버리지 측정(선택):

```bash
pnpm test:coverage    # 커버리지 리포트 생성(coverage/)
```

워크플로 도메인 mutation 검증(선택, 보고 전용 — `pnpm gates`·`pre-push` 훅·CI 에 포함되지 않음):

```bash
pnpm run mutation    # src/workflow/domain 대상 Stryker 실행(리포트: .artifacts/mutation/)
```

전체 실행은 오래 걸리고 CPU·메모리를 많이 씁니다. `stryker.config.json` 이 작업 프로세스 수를 4로 제한합니다(Stryker
기본값은 논리 CPU 가 4개를 넘으면 그 수보다 하나 적음). 한 번만 바꾸려면 `--concurrency <n>` 을 붙입니다.
`vitest.config.ts` 도 테스트 파일 병렬 실행을 작업자 4개로 제한합니다.

## 코드 스타일

- 포맷은 Prettier, 린트는 ESLint 가 강제합니다. 에디터는 `.editorconfig` 를 따릅니다.
- TypeScript strict 모드. 기존 코드의 주석 밀도·네이밍·관용구에 맞춰 작성하세요.
- 사용자 노출 문자열은 `src/core/messages.ts`(CLI 카피)·`src/shared/notify.ts`(차단·예외 알림)에 모읍니다.

## 브랜치·PR 흐름

- 작업 브랜치: `feature/<주제>` 에서 시작합니다.
- PR 대상 브랜치는 **`develop`** 입니다(`main` 직접 PR 아님).
- PR 템플릿의 체크리스트를 채워주세요. 사용자 동작이 바뀌면 `docs/` 와 `CHANGELOG.md` 도 갱신합니다.
- 커밋 메시지는 변경 성격을 앞에 둡니다: `[feat]` / `[fix]` / `[docs]` / `[refactor]` 등.

## 이슈·보안

- 버그·기능 제안: GitHub 이슈 템플릿을 사용하세요.
- **보안 취약점은 공개 이슈로 열지 마세요** — [SECURITY.md](SECURITY.md) 의 비공개 보고 경로를 따르세요.
