# 0005 작업은 dev로 모으고, dev → main 릴리스 PR이 npm에 publish한다

- 날짜: 2026-04-01
- 상태: 채택

## 맥락

공개 npm 패키지라 `main`에 들어간 것은 곧 사용자에게 배포된다. 작업 중인 변경과 배포본을 나눠야 한다.

## 결정

- 기본 브랜치는 `dev`. 작업은 브랜치 → `dev` PR, merge commit으로 병합한다.
- 릴리스는 `dev`에서 버전을 올린 `cicd/<N>` 브랜치 → `main` PR. `main` push 때 `publish.yml`이 build·lint·test 후 npm OIDC Trusted Publisher로 publish한다.
- 릴리스 뒤 `main` → `dev` back-merge PR로 두 브랜치를 맞춘다.
- `dev`·`main` 직접 push는 하지 않는다.

## 대안

- `main` 하나로 개발: 모든 merge가 배포가 되어 버렸다.
- NPM_TOKEN 비밀값 publish: OIDC로 바꿔 토큰을 두지 않는다(v0.2.0).

## 관련

v0.2.0 CHANGELOG(OIDC), `.github/workflows/publish.yml`, PR #85·#86(v0.2.7)
