# 개발

결론: 개발 checkout은 `npm ci --ignore-scripts`로 설치하고, PR 전에 `npm run build && npm run lint && npm test`를 돌린다.

## 설치·명령

```bash
npm ci --ignore-scripts   # postinstall이 실행 중 데몬을 건드리지 않게
npm run build             # tsc → dist/
npm run dev               # tsc --watch
npm run lint              # biome check src tests
npm test                  # node --test tests/*.test.mjs
node --test tests/scanner.test.mjs   # 테스트 파일 하나
node bin/marmonitor.js status        # 전역 설치 없이 실행
```

CLI 명령 전체는 `node bin/marmonitor.js --help`와 [README](../../README.md#cli-commands). 진단은 `marmonitor debug-phase --pid <pid>`(phase·세션·stdout·tmux·Codex 연결 종합).

## 코드 규칙

- TypeScript strict, ESM(`"type": "module"`). 형식은 Biome(`biome.json`: 큰따옴표, 세미콜론, 2칸, 100자).
- 외부 호출은 try/catch로 감싸고 캐시 쓰기 실패는 무시한다([ADR 0003](../adr/0003-fail-safe-fail-open.md)).
- 데몬 사이클에 일을 더하면 light/heavy를 먼저 정한다. JSONL·SQLite 읽기는 heavy, 큰 파일은 offset으로 끝부분만 읽는다.
- 에이전트 기록 파일 형식은 공개 인터페이스가 아니다. 필드는 모두 선택으로 보고, 모르는 값이면 세션을 그대로 둔다.
- 코드·주석은 영어, 작업 문서(`AGENTS.md`·`docs/guide`·`docs/adr`)는 한국어, 공개 문서는 영어.

## 새 에이전트 추가

1. `src/config/index.ts` 기본값 `agents`에 `processNames` 추가.
2. `src/scanner/process.ts` `detectAgentFromProcessSignature`에 판별 추가. 보조 프로세스는 세지 않는다([ADR 0006](../adr/0006-count-cli-processes-only.md)).
3. `src/scanner/<agent>.ts`에 세션 파일 찾기와 phase 판별 작성.
4. `src/scanner/index.ts` `scanAgents()`에 분기 추가.
5. 필요하면 `src/types.ts` `RuntimeSource`와 `src/output/` 라벨·색 추가.
6. `tests/<agent>.test.mjs` 추가, [session-binding](session-binding.md)에 연결 방식 한 절.
