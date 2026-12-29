# 0014 개발 checkout·테스트는 설치된 데몬과 사용자 tmux 설정을 건드리지 않는다

- 날짜: 2026-11-05
- 상태: 채택(2026-12-15 보완)

## 맥락

lifecycle 테스트가 실제 데몬을 멈춘 일이 있었다. 개발 worktree에서 `npm ci`를 돌리자 postinstall이 실행 중 데몬을 멈추고, 그 checkout에 `dist`가 없어 다시 띄우지 못했다.

## 결정

- 개발 checkout은 `npm ci --ignore-scripts`로 설치한다.
- 데몬·설정·tmux를 건드리는 테스트는 임시 HOME·TMPDIR·tmux 소켓을 쓴다.
- 실제 프로세스 검사 도구(`verify:local`·`verify:labels`·`soak-check`)는 설치된 데몬을 바꾸지 않는다.
- 실제로 돌리는 실행본과 개발 checkout은 다른 폴더에 둔다. 실행본 교체는 롤백할 커밋을 정한 뒤 한다.

## 대안

- 개발 checkout을 그대로 실행본으로: 브랜치 전환·설치가 곧 운영 변경이 되어 버렸다.

## 관련

MJ-MAR-0002(lifecycle 테스트 격리), MJ-MAR-0004(2026-12-15 postinstall), `CONTRIBUTING.md`
