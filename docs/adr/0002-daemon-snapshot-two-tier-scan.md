# 0002 데몬 하나가 스캔하고 CLI는 스냅샷만 읽는다

- 날짜: 2026-04-01
- 상태: 채택

## 맥락

statusline은 수 초마다 불리고, 매번 프로세스와 JSONL·SQLite를 새로 읽으면 느리고 결과가 호출마다 달라진다.

## 결정

- `marmonitor start`가 띄운 데몬 하나가 스캔해 `$TMPDIR/marmonitor/daemon-snapshot.json`에 쓴다. CLI·statusline은 이 스냅샷만 읽는다(약 1ms).
- 스캔은 두 단계: light(기본 2초, 프로세스·자원·캐시)와 heavy(30초, JSONL·SQLite 파싱). cold 세션은 heavy를 건너뛰고 mtime만 본다.
- 일회성 스캔은 데몬·`debug-phase`·`clean`에만 남긴다.

## 대안

- 호출마다 스캔(0.1.x 방식): 느리고 일관성이 없어 버렸다(Breaking change).

## 관련

v0.2.0 CHANGELOG, `ARCHITECTURE.md`
