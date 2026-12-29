# 세션 연결·집계

결론: 세션은 실행 중인 CLI 프로세스 하나가 한 행이다([ADR 0006](../adr/0006-count-cli-processes-only.md)). 프로세스와 대화 파일은 프로세스가 스스로 밝힌 근거(pid.json·argv)를 추측보다 앞세워 연결하고, 근거가 없으면 연결하지 않은 채(Unmatched) 센다.

## 공통

- 연결 안 된 CLI도 실행 중이면 센다. 끝난 옛 세션은 세지 않는다(`src/sessions.ts`).
- 부모/자식이 모두 같은 에이전트로 판별되면 `group.ts`가 자식을 worker로 접는다.
- 프로세스 식별은 PID와 시작 시각을 같이 쓴다. PID 재사용으로 옛 캐시·연결을 이어 쓰지 않는다.
- 데스크톱 앱·앱 서버·sandbox·Electron 보조 프로세스는 세지 않는다. 같은 thread를 쓰는 보조 프로세스를 표시만 바꿔 숨기지 않는다.
- 에이전트 기록 파일은 공개 인터페이스가 아니다. 관찰한 버전을 코드 주석에 적고, 모르는 값이면 세션을 그대로 둔다.

## Claude Code

- 1차 근거는 `~/.claude/sessions/<pid>.json`(sessionId·procStart). procStart로 소유를 확인한다(PR #71).
- 대화는 `~/.claude/projects/<인코딩한 cwd>/<sessionId>.jsonl`.
- pid.json이 없는 프로세스는 argv의 `--session-id`로 연결한다.
- `continued-in`: 옛 jsonl 마지막 기록이 `{"type":"continued-in","continuedInSessionId":…}`이면 새 ID를 따라간다. pane 프로세스는 옛 ID를 가리킨 채 살아 있기 때문이다([ADR 0010](../adr/0010-follow-claude-continued-in.md)).
- `claude daemon run`·`bg-pty-host`·`--bg-spare`는 세션이 아닌 인프라로 본다. 단 pid.json `kind: "bg"`인 bg-spare는 세션으로 센다. 백그라운드 세션은 이어받은 pane 행의 worker로 접고, pane이 없으면 단독 행이다.
- 백그라운드 작업 상태는 `~/.claude/jobs/<sessionId 앞 8자>/state.json`(state·detail·inFlight). `status --json`의 `background`, `status` 표의 `bg … · close candidate` 줄로 보인다. done이고 `status.backgroundStaleAfterHours`(기본 24, 0이면 끔)보다 오래 조용하면 종료 후보로 표시만 한다([ADR 0011](../adr/0011-claude-background-close-candidates.md)).

## Codex

- 대화 목록은 `~/.codex`의 SQLite `threads`(id·cwd·rollout_path·originator 등), 내용은 rollout jsonl.
- argv가 대화 ID를 밝히면(`resume <id>` 등, `--last`는 제외) 그것을 쓴다. 한 스캔에서 두 PID가 같은 thread를 차지하지 못하게 claim을 건다([ADR 0007](../adr/0007-codex-binding-declared-first.md)).
- 연결은 `~/.config/marmonitor/codex-binding-registry.json`에 PID×시작 시각으로 남겨 `/clear`·파일 생성 지연을 견딘다. 프로세스가 쓰지 않은 연결, 7일 넘은 죽은 PID 연결은 버린다.
- CLI 안에서 `/new`·`/resume`으로 대화를 바꾸면 argv·열린 파일이 그대로다. 같은 폴더에 Codex CLI가 하나뿐일 때만 시작 뒤 더 최근에 기록된 대화로 옮긴다. `originator`가 CLI가 아닌 대화(앱·exec 등)는 CLI에 연결하지 않는다([ADR 0012](../adr/0012-codex-thread-switch-single-cli.md)).
- `codex app-server`·sandbox 하위 명령은 세지 않는다.

## Gemini

- `~/.gemini/tmp/<hash>/chats/session-*.json` 중 가장 최근 mtime 파일.

## 확인

- `marmonitor debug-phase --pid <pid>`: 한 PID의 판별·연결·phase·tmux 근거.
- `marmonitor status --json`: 행별 연결 상태. 회귀 확인은 [testing](testing.md)의 `soak-check`.
