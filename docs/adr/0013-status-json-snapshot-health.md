# 0013 스냅샷 상태를 명시하고, `status --json` 변경은 marmobile을 먼저 확인한다

- 날짜: 2026-11-28
- 상태: 채택(2026-12-29 호환 규칙 추가)

## 맥락

스냅샷이 오래됐거나 깨졌을 때 빈 목록처럼 보이면 "세션 0개"와 구분이 안 됐다. 쓰는 도중 읽으면 JSON이 잘리기도 했다. marmobile은 `marmonitor status --json`을 세션 목록 원본으로 읽는다.

## 결정

- 스냅샷 읽기는 `health`(`fresh`·`stale`·`missing`·`unreadable`·`invalid`)를 함께 돌려준다. stale 데이터는 진단용이고, 동작은 `fresh`일 때만 한다.
- 스냅샷 JSON은 임시 파일에 다 쓴 뒤 바꿔 넣는다(원자적 발행).
- 2026-12-29 추가: `status --json` 필드를 지우거나 뜻을 바꾸기 전에 marmobile에서 쓰는지 확인한다. 필드 추가는 확인 없이 한다.

## 대안

- 읽기 실패를 빈 목록으로: 장애와 세션 0개가 같아 보여 버렸다.

## 관련

PR #80, MJ-MAR-0004. marmobile ADR 0010(MJ-MOB-0001). 호환 규칙은 MJ-MAR-0005 사용자 결정
