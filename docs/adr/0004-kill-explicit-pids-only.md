# 0004 프로세스 종료(`clean --kill`)는 명시한 PID만 한다

- 날짜: 2026-11-11
- 상태: 채택

## 맥락

Unmatched 행은 연결만 안 됐을 뿐 살아 있는 CLI일 수 있다. 한꺼번에 종료하면 진행 중인 AI 작업을 죽인다.

## 결정

- `clean --kill`은 `--pid`로 지정한 PID만 SIGTERM한다. 일괄 종료는 거부한다.
- 종료 전에 그 PID가 AI 에이전트 프로세스인지 다시 확인한다.
- 종료 후보 표시(예: [0011](0011-claude-background-close-candidates.md))는 표시만 하고 종료하지 않는다.

## 대안

- Unmatched 전체 종료: 살아 있는 CLI를 죽일 수 있어 버렸다.

## 관련

커밋 `c5be50f`(PR #78), `SECURITY.md`, MJ-MAR-0002
