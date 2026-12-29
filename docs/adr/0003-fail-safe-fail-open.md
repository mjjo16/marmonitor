# 0003 외부 호출 실패는 삼키고, guard는 fail-open으로 둔다

- 날짜: 미확인(0.1.x)
- 상태: 채택

## 맥락

marmonitor는 사용자의 AI 작업 옆에서 계속 돈다. 관찰 도구가 죽거나 AI 도구를 막으면 관찰하는 이점보다 손해가 크다.

## 결정

- `ps`·`lsof`·`tmux`·파일 IO 같은 외부 호출은 모두 try/catch로 감싼다. 캐시·registry 쓰기 실패는 무시한다.
- `guard`(Claude hook 평가)는 오류·잘못된 입력이면 `{"decision":"allow"}`를 돌려준다.
- 측정 실패를 "프로세스 없음"으로 바꾸지 않는다. 자원 측정이 실패해도 감지한 CLI는 남긴다(PR #82).

## 대안

- fail-closed guard: marmonitor 장애가 AI 작업을 멈추게 해 버렸다.

## 관련

`SECURITY.md`, `ARCHITECTURE.md`. 처음 정한 PR은 미확인. PR #82(MJ-MAR-0004)
