# 0010 Claude `continued-in` 체인을 따라가고 백그라운드 인프라 프로세스는 세지 않는다

- 날짜: 2026-12-12
- 상태: 채택

## 맥락

Claude Code가 대화를 백그라운드 세션으로 넘기면 옛 jsonl 끝에 `continued-in` 기록을 남기고 새 ID 파일에 쓴다. pane 프로세스와 pid.json은 옛 ID 그대로라 marmonitor는 멈춘 대화를 계속 보여 줬다. `claude daemon run`·`bg-pty-host`가 Unmatched 행으로 보였다.

## 결정

- jsonl 마지막 기록이 `continued-in`이면 `continuedInSessionId`를 따라가 pane을 새 세션에 연결한다.
- daemon·bg-pty-host·bg-spare는 세션이 아닌 인프라로 본다. pid.json이 없는 프로세스는 argv `--session-id`로 연결한다.
- 백그라운드 세션 프로세스는 이어받은 pane 행의 worker로 접고, pane이 없으면 단독 행으로 둔다.

## 대안

- pid.json만 믿음: 넘어간 대화를 놓쳐 버렸다.

## 관련

PR #87, MJ-MAR-0004
