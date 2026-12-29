# 0008 tmux pane 연결·jump·화면 읽기는 PID·TTY 소유가 확인될 때만 한다

- 날짜: 2026-11-28
- 상태: 채택

## 맥락

같은 cwd에 pane이 여럿이면 cwd만으로 고른 pane이 다른 CLI의 것일 수 있다. 그 pane으로 jump하거나 화면을 읽으면 엉뚱한 세션을 보여 준다.

## 결정

- CLI PID가 그 pane의 프로세스 트리·TTY 안에 있음을 확인한 pane에만 연결한다.
- 확인이 안 되면 임의의 첫 cwd pane으로 확정하지 않는다. jump·화면 읽기를 하지 않고 label은 PID로 대신한다.

## 대안

- cwd가 같은 첫 pane에 연결: 같은 경로 여러 세션에서 오연결해 버렸다.

## 관련

PR #78·#81, 이슈 #75, MJ-MAR-0003·MJ-MAR-0004
