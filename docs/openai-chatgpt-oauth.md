# OpenAI · ChatGPT OAuth (로컬 프리뷰)

OpenAI API 키는 기존 방식대로 Platform API를 사용한다. **OpenAI · ChatGPT OAuth**는 [OpenAI의 공식 Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source.md)로 계정이 동의한 구독 사용 권한을 연결한다. Connector는 다른 앱의 클라이언트 ID나 토큰을 빌리지 않으며, 비공개 ChatGPT 주소에도 요청하지 않는다.

## 연결

1. 콘솔에서 연결할 프로젝트를 열고 **공급자 및 모델 → 텍스트 → OpenAI → ChatGPT로 로그인**을 선택한다.
2. Connector 예산 대신 ChatGPT 플랜 한도가 적용됨을 확인하고 **ChatGPT로 계속**을 누른다. 브라우저에서 로그인하면 같은 프로젝트의 OpenAI 설정으로 돌아온다. [ChatGPT 사용량 설정](https://chatgpt.com/settings/usage)에서 앱의 한도를 관리하고 한도 초과 시 크레딧 사용을 끈다. Connector는 이 설정을 조회·변경하지 못한다.
3. 그 계정에 표시된 모델 목록에서 고르고 저장한다. 호출 ID는 `openai/<모델명>`으로 자동 생성된다. OpenAI API 키 연결과 같은 ID를 중복 등록할 수 없다. 기존 `chat/...` ID는 계속 쓸 수 있다. ChatGPT 모델은 기본 모델로 지정할 수 없으므로 요청에 호출 ID를 명시한다.

콘솔 로그인에는 별도 환경변수나 터미널 명령이 필요 없다. API는 루프백에 바인딩된 경우에만 OAuth 모델을 호출한다. 기존 모델 및 OpenAI API 키 설정은 그대로 유지된다. 외부 프록시를 통해 공개하거나 다른 사람에게 해당 프로젝트 키를 공유하지 않는다. `CONNECTOR_CHATGPT_PLAN_PROJECTS`를 지정하면 API의 OAuth 호출을 나열한 프로젝트에만 제한할 수 있다.

운영 콘솔에는 안내만 표시된다. 현재 연동은 OpenAI가 공개한 `127.0.0.1` 콜백 방식을 사용한다. OpenAI는 원격 호스팅 앱의 ChatGPT 플랜 연동에 [별도 신청 경로](https://openai.com/form/sign-in-with-chatgpt-interest/)를 안내한다.

## 기기 코드 로그인 (베타)

브라우저 콜백을 열 수 없는 로컬·헤드리스 환경에서는 연결 항목의 **기기 코드로 로그인**을 사용한다. 콘솔이 일회용 코드와 15분 유효한 주소를 보여 주면, 브라우저에서 `https://auth.openai.com/codex/device`를 열고 코드를 입력한다. 콘솔은 같은 화면에서 승인 여부를 주기적으로 확인하고, 승인되면 브라우저 로그인과 동일하게 암호화된 연결로 저장한다. 기기 코드와 대기 상태는 서버 메모리에만 보관하며 15분 뒤 또는 연결이 끝나면 삭제한다.

ChatGPT 계정 또는 워크스페이스 관리자가 [기기 코드 로그인을 허용](https://learn.chatgpt.com/docs/auth#login-on-headless-devices)해야 한다. 새 연결은 OpenAI가 발급한 클라이언트 ID가 필요하므로 **브라우저로 한 번 연결한 뒤** 다시 로그인할 때 기기 코드를 쓸 수 있다. 발급된 `oaiapp_...` 클라이언트 ID를 별도로 운영한다면 `CONNECTOR_CHATGPT_DEVICE_CLIENT_ID`로 지정해 새 연결도 기기 코드로 시작할 수 있다. 다른 앱(예: Codex CLI)의 클라이언트 ID를 빌려 쓰지 않는다.

권한을 분리한 PostgreSQL 로그인을 사용한다면 DB 소유자가 마이그레이션 `016` 후 `ops/postgres-chatgpt-oauth.sql`과 `ops/postgres-chatgpt-console.sql`을 적용한다. 연결 항목의 **다시 로그인**은 같은 계정의 인증과 모델 목록을 갱신한다. 기존 연결 ID와 모델 별칭은 유지된다. 다른 ChatGPT 계정을 쓰려면 새 연결을 만든다.

```sh
curl --no-buffer --fail-with-body http://127.0.0.1:3000/v1/responses \
  -H "Authorization: Bearer $CONNECTOR_API_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"model":"openai/gpt-6.2-sol","input":"짧게 인사해 주세요.","stream":true}'
```

## 범위와 결제

- 프리뷰는 **텍스트 Responses 스트리밍**만 지원한다. Chat Completions, JSON 비스트리밍, 함수/호스팅 도구, `max_output_tokens`, 구조화 출력 등은 거절한다. 기존 **OpenAI API 키** 연결의 기능은 그대로다.
- 이 별칭을 명시적으로 사용할 때는 **Connector의 월 금액 예산과 출력 토큰 상한이 적용되지 않는다.** 제한이 필요하면 OAuth를 활성화하지 않는다. 구독 한도 또는 인증 실패 시 다른 키·계정·공급자로 전환하지 않는다.
- 사용량 기록은 `openai-chatgpt`로 구분된다. 보고된 토큰은 기록하지만 Connector 예약액·계산 비용·확정 금액은 `null`이다. 콘솔의 **ChatGPT 구독** 필터 또는 ChatGPT의 사용량 페이지에서 확인한다.
- 연결 항목의 **연결 해제**는 토큰 철회를 요청하고, 로컬 토큰을 삭제하고, 해당 연결의 별칭을 비활성화한다. 원격 철회가 확인되지 않으면 콘솔에 표시되며 [ChatGPT 설정](https://chatgpt.com/settings)에서 앱 연결도 제거할 수 있다. 이미 공급자에 접수된 요청을 취소하지는 않는다.

서명·PKCE 교환, 기기 코드 승인·폴링, 프로젝트 격리, 토큰 동시 갱신, 구독 한도 오류, 철회는 모의 검증했다. 실제 ChatGPT 로그인 및 플랜 사용은 검증하지 않았다.
