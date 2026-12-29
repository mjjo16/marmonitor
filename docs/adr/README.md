# 결정 기록 (ADR)

이 레포에서 이미 내린 결정과 이유를 남긴다. 쓰는 기준은 [writing-docs](../guide/writing-docs.md#adr).

## 형식

파일 `NNNN-<영문-제목>.md`, 10~20줄.

```markdown
# NNNN 제목(결정을 한 문장으로)

- 날짜: YYYY-MM-DD
- 상태: 채택 | 대체됨(NNNN)

## 맥락
## 결정
## 대안      버린 것과 이유
## 관련      PR·이슈 번호, 릴리스 버전, 작업 ID
```

작업 ID(`MJ-MAR-NNNN` 등)는 레포 밖 개인 작업 기록의 번호다. 2026-11 이전 결정은 작업 ID 없이 릴리스 버전·문서를 근거로 단다.

## 목록

| 번호 | 결정 | 상태 | 날짜 |
|---|---|---|---|
| [0001](0001-passive-local-observer.md) | OS 프로세스와 에이전트 로컬 파일만 읽는 패시브 옵저버로 만든다 | 채택 | 2026-03-24 |
| [0002](0002-daemon-snapshot-two-tier-scan.md) | 데몬 하나가 스캔하고 CLI는 스냅샷만 읽는다 | 채택 | 2026-04-01 |
| [0003](0003-fail-safe-fail-open.md) | 외부 호출 실패는 삼키고, guard는 fail-open으로 둔다 | 채택 | 미확인 |
| [0004](0004-kill-explicit-pids-only.md) | 프로세스 종료는 명시한 PID만 한다 | 채택 | 2026-11-11 |
| [0005](0005-dev-main-release-flow.md) | 작업은 dev로 모으고, dev → main 릴리스 PR이 npm에 publish한다 | 채택 | 2026-04-01 |
| [0006](0006-count-cli-processes-only.md) | 세션은 CLI 실행 프로세스 단위로 세고 보조 프로세스는 세지 않는다 | 채택 | 2026-11-08 |
| [0007](0007-codex-binding-declared-first.md) | Codex 연결은 프로세스가 밝힌 대화 ID를 추측보다 앞세운다 | 채택(2026-11-28 보완) | 2026-11-08 |
| [0008](0008-verified-pane-ownership.md) | tmux pane 연결·jump·화면 읽기는 PID·TTY 소유가 확인될 때만 한다 | 채택 | 2026-11-28 |
| [0009](0009-same-path-label-auto.md) | 같은 경로 세션 이름은 겹칠 때만 tmux 위치를 붙인다 | 채택 | 2026-11-11 |
| [0010](0010-follow-claude-continued-in.md) | Claude `continued-in` 체인을 따라가고 백그라운드 인프라 프로세스는 세지 않는다 | 채택 | 2026-12-12 |
| [0011](0011-claude-background-close-candidates.md) | 끝난 Claude 백그라운드 작업은 종료 후보로 표시만 한다 | 채택 | 2026-12-15 |
| [0012](0012-codex-thread-switch-single-cli.md) | Codex CLI 내부 대화 전환은 같은 폴더 단독 CLI일 때만 따라간다 | 채택 | 2026-12-17 |
| [0013](0013-status-json-snapshot-health.md) | 스냅샷 상태를 명시하고, `status --json` 변경은 marmobile을 먼저 확인한다 | 채택(2026-12-29 보완) | 2026-11-28 |
| [0014](0014-dev-checkout-isolation.md) | 개발 checkout·테스트는 설치된 데몬과 사용자 tmux 설정을 건드리지 않는다 | 채택(2026-12-15 보완) | 2026-11-05 |
