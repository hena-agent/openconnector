# OpenAI 호환 클라이언트

기존 SDK에 `http://127.0.0.1:3000/v1`과 OpenConnector **프로젝트 API 키**를 넣으세요. 공급자 키는 앱에 넣지 않습니다. `/v1/models`에서 프로젝트에 등록된 모델 ID와 별칭을 확인할 수 있습니다. 아직 활성화하지 않은 모델을 클라이언트 설정에 넣어도 호출할 수 없습니다.

| 엔드포인트 | 지원 범위 | 아직 지원하지 않는 예 |
| --- | --- | --- |
| `POST /chat/completions` | 텍스트, 함수 도구 호출·결과, SSE, `max_tokens`와 `max_completion_tokens`, 스트리밍 사용량 | 이미지·오디오 입력, 새 호출에서 OpenAI 응답 저장, `n > 1`, 호스팅 도구, 우선 서비스 |
| `POST /responses` | 텍스트, 함수 호출·결과, 이름 있는 SSE 이벤트, 토큰 사용량, `previous_response_id`, `item_reference`, 암호화된 reasoning 아이템 재전송 | 대화 객체, 백그라운드 실행, 호스팅 도구, 멀티모달 입력 |
| `GET`, `DELETE /responses/{id}` | 프로젝트에 보관된 응답 조회·삭제 | 다른 프로젝트의 응답, 만료된 응답, `store: false`로 생성한 응답; 입력 아이템 목록 경로 |
| `POST /images/generations` | Seedream 텍스트→이미지 한 장(`auto`는 2048×2048), 기본 `data[].b64_json`, 선택 `data[].url` | 다른 크기, 배치, 편집, 스트리밍 |
| `POST /audio/speech` | ElevenLabs 텍스트→MP3, `audio/mpeg` 바이트, 프로젝트 음성 별칭 | 다른 오디오 포맷, 오디오 SSE, 실시간 음성, 음성 복제 |

표의 경로는 `/v1` 기준입니다. 지원하는 필드라도 실제 공급자 모델에 따라 유효한 값이 다를 수 있습니다. 계약 밖 옵션은 `400`으로 거절합니다. 텍스트 요청 본문은 최대 2 MiB입니다. Responses에서 서버가 복원한 대화 이력도 최대 2 MiB, 256개 아이템으로 제한합니다.

Responses는 완료되거나 출력 한도 등에 걸려 종료된 응답과 재전송에 필요한 입력을 **기본 30일 동안 OpenConnector DB에 프로젝트별로 암호화해 보관**합니다. 응답 하나의 보관 한도는 4 MiB, 출력 아이템 256개입니다. 상위 OpenAI에는 `store: false`로 요청합니다. `store: false`를 지정하면 새 응답을 OpenConnector에도 보관하지 않습니다. `previous_response_id`로 이어갈 때는 새 입력과 이번 요청에 적용할 `instructions`만 보내세요. 응답을 삭제하면 해당 ID와 출력 아이템 참조는 즉시 사라집니다. 이미 다른 응답의 문맥으로 보관된 사본까지 삭제되지는 않습니다. ChatGPT OAuth 프리뷰는 저장과 서버 측 이어가기를 지원하지 않습니다.

