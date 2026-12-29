# tmux 연동

결론: pane 연결·jump·화면 읽기는 PID·TTY 소유가 확인된 pane에만 한다. 모호하면 임의 pane으로 정하지 않는다([ADR 0008](../adr/0008-verified-pane-ownership.md)).

## pane 연결

- `tmux list-panes`의 pane PID와 프로세스 트리·TTY(`lsof -d 0`, 여러 PID는 한 번에)를 대조해 CLI PID가 그 pane 안에서 도는지 확인한다(`src/tmux/index.ts`).
- 같은 cwd pane이 여럿이어도 cwd만으로 첫 pane을 고르지 않는다. 확인이 안 되면 jump·화면 읽기를 하지 않고 label은 PID로 대신한다.
- jump-back 앵커는 TTY 단위로 `$TMPDIR/marmonitor/jump-anchors.json`에 둔다.

## label

- `display.statuslineLabel`: `auto`(기본)·`path`·`tmux`. `auto`는 같은 경로·같은 이름이 겹칠 때만 `@session:window.pane`을 붙인다. 잘못된 값은 `auto`로 본다([ADR 0009](../adr/0009-same-path-label-auto.md)).
- 좁은 폭에서 구분자가 잘려 이름이 다시 같아지지 않게 자른다.

## statusline

- `--statusline-format`: `compact`·`standard`·`extended`·`tmux-badges`·`wezterm-pills`. 결과는 TTL 캐시([structure](structure.md#불변식)).
- 배지 스타일은 `src/output/badge-themes.ts`. 상태바 클릭은 `src/tmux/status-click.ts`가 mouse range token을 해석한다.

## 설치 연동

- `marmonitor setup tmux`는 `~/.tmux.conf`에 marmonitor-tmux 플러그인을 더하고, `update-integration`·`uninstall-integration`이 점검·제거한다. 플러그인은 별도 레포(marmonitor-tmux)다.
- 테스트·검사는 사용자 `~/.tmux.conf`와 tmux 서버를 쓰지 않는다. 임시 소켓(`/tmp/mm-socket-*`, macOS 소켓 경로 길이 제한 때문)에서 한다([testing](testing.md)).
- `examples/tmux`·`examples/wezterm`은 소스 checkout에서 직접 돌리는 예시다. 설치본 사용자는 README의 플러그인 방식을 쓴다.
