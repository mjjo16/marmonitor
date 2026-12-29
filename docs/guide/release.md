# 브랜치·릴리스

결론: 작업은 브랜치 → `dev` PR(merge commit)이고, 릴리스는 `dev`에서 버전을 올린 브랜치 → `main` PR이다. `main`에 들어가면 GitHub Actions가 npm에 publish하고, 끝나면 `main` → `dev` back-merge PR을 올린다([ADR 0005](../adr/0005-dev-main-release-flow.md)).

## 작업 PR

- 브랜치는 `dev`에서 딴다. 이름은 `feature/<이슈번호>-<짧은-설명>`, 이슈 없는 작업은 `work/<작업-설명>`.
- PR base는 `dev`. 제목은 `[TYPE] 설명`(영어, 이슈가 있으면 `[TYPE] #N 설명`), 본문은 `.github/PULL_REQUEST_TEMPLATE.md`.
- CI(`ci.yml`)가 Node 18·20·22에서 build·lint·test를 통과해야 merge한다. merge는 merge commit(`gh pr merge --merge`).
- `dev`·`main` 직접 push는 하지 않는다.

## 릴리스

1. `dev`에서 `cicd/<이슈번호>` 브랜치를 딴다.
2. 버전을 올린다: `package.json`·`package-lock.json`(`src/version.ts`는 package.json을 읽는다), `CHANGELOG.md`(`[Unreleased]` → `[x.y.z] - YYYY-MM-DD`), 필요하면 `README.md`·`README.ko.md`의 "What's new".
3. `main`으로 PR(`[CICD] #N Release vx.y.z`). merge 전 사용자 확인.
4. `main` push → `publish.yml`이 build·lint·test 후 npm OIDC Trusted Publisher로 publish한다(NPM_TOKEN 없음).
5. `main` → `dev` back-merge PR(`[CICD] #N Back-merge vx.y.z release into dev`).
6. 설치본 사용자는 `npm i -g marmonitor`로 받는다. `bin/postinstall.cjs`가 실행 중 데몬을 재시작한다.

## 되돌리기

- npm에 올라간 버전은 지우지 않는다. 고친 버전을 다음 패치로 낸다.
- 개인 장비의 실행본(소스 checkout으로 돌리는 경우) 교체·롤백은 레포 밖 작업 기록에 둔다.