텍스트 공급자는 두 텍스트 경로를 제공합니다. [공급자별 지원 범위](opencode-provider-parity.md)를 확인하세요. OpenAI API 연결에서는 모델이 지원하는 경우 AI SDK의 `Output.object()`를 쓸 수 있습니다. Responses 변환 경로에서는 reasoning 아이템을 재전송할 수 없습니다. 미지원 경로·기능은 `400 unsupported_endpoint` 또는 `400 unsupported_feature`로 거절하며 공급자를 호출하거나 예산을 예약하지 않습니다. **OpenCode Go** 모델을 선택한 코딩 앱은 [대화별 `x-opencode-session` 헤더](provider-architecture.md#opencode-go-console-mistral)를 보내야 합니다.

`store: false`로 Responses를 스트리밍할 때는 `response.completed` 이벤트의 `response.output`에 있는 원본 아이템을 후속 요청에 넣으세요. SDK가 로컬에서 추가하는 `parsed_arguments` 같은 필드는 API 입력이 아닙니다. `call_id`는 불투명한 값이므로 그대로 전달합니다.

```ts
const model = "chat/your-model"; // 프로젝트에 등록한 Claude 또는 Gemini 별칭
const input = [{ role: "user" as const, content: "현재 서비스 상태를 확인해 줘." }];
const tools = [{
  type: "function" as const, name: "get_status", strict: false,
  parameters: { type: "object", properties: {}, additionalProperties: false },
}];
const response = await client.responses.create({ model, input, tools, store: false });
const calls = response.output.filter((item) => item.type === "function_call");
if (calls.length) {
  const results = calls.map((call) => {
    if (call.name !== "get_status") throw new Error("Unknown tool");
    return { type: "function_call_output" as const, call_id: call.call_id, output: '{"status":"ready"}' };
  });
  const followup = await client.responses.create({ model, input: [...input, ...response.output, ...results], tools, store: false });
  console.log(followup.output_text);
}
```

이미지와 음성의 표준 호출은 백그라운드 워커에서 실행하고 결과가 올 때까지 기다립니다. 오래 걸릴 작업은 처음부터 `/v1/jobs/images`나 `/v1/jobs/speech`를 사용하세요. 표준 호출이 대기 제한에 걸리면 `x-connector-job-id`로 `/v1/jobs/{id}`를 조회할 수 있습니다. 통신 오류 뒤 같은 작업을 다시 보내야 한다면 처음부터 `Idempotency-Key`를 설정하고 재시도에도 같은 값을 사용하세요. 키 없이 연결이 끊기면 재시도가 별도 생성으로 처리될 수 있습니다. URL로 받은 결과는 5분 동안 유효합니다.

## Python SDK, Vercel AI SDK, LangChain

아래 세 클라이언트에서 **Anthropic·Gemini 각각** Chat Completions와 Responses의 **스트리밍 → 함수 도구 호출 → 결과 전달 → 후속 응답**, 그리고 게이트웨이 사용량 정산까지 모의 공급자로 검증했습니다. 이미지·음성이나 실제 공급자 인증은 이 검증 범위가 아닙니다.

| 클라이언트 | 검증 버전 | 게이트웨이 설정 |
| --- | --- | --- |
| OpenAI Python | `openai` 3.59.0 | `OpenAI(base_url=…, api_key=…)`. `chat.completions.create` 또는 `responses.create`를 사용합니다. |
| Vercel AI SDK | `ai` 7.0.181, `@ai-sdk/openai` 4.0.113 | `createOpenAI({ baseURL, apiKey })`로 만든 공급자의 `.chat(alias)` 또는 `.responses(alias)`를 사용합니다. |
| LangChain Python | `langchain-openai` 1.8.5 | `ChatOpenAI(model=alias, base_url=…, api_key=…, use_responses_api=…)`를 사용합니다. `False`는 Chat Completions, `True`는 Responses입니다. |

Vercel AI SDK는 `createOpenAI({ baseURL, apiKey })`의 기본 설정으로 Responses 멀티턴을 이어갈 수 있습니다. 모델 목록은 같은 주소와 프로젝트 키로 `GET /v1/models`를 호출하거나 공식 `openai` SDK의 `client.models.list()`로 읽고, 반환된 `id`를 `.chat(id)` 또는 `.responses(id)`에 전달하세요. 보관하지 않으려면 `providerOptions.openai.store: false`와 함께 대화 이력을 전달합니다. [Vercel 테스트](../apps/api/test/clients/verify-vercel.ts) 및 [Python 테스트](../apps/api/test/clients/verify-python.py)를 참고하세요.

```ts
import OpenAI from "openai";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";

const baseURL = "http://127.0.0.1:3000/v1";
const apiKey = process.env.CONNECTOR_API_KEY!;
const { data } = await new OpenAI({ baseURL, apiKey }).models.list();
const selected = data.find(({ id }) => id === "chat/primary");
if (!selected) throw new Error("프로젝트에 chat/primary를 등록하세요.");

const model = createOpenAI({ baseURL, apiKey }).responses(selected.id);
const prompt = "오늘 작업을 한 줄로 정리해 줘.";
const first = await generateText({ model, prompt });
const next = await generateText({ model, messages: [
  { role: "user", content: prompt },
  ...first.response.messages,
  { role: "user", content: "조금 더 구체적으로 써 줘." },
] });
console.log(next.text);
```

테스트 DB를 준비한 뒤 다음 명령으로 재현할 수 있습니다. Python 검증에는 `uv`가 필요하며, `TEST_UV`를 생략하면 해당 두 Python 검증만 건너뜁니다.

```bash
TEST_DATABASE_URL=postgres://connector:connector@127.0.0.1:55432/connector \
TEST_UV="$(command -v uv)" \
pnpm --filter @connector/api exec tsx --test --test-name-pattern='SDKs complete' test/chat.test.ts
```

## Pi

[Pi 모델 설정](https://docs.pi.dev/latest/models#configure-a-compatible-endpoint)에 따라 `models.json`에 추가합니다. `YOUR_MODEL_ID`, 컨텍스트와 출력 한도는 프로젝트의 실제 설정으로 바꿉니다. 실행 환경에 `CONNECTOR_API_KEY`를 설정합니다.

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "connector": {
      "baseUrl": "http://127.0.0.1:3000/v1",
      "api": "openai-completions",
      "apiKey": "$CONNECTOR_API_KEY",
      "models": [
        { "id": "YOUR_MODEL_ID", "contextWindow": 32768, "maxTokens": 4096 }
      ]
    }
  }
}
```

## OpenCode

### 자동 모델 동기화 플러그인 (V2)

선택적으로 저장소의 `packages/opencode-plugin` 서버 플러그인을 사용할 수 있습니다.
`opencode.jsonc`의 `plugins`에 플러그인 **디렉터리의 절대 경로**를 추가하세요.
패키지는 아직 공개 배포되지 않았으며 저장소에서 `pnpm install`이 필요합니다.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/the-connector/packages/opencode-plugin",
      "options": { "tools": ["chat/primary"] }
    }
  ]
}
```

