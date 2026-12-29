# marmonitor 작업 규칙 (사람·AI 공통)

로컬 AI 코딩 CLI(Claude Code·Codex·Gemini)의 세션·토큰·phase·tmux 위치를 밖에서 관찰하는 npm 패키지. Node 18+, TypeScript ESM. 데몬 하나가 스캔해 스냅샷을 쓰고 CLI·statusline은 스냅샷만 읽는다. 이 파일은 지도다. 자세한 것은 아래 표의 문서를 읽는다.

## 공통 규칙

- `dev`·`main`에 직접 push하지 않는다. 브랜치 → PR(base `dev`) → merge commit. `main`에 들어가면 npm publish가 돈다([ADR 0005](docs/adr/0005-dev-main-release-flow.md), [release](docs/guide/release.md)).
- PR 제목은 템플릿의 `[TYPE] 설명`(영어), 커밋은 `<type>: <설명>`(`feat`·`fix`·`docs`·`test`·`refactor`·`perf`·`chore`, 한국어·영어 모두 가능). 본문은 PR 템플릿을 채운다.
- PR 전 `npm run build && npm run lint && npm test`. 개발 checkout은 `npm ci --ignore-scripts`로 설치한다. postinstall이 실행 중인 데몬을 재시작하기 때문이다([ADR 0014](docs/adr/0014-dev-checkout-isolation.md), [testing](docs/guide/testing.md)).
- 외부 호출(`ps`·`lsof`·`tmux`·파일)은 실패해도 데몬이 죽지 않게 감싼다. 네트워크 연결·에이전트 계측·에이전트 파일 쓰기는 하지 않는다([ADR 0001](docs/adr/0001-passive-local-observer.md)·[0003](docs/adr/0003-fail-safe-fail-open.md)).
- 데몬 사이클에 일을 더하면 light(2초)·heavy(30초) 중 어디인지 먼저 정한다. JSONL·SQLite 읽기는 heavy다([ADR 0002](docs/adr/0002-daemon-snapshot-two-tier-scan.md)).
- `status --json` 필드를 지우거나 뜻을 바꾸기 전에 소비자(marmobile)를 확인한다([ADR 0013](docs/adr/0013-status-json-snapshot-health.md)).
- 비밀값, 작업 상태·일지, 장비별 경로·계정, 개인정보는 레포에 넣지 않는다([writing-docs](docs/guide/writing-docs.md)).
- 정책을 정했으면 `docs/adr/`에 한 건, 규칙·작업 방법이 바뀌었으면 이 파일이나 `docs/guide/`를 같은 PR에서 고친다.

## 작업별 참조

| 작업 | 읽을 문서 |
|---|---|
| 처음 파악 | [README](README.md) → [structure](docs/guide/structure.md) → [ADR 목록](docs/adr/README.md) |
| 빌드·명령·새 에이전트 추가 | [development](docs/guide/development.md) |
| 테스트·실제 세션 확인 | [testing](docs/guide/testing.md) |
| 프로세스 ↔ 대화 파일 연결, 세션 집계 | [session-binding](docs/guide/session-binding.md) |
| tmux pane 연결·label·statusline | [tmux](docs/guide/tmux.md) |
| 릴리스·npm publish | [release](docs/guide/release.md) |
| 문서 쓰기·결정 기록 | [writing-docs](docs/guide/writing-docs.md), [docs/adr](docs/adr/README.md) |

공개 문서(영어)는 [ARCHITECTURE](ARCHITECTURE.md), [CONTRIBUTING](CONTRIBUTING.md), [SECURITY](SECURITY.md), [CHANGELOG](CHANGELOG.md)다.

## 개인 규칙 파일

장비·사람별 규칙은 `AGENTS.local.md`(Claude는 `CLAUDE.local.md`)에 둔다. 둘 다 `.gitignore`에 있어 커밋되지 않는다. `CLAUDE.md`·`GEMINI.md`는 이 파일을 가져오기만 한다.

## 충돌 순서

사용자 지시 > `AGENTS.local.md` > 이 파일 > `docs/guide/` > `README.md`·`CONTRIBUTING.md`. ADR은 결정의 근거이고, 규칙과 다르면 규칙을 고치거나 새 ADR을 쓴다.
