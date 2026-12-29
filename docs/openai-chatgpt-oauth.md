# OpenAI · ChatGPT OAuth

OpenAI API 키는 기존 방식대로 Platform API를 사용한다. **OpenAI · ChatGPT OAuth**는 계정이 동의한 ChatGPT 구독 사용 권한을 연결한다. Connector는 두 가지 연결 방식을 지원한다.

- **브라우저 Sign in with ChatGPT (로컬 콘솔)**: OpenAI의 공식 SIWC 흐름과 `127.0.0.1` 콜백을 사용한다. 다른 앱의 클라이언트 ID나 토큰을 빌리지 않는다.
- **기기 코드 (원격 어드민)**: Picovo 어드민과 같은 Codex device OAuth 흐름을 사용한다. OpenAI Codex가 공개한 device public client를 내장하고, `https://auth.openai.com/codex/device`에서 승인한다. 이 연결은 Codex의 공개 ChatGPT 백엔드(`chatgpt.com/backend-api/codex`)로 Responses와 모델 목록을 호출한다.

## 연결

### 브라우저 로그인 (로컬 콘솔)

1. 콘솔에서 연결할 프로젝트를 열고 **공급자 및 모델 → 텍스트 → OpenAI → ChatGPT로 로그인**을 선택한다.
2. Connector 예산 대신 ChatGPT 플랜 한도가 적용됨을 확인하고 **ChatGPT로 계속**을 누른다. 브라우저에서 로그인하면 같은 프로젝트의 OpenAI 설정으로 돌아온다. [ChatGPT 사용량 설정](https://chatgpt.com/settings/usage)에서 앱의 한도를 관리하고 한도 초과 시 크레딧 사용을 끈다. Connector는 이 설정을 조회·변경하지 못한다.
3. 그 계정에 표시된 모델 목록에서 고르고 저장한다. 호출 ID는 `openai/<모델명>`으로 자동 생성된다. OpenAI API 키 연결과 같은 ID를 중복 등록할 수 없다. 기존 `chat/...` ID는 계속 쓸 수 있다. ChatGPT 모델은 기본 모델로 지정할 수 없으므로 요청에 호출 ID를 명시한다.

### 기기 코드 로그인 (워크스페이스·원격)

운영 콘솔의 **Providers & models → Text → OpenAI → ChatGPT sign-in** 화면에서 **기기 코드로 로그인**을 사용한다. 워크스페이스 화면에서 연결하면 같은 워크스페이스의 모든 프로젝트가 그 연결과 모델을 함께 사용한다. 프로젝트별 화면에서 연결할 수도 있다. 별도 클라이언트 ID 환경변수나 클라이언트 시크릿은 필요 없다.

1. **기기 코드 받기**를 누르면 콘솔이 일회용 코드와 15분 유효한 주소를 보여 준다.
2. 브라우저에서 `https://auth.openai.com/codex/device`를 열고 ChatGPT에 로그인한 뒤 코드를 입력한다.
3. 콘솔은 승인 여부를 주기적으로 확인하고, 승인되면 암호화된 연결로 저장한다. 기기 코드와 대기 상태는 서버 메모리에만 보관하며 15분 뒤 또는 연결이 끝나면 삭제한다.

ChatGPT 계정 또는 워크스페이스 관리자가 [기기 코드 로그인을 허용](https://learn.chatgpt.com/docs/auth#login-on-headless-devices)해야 한다. 새 연결과 기존 연결의 재로그인 모두 같은 방식으로 동작하며, 다른 ChatGPT 계정으로 승인하면 기존 연결을 덮어쓰지 않고 거부한다. 워크스페이스 연결은 연결 항목의 **연결 해제**로 한 번에 해제한다.

## 호스팅 API

로컬 콘솔은 기존처럼 루프백에서만 ChatGPT 모델을 호출한다. 원격 콘솔에서 만든 연결을 공개 API에서도 사용하려면 API 프로세스에 `CONNECTOR_CHATGPT_HOSTED=1`을 설정한다. 이 플래그는 명시적으로 연결을 만든 프로젝트에만 적용되며, `CONNECTOR_CHATGPT_PLAN_PROJECTS`를 지정하면 허용 프로젝트를 더 좁힐 수 있다. 기존 모델 및 OpenAI API 키 설정은 그대로 유지된다.

브라우저 로그인은 OpenAI가 공개한 `127.0.0.1` 콜백 방식이므로 운영 콘솔에서는 숨겨지고 기기 코드만 표시된다. OpenAI는 원격 호스팅 앱의 ChatGPT 플랜 연동에 [별도 신청 경로](https://openai.com/form/sign-in-with-chatgpt-interest/)를 안내하며, 기기 코드는 Codex device 흐름의 공개 클라이언트를 사용한다.

권한을 분리한 PostgreSQL 로그인을 사용한다면 DB 소유자가 마이그레이션 `016` 후 `ops/postgres-chatgpt-oauth.sql`과 `ops/postgres-chatgpt-console.sql`을 적용한다. 연결 항목의 **다시 로그인**은 같은 계정의 인증과 모델 목록을 갱신한다. 기존 연결 ID와 모델 별칭은 유지된다. 다른 ChatGPT 계정을 쓰려면 새 연결을 만든다.

```sh
curl --no-buffer --fail-with-body http://127.0.0.1:3000/v1/responses \
  -H "Authorization: Bearer $CONNECTOR_API_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"model":"openai/gpt-6.2-sol","input":"짧게 인사해 주세요.","stream":true}'
```

마이그레이션 `036`부터 갱신된 토큰은 프로젝트 연결과 로그인 버전을 확인하는
`refresh_chatgpt_connection` 함수로 저장한다. 별도 런타임 역할을 쓰면 마이그레이션 시
`CONNECTOR_RUNTIME_DATABASE_URL`에 API의 DB URL을 지정한다. Disco에서는 자동으로 지정한다.
이전 저장 실패로 갱신 토큰이 이미 소진된 경우 같은 연결에서 다시 로그인한다.

## 사진을 참고한 대화

`GET /v1/models`의 `connector.responses_images`가 `true`인 ChatGPT OAuth 경로에서
사용자 메시지에 JPEG 또는 PNG 데이터 URL을 보낼 수 있다. 모델 자체의 이미지 지원은 별도로 확인한다.
한 요청에 최대 3장, URL당 500,000자, 전체 JSON 2 MiB까지 허용한다. 원격 URL은 받지 않는다.
후속 도구 호출에도 필요한 이미지를 포함해 대화 이력을 다시 전송한다.

```sh
jq -n --arg model "$CONNECTOR_MODEL" --rawfile image photo.base64 \
  '{model:$model,stream:true,store:false,input:[{role:"user",content:[
    {type:"input_text",text:"사진 속 구조를 설명해 주세요."},
    {type:"input_image",detail:"auto",image_url:("data:image/jpeg;base64,"+($image|gsub("\\s";"")))}
  ]}]}' | curl --no-buffer --fail-with-body http://127.0.0.1:3000/v1/responses \
  -H "Authorization: Bearer $CONNECTOR_API_KEY" -H "Content-Type: application/json" --data-binary @-
```

## 이미지 생성 및 편집 (실험 기능)

[Codex Images 클라이언트](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/codex-api/src/endpoint/images.rs)를 기준으로 구현했다. 실제 구독 계정 검증은 아직 하지 않았다. Codex의 내부 경로는 외부 서비스용 공개 계약이 아니다. [원격 호스팅 이용 조건](https://developers.openai.com/siwc/token-sharing-open-source)과 계정 사용 권한을 확인한 범위에서만 활성화한다. [브라우저 OAuth의 이미지 생성 도구](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)는 지원되지 않는다.

1. 마이그레이션 `035_chatgpt_images.sql`을 적용하고 API와 미디어 워커를 같은 버전으로 배포한다. 두 프로세스는 같은 S3 설정과 암호화 키를 사용한다. Disco에서는 `CONNECTOR_LLM_ONLY=0`으로 미디어 경로와 워커를 켠다.
2. 콘솔 **공급자 및 모델 → 이미지 → OpenAI · ChatGPT OAuth**에서 기존 기기 코드 연결을 고르고 `gpt-image-2`를 `image/chatgpt`로 등록한다. 텍스트 모델 목록에 이미지 모델이 없어도 된다. 등록은 이미지 생성 권한을 보장하지 않는다.
3. API와 워커 양쪽에서 `CONNECTOR_CHATGPT_IMAGE_PROJECTS`에 허용할 프로젝트 UUID를 쉼표로 구분해 지정한다. 비워 두면 모든 프로젝트에서 차단한다. 기존 `CONNECTOR_CHATGPT_PLAN_PROJECTS`와 호스팅 제한도 함께 적용된다. 원격 환경은 두 프로세스 모두 `CONNECTOR_CHATGPT_HOSTED=1`을 명시한다.
4. 실제 테스트는 구독 한도 또는 추가 크레딧을 사용한다. [사용량 설정](https://chatgpt.com/settings/usage)에서 초과 크레딧 설정을 확인한다. 같은 출처의 콘솔에서는 **API 키 → 빠른 시작**에서 프로젝트 키와 프롬프트를 입력해 한 장을 요청할 수 있다.

```ts
import OpenAI from "openai";
import { createReadStream } from "node:fs";

const client = new OpenAI({
  baseURL: "https://connector.bvlt.run/api/v1",
  apiKey: process.env.CONNECTOR_API_KEY,
  maxRetries: 0,
});
const model = "image/chatgpt";
const result = await client.images.generate({
  model, prompt: "A Vietnamese street market", size: "1024x1024",
}, { headers: { "Idempotency-Key": "scene-001" } });
console.log(result.data?.[0]?.b64_json?.length);

// 별도 편집 요청 (구독 사용량 추가 차감)
const edited = await client.images.edit({
  model, image: createReadStream("reference.png"), prompt: "Change the sky to sunset",
  output_format: "webp",
}, { headers: { "Idempotency-Key": "scene-001-edit" } });
```

- `POST /v1/images/generations`와 `POST /v1/images/edits`는 한 장의 `b64_json` 또는 `response_format: "url"`로 만료 링크를 반환한다. 편집은 SDK multipart `image`/`image[]` 또는 JSON `images` 배열을 받는다.
- `POST /v1/jobs/images`는 `Idempotency-Key` 필수다. 예: `{"model":"image/chatgpt","prompt":"A Vietnamese street market","size":"1024x1024"}`. 편집은 `images: ["data:image/png;base64,..."]`를 추가한다. 정적 PNG/JPEG/WebP 1~5개, 각 16,777,216픽셀 이하, 전체 요청 12 MiB 이하로 제한하며 외부 URL은 받지 않는다. 결과는 `GET /v1/jobs/{id}`로 조회한다.
- `size`는 `auto`(기본), `1024x1024`, `1536x1024`, `1024x1536`, `2048x2048`, `quality`는 `auto`(기본), `low`, `medium`, `high`를 전달한다. 실제 허용 여부는 공급자에 따라 달라진다. 지정 크기와 결과가 다르면 실패한다. `output_format`은 Connector에서 `png`(기본), `jpeg`, `webp`로 변환한다.
- API 키 결제나 다른 모델로 전환하지 않는다. `403 chatgpt_images_disabled`는 프로젝트 설정, `403 image_generation_unavailable`은 계정 권한, `503 chatgpt_reauth_required`는 재로그인, `429 chatgpt_usage_limit_reached`는 구독 한도를 확인한다. `504 job_wait_timeout`은 `x-connector-job-id`로 기존 작업을 조회한다. 접수 여부가 불명확해도 자동 재생성하지 않는다. 재조회에는 같은 프로젝트 키·멱등 키·본문을 사용한다.
- 구독 이미지도 양쪽 월 예산 잔액이 있어야 한다. 생성 장수, 참조 장수, 실제 크기와 보고된 출력 토큰을 기록하고 달러 금액은 `null`로 유지한다. Responses `image_generation`은 `400 unsupported_feature`로 거절한다.

## 범위와 결제

- 프리뷰는 **Responses 스트리밍, 함수 도구 호출·결과, 암호화된 reasoning 아이템 재전송**을 지원한다. Chat Completions, JSON 비스트리밍, 호스팅 도구, `max_output_tokens`, 구조화 출력 등은 거절한다. 기존 **OpenAI API 키** 연결의 기능은 그대로다.
- 이 별칭을 명시적으로 사용할 때는 **Connector의 월 금액 예산과 출력 토큰 상한이 적용되지 않는다.** 제한이 필요하면 OAuth를 활성화하지 않는다. 구독 한도 또는 인증 실패 시 다른 키·계정·공급자로 전환하지 않는다.
- 사용량 기록은 `openai-chatgpt`로 구분된다. 보고된 토큰은 기록하지만 Connector 예약액·계산 비용·확정 금액은 `null`이다. 콘솔의 **ChatGPT 구독** 필터 또는 ChatGPT의 사용량 페이지에서 확인한다.
- 연결 항목의 **연결 해제**는 토큰 철회를 요청하고, 로컬 토큰을 삭제하고, 해당 연결의 별칭을 비활성화한다. 원격 철회가 확인되지 않으면 콘솔에 표시되며 [ChatGPT 설정](https://chatgpt.com/settings)에서 앱 연결도 제거할 수 있다. 이미 공급자에 접수된 요청을 취소하지는 않는다.

서명·PKCE 교환, 기기 코드 승인·폴링, 프로젝트 격리, 토큰 동시 갱신, 함수 도구 왕복, 구독 한도 오류, 철회는 모의 검증했다. 실제 ChatGPT 로그인 및 플랜 사용과 함수 도구 호출은 검증하지 않았다.