OpenCode V2에서 `/connect`를 열고 **OpenConnector**를 선택한 다음 게이트웨이 URL과 프로젝트 API 키를
입력합니다. 키는 OpenCode의 자격 증명 저장소에 저장되며, 채팅이나 플러그인 설정에 입력하지 않습니다.
연결 후 `/models`에서 모델을 선택하세요. 서버가 같은 클라이언트들은 같은 연결을 사용합니다.

플러그인은 연결 변경 시와 매분 `/v1/models`를 조회해 사용 가능한 스트리밍 Chat Completions 모델과 지원되는 Responses 모델을
`/models`에 등록합니다. 일시적인 조회 오류에는 마지막 성공 목록을 유지하고 인증 오류에는 목록을 비웁니다.
HTTPS 주소 또는 로컬 HTTP 주소만 허용합니다. Chat Completions 모델별 도구 지원은 기본적으로
꺼져 있습니다. **실제로 함수 도구를 지원하는 모델의 대표 ID만** `options.tools`에 넣으세요.
공급자 관리형 Responses 모델은 OpenCode 카탈로그에서 같은 공급자와 모델의 한도와 도구 지원을 확인할 수
있을 때만 표시합니다. 이 값은 게이트웨이 강제 한도가 아닙니다. **출력량과 구독 사용량은 공급자가
관리하며**, OpenCode가 생성하는 출력 상한을 이 경로에 보내지 않습니다.
대안으로 OpenCode 서버 환경에 `CONNECTOR_BASE_URL`과 `CONNECTOR_API_KEY`를 설정할 수 있습니다.
저장된 연결이 있으면 환경변수보다 우선합니다.
OpenCode V2 2.4.5 서버 API와 CLI, 모의 공급자를 사용해 연결 등록과 서버 재시작 없는 모델 검색,
Chat Completions·Responses 스트리밍, 읽기 도구 왕복 및 게이트웨이 사용량 기록을 모의 검증했습니다.
Desktop·Web의 실제 입력 화면은 별도 실기 검증이 필요합니다.

