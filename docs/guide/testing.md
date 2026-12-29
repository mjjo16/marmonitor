# 테스트·실제 세션 확인

결론: 단위 테스트는 `npm test`, 실제 프로세스 확인은 설치된 데몬을 바꾸지 않는 검사 도구로 한다. 데몬·tmux 설정·`HOME`을 건드리는 시험은 임시 HOME·TMPDIR·tmux 소켓에서만 한다([ADR 0014](../adr/0014-dev-checkout-isolation.md)).

## 단위 테스트

- `tests/*.test.mjs`, Node 내장 `node:test`·`node:assert`. CI는 Node 18·20·22에서 build·lint·test를 돈다(`.github/workflows/ci.yml`).
- 실제 사례로 고친 버그는 익명화한 fixture로 회귀 테스트를 남긴다(예: `codex-session-misbinding`, `claude-continuation`, `claude-jobs`, `codex-thread-switch`).
- lifecycle·설정·tmux setup 테스트는 `mkdtemp`로 만든 임시 HOME·TMPDIR을 쓴다. 실제 데몬을 멈추거나 사용자 `~/.tmux.conf`를 고치는 테스트를 만들지 않는다.

## 실제 프로세스 확인

| 명령 | 하는 일 | 건드리는 것 |
|---|---|---|
| `npm run verify:local` | 지금 실행 중인 프로세스로 full/light 스캔을 비교, 보고서·statusline 미리보기를 임시 폴더에 저장 | 없음(설치된 데몬 그대로) |
| `npm run verify:labels` | 임시 tmux 소켓과 `sleep` 두 개로 같은 경로 label·PID 소유·이름 변경·pane 이동·선택 확인 | 시험용 tmux 서버만(끝나면 종료) |
| `node scripts/soak-check.mjs [--out <dir>]` | 설치된 데몬 스냅샷을 ps·tty·tmux·세션 파일 mtime·pid.json과 대조해 위반 기록 | 없음(읽기 전용) |
| `node scripts/soak-check.mjs --summary` | 기간 누적 위반 요약 | 없음 |

- 개발 빌드를 실제 데몬으로 띄우는 것은 실행본을 바꾸는 일이다. 바꾸기 전 롤백할 커밋을 적어 두고, 바꾼 뒤 `marmonitor status`에서 snapshot `fresh`와 세션 수를 확인한다.
- 실제 AI 세션에 입력을 보내 재현해야 하면 임시 폴더에 새로 띄운 시험용 CLI만 쓴다. 다른 작업 중인 세션에는 보내지 않는다.

## 주의

- 개발 checkout에서 `npm ci`·`npm install`을 스크립트와 함께 돌리면 `bin/postinstall.cjs`가 `$TMPDIR/marmonitor/daemon.pid`의 데몬을 멈추고 그 checkout의 `dist`로 다시 띄우려 한다. `dist`가 없으면 데몬이 꺼진 채로 남는다. 항상 `--ignore-scripts`.
