# 0011 끝난 Claude 백그라운드 작업은 종료 후보로 표시만 한다

- 날짜: 2026-12-15
- 상태: 채택

## 맥락

백그라운드 세션은 일이 끝나도 프로세스가 남는다. 프로세스·jsonl에는 끝났다는 표시가 없어 끝난 세션이 몇 주씩 목록에 남았다.

## 결정

- `~/.claude/jobs/<sessionId 앞 8자>/state.json`의 state·detail·inFlight를 읽어 `status --json` `background`와 `status` 표에 보인다.
- done이고 대기 작업이 없으며 `status.backgroundStaleAfterHours`(기본 24, 0이면 끔)보다 오래 조용하면 종료 후보로 표시한다.
- 자동으로 종료하지 않는다([0004](0004-kill-explicit-pids-only.md)).
- 파일은 공개 인터페이스가 아니라 모든 필드를 선택으로 보고, 모르는 값이면 세션을 그대로 둔다.

## 대안

- 자동 종료: 사용자가 이어 쓸 세션을 죽일 수 있어 버렸다.

## 관련

PR #88(로컬 #115), MJ-MAR-0004