`/v1/models`의 텍스트 항목에는 확장 필드 `connector`가 있습니다. `primary`는 대표 호출 ID,
`chat_completions`와 `streaming`은 게이트웨이 어댑터의 경로 지원, `context_limit`과 `output_limit`은
게이트웨이에 등록된 한도입니다. 어댑터의 지원은 개별 공급자 모델의 함수 도구 지원을 보장하지 않습니다.
`responses`, `responses_streaming`, `responses_tools`는 Responses 경로의 어댑터 지원을 표시합니다.
`output_limit_managed_by_provider`가 참이면 게이트웨이 한도 대신 공급자 한도가 적용되며, 한도를 알 수 없어
`context_limit`과 `output_limit`은 `null`입니다.

### 수동 설정

[OpenCode 커스텀 공급자](https://opencode.ai/docs/providers#custom)에 따라 아래 V2 설정을 적용합니다. `modelID`에는 프로젝트의 실제 모델 ID 또는 별칭을 넣고, 토큰 한도와 도구 지원 설정은 사용하는 모델에 맞춥니다. OpenCode 서버 실행 환경에 `CONNECTOR_API_KEY`를 설정합니다.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "connector": {
      "env": ["CONNECTOR_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:3000/v1" },
      "models": {
        "chat": {
          "modelID": "chat/primary",
          "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
          "limit": { "context": 32768, "output": 4096 }
        }
      }
    }
  }
}
```

`/models`에서 `connector/chat`을 선택하거나 `opencode run --model connector/chat "짧게 인사해 줘."`로 호출할 수 있습니다. 실제 생성 요청에는 비용이 들 수 있습니다.

## 검증 방법

OpenAI JavaScript SDK의 Chat Completions·Responses JSON/SSE, 이미지 Base64/URL, MP3 응답을 통합 테스트에서 확인했습니다. Anthropic·Gemini의 두 텍스트 경로에서는 같은 SDK로 함수 도구를 호출하고 그 결과를 재전송해 후속 답변과 사용량 정산을 모의 검증했습니다. 별도로 Pi 1.6.0, OpenCode 1.19.1 및 **OpenCode V2 2.4.1**에서 실제 CLI로 **Chat Completions 스트리밍 → 읽기 도구 호출 → 결과 반환 → 후속 답변**을 확인했습니다. V2에서는 위와 같은 `modelID` 매핑으로 프로젝트 별칭을 호출하고 게이트웨이 사용량이 정산되는 것까지 확인했습니다. CLI 검증은 Responses나 네이티브 공급자 전송 모드까지 포함하지 않습니다.

`TEST_DATABASE_URL`에 테스트 DB 주소를 설정하고 `TEST_PI_CLI` 또는 `TEST_OPENCODE_CLI`에 설치된 CLI의 절대 경로를 지정한 뒤 `pnpm test`를 실행하면 임시 디렉터리에서 읽기 전용 테스트를 재현할 수 있습니다. 플러그인을 검증하려면 V2 CLI 경로를 `TEST_OPENCODE_V2_CLI`에 지정합니다. V1 OpenCode를 검증할 때만 `TEST_OPENCODE_LEGACY=1`을 추가합니다. 테스트는 공급자 응답을 모의하므로 실제 공급자 키나 유료 호출이 필요하지 않습니다.
