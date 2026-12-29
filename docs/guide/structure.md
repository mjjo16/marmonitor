# 구조

결론: 0.2.0부터 데몬 하나가 스캔해 스냅샷을 쓰고, CLI·statusline·외부 소비자는 스냅샷만 읽는다([ADR 0002](../adr/0002-daemon-snapshot-two-tier-scan.md)). 공개용 개요는 [ARCHITECTURE.md](../../ARCHITECTURE.md).

## 흐름

```
bin/daemon.js  ──▶  src/scanner/daemon-entry.ts ─▶ runDaemonLoop()
                       │ light scan (기본 2초)  : ps-list + pidusage + 캐시 enrich
                       │ heavy scan (30초)      : Claude/Codex/Gemini jsonl·sqlite 파싱
                       ├─ $TMPDIR/marmonitor/daemon-snapshot.json (statusline·status 소비)
                       ├─ $TMPDIR/marmonitor/alerts-snapshot.json
                       ├─ ~/.config/marmonitor/session-registry.json
                       ├─ ~/.config/marmonitor/codex-binding-registry.json
                       ├─ ~/.config/marmonitor/activity-log/YYYY-MM-DD.jsonl
                       └─ ~/.config/marmonitor/alerts.log

bin/marmonitor.js ─▶ src/cli.ts ─▶ readDaemonSnapshot() ─▶ src/output/* render
```

## 불변식

- 데몬은 하나. `start`는 ps-list로 중복을 확인한 뒤 fork, `stop`은 SIGTERM → 종료 확인 → SIGKILL.
- 외부 호출은 try/catch, 캐시 쓰기 실패는 무시, guard는 fail-open([ADR 0003](../adr/0003-fail-safe-fail-open.md)).
- 스냅샷 읽기는 `health`(`fresh`·`stale`·`missing`·`unreadable`·`invalid`)를 돌려준다. 동작(jump·종료 등)은 `fresh`일 때만 한다([ADR 0013](../adr/0013-status-json-snapshot-health.md)).
- statusline은 `$TMPDIR/marmonitor/statusline-<format>-<limit>-<width>.txt` TTL 캐시를 쓴다. `tmux-badges`는 active pane PID를 첫 줄에 넣어 active 창이 바뀌면 바로 무효가 된다.

## 코드 지도

| 위치 | 하는 일 |
|---|---|
| `src/cli.ts` | Commander 명령 등록과 모든 하위 명령 동작 |
| `src/scanner/index.ts` | `scanAgents()` 메인 파이프라인 |
| `src/scanner/daemon-loop.ts`·`daemon-entry.ts`·`daemon-utils.ts` | light/heavy polling, 스냅샷·registry 쓰기, 스냅샷 읽기·pid 파일 |
| `src/scanner/process.ts` | 프로세스 → 에이전트 판별, cwd(lsof), 시작 시각(`ps -o lstart=`, `LC_ALL=C`) |
| `src/scanner/claude.ts`·`claude-continuation.ts`·`claude-jobs.ts` | Claude jsonl·pid.json, `continued-in` 체인, 백그라운드 jobs 상태 |
| `src/scanner/codex.ts`·`codex-sqlite.ts`·`codex-binding-registry.ts` | Codex rollout·SQLite threads, PID×시작 시각 → thread 영속 연결 |
| `src/scanner/gemini.ts` | `~/.gemini/tmp/<hash>/chats/session-*.json` 최신 파일 |
| `src/scanner/status.ts`·`session-tier.ts` | Active/Idle/Stalled 판정, hot/warm/cold 차등 enrich |
| `src/scanner/session-registry.ts`·`activity-log.ts` | sessionId 이력·토큰 누적, tool_use 일별 기록(7일 보관) |
| `src/scanner/group.ts` | 부모/자식 PID 병합(worker 트리) |
| `src/sessions.ts` | 실행 중 CLI 집계(연결 안 된 CLI도 센다) |
| `src/turns.ts`·`src/clipboard.ts` | 대화 턴 추출, 마지막 턴 복사 |
| `src/output/` | text·json·statusline·dock·attention 렌더러, 배지 테마 |
| `src/tmux/` | pane 매핑·jump·jump-back 앵커·`setup tmux`·상태바 클릭 |
| `src/guard/` | Claude hook 입력 평가(allow/block) |
| `src/alerts/` | 토큰 임계치 알림, 5분 dedup, 데스크톱 알림 |
| `src/config/index.ts` | `settings.json` + `MARMONITOR_*` 환경변수 + 기본값 병합 |
| `bin/postinstall.cjs`·`preuninstall.cjs` | 설치 시 실행 중 데몬 재시작·연동 갱신, 제거 시 정리 |
| `scripts/` | `verify-local`·`verify-statusline-labels`·`soak-check` 검사 도구 |

## 경로·환경변수

- 설정: `$XDG_CONFIG_HOME/marmonitor/settings.json` → `~/.config/marmonitor/settings.json` → `~/.marmonitor.json`(옛 위치).
- 런타임: `$TMPDIR/marmonitor/`(`daemon.pid`·`daemon-snapshot.json`·`alerts-snapshot.json`·`statusline-*.txt`·`jump-anchors.json`). `os.tmpdir()` 기준이라 macOS에서는 `/var/folders/.../T/marmonitor`이고 `/tmp/marmonitor`가 아니다.
- 데몬은 프로세스 이름을 `marmonitor`로 바꾸므로 `pgrep -f daemon.js`로 잡히지 않는다. 살아 있는지는 `daemon-snapshot.json` mtime으로 본다.
- `MARMONITOR_CLAUDE_HOME`·`MARMONITOR_CODEX_HOME`: 경로 루트 바꾸기. `MARMONITOR_CLAUDE_PROJECTS`·`_CLAUDE_SESSIONS`·`_CODEX_SESSIONS`: PATH 형식 여러 경로. `MARMONITOR_PERF=1`: 스캔 단계별 시간 출력.
