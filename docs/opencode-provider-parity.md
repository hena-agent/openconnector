# OpenCode V2 텍스트 공급자 대조

```sh
pnpm providers:parity
# 네트워크 없이 같은 카탈로그를 다시 확인할 때:
pnpm providers:parity /absolute/path/to/catalog.json
```

대조 도구는 [OpenCode V2가 참조하는 카탈로그](https://models.opencode.ai/experimental/v2.0/api.json?type=chat)의 텍스트 공급자 ID와 모델 ID를 읽는다. 문서에 명시된 Ollama·LM Studio·vLLM 로컬 검색도 별도로 추적한다. 카탈로그는 비교 자료일 뿐이며, 프로젝트 모델을 자동 발급하거나 카탈로그의 주소 또는 가격으로 실제 요청을 보내지 않는다. 이 작업은 공급자 키나 유료 호출이 필요 없다.

2026-11-25 기준 카탈로그에는 텍스트 공급자 324개가 있었고, 카탈로그에 없던 로컬 런타임 2개까지 합치면 추적 대상은 326개다. Connector는 이 중 11개에 두 텍스트 API 어댑터가 있다. `adapter-present`는 공급자 연결이 구현됐다는 뜻이며, 모든 모델·인증·옵션이 일치하거나 실계정 검증을 완료했다는 뜻은 아니다. `catalogModelsOutsideAllowlist`는 명시적 모델 제한이 있는 어댑터에만 계산한다.

| 대조 대상 | 차이 |
| --- | --- |
| `google` | OpenCode의 Google API 키 공급자는 Connector의 기존 `gemini` ID에 대응한다. 기존 설정과 별칭은 유지한다. `google-vertex`는 별도 공급자다. |
| `openai` | API 키와 별도로 [공식 ChatGPT OAuth 프리뷰](openai-chatgpt-oauth.md)를 제공한다. OAuth는 로컬·Responses 스트리밍 전용이다. 레거시 Codex 로그인은 지원하지 않는다. |
| `google-vertex` | Gemini 네이티브 생성 및 서비스 계정 위임을 지원한다. Vertex의 Anthropic 및 OpenAI 호환 모델은 미지원이다. |
| `azure`, `amazon-bedrock` | 리소스·리전 및 서비스 인증이 필요한 별도 어댑터가 남아 있다. |
| `github-copilot` | OpenCode의 장치 로그인과 같은 게이트웨이 위임 인증은 구현하지 않았다. |
| `ollama`, `lmstudio`, `vllm` | 로컬 런타임 등록과 모델 자동 검색은 구현하지 않았다. |

## DeepSeek, Groq 및 Cerebras

콘솔의 **공급자 및 모델 → 텍스트**에서 각 공급자의 API 키를 등록한 뒤 모델을 연결한다. 세 공급자 모두 고정된 공식 Chat Completions 주소로만 호출한다. Connector의 `/v1/responses`는 이 주소로 변환하고 함수 ID와 결과를 재전송한다. 공급자 자체 Responses API와 동일한 기능 범위는 아니다.

| 공급자 | 등록 가능한 모델 | 범위 |
| --- | --- | --- |
| [DeepSeek](https://api-docs.deepseek.com/api/create-chat-completion) | `deepseek-flash`, `deepseek-v4-pro` | 비추론 모드의 텍스트·SSE·함수 도구. 별도 병렬 도구 설정은 지원하지 않는다. |
| [Groq](https://console.groq.com/docs/api-reference#chat-create) | `llama-3.1-8b-instant`, `llama-3.3-70b-versatile` | 기본 on-demand 서비스의 텍스트·SSE·함수 도구. Groq Compound 및 호스팅 도구는 지원하지 않는다. |
| [Cerebras](https://inference-docs.cerebras.ai/api-reference/chat-completions) | `qwen-3.8-27b` | 비추론 모드의 텍스트·SSE·함수 도구. 전용 배포와 다른 모델은 미지원이다. |

세 어댑터 모두 `strict: true`, 추론 제어, 구조화 출력은 지원하지 않는다. 지원하지 않는 옵션은 예산 예약 전에 거절한다. 공급자가 보고한 토큰으로 등록 단가를 적용하며, 청구 확정액으로 표시하지 않는다. 고정 주소·API 키·스트리밍·함수 왕복·사용량 정산은 모의 서버에서 검증했고 실제 공급자 호출은 하지 않았다.

## Google Vertex AI

1. Google Cloud 프로젝트에서 Vertex AI API를 활성화한다. Connector 서버의 [Application Default Credentials](https://cloud.google.com/docs/authentication/provide-credentials-adc) 실행 주체에 대상 서비스 계정의 `roles/iam.serviceAccountTokenCreator`를 부여한다. 대상 서비스 계정에는 Vertex 호출 프로젝트에 필요한 최소 권한(예: `roles/aiplatform.user`)을 부여한다. IAM Service Account Credentials API를 사용한다.
2. API 프로세스 시작 전에 `CONNECTOR_VERTEX_WORKLOADS`를 설정한다. `project`는 Connector 프로젝트 UUID, `cloudProject`는 Google Cloud 프로젝트 ID, `location`은 모델이 제공되는 리전 또는 `global`이다.

   ```sh
   CONNECTOR_VERTEX_WORKLOADS='{"vertex-prod":{"project":"00000000-0000-4000-8000-000000000001","cloudProject":"example-prod","location":"us-central1","serviceAccount":"vertex-runner@example-prod.iam.gserviceaccount.com"}}'
   ```

3. **Google Vertex AI → 워크로드 ID로 연결 (OAuth)** 에서 프로필 이름 `vertex-prod`를 입력한다. `gemini-2.5-flash-lite` 또는 `gemini-3.5-flash-lite` 중 계정과 리전에서 제공되는 모델을 등록한다. 서비스 계정이나 청구 프로젝트를 바꿀 때는 기존 프로필을 덮어쓰지 말고 새 프로필과 새 연결을 추가한다.

두 텍스트 경로는 Vertex의 `generateContent`·`streamGenerateContent`를 사용한다. 토큰 발급에 실패하거나 다른 Connector 프로젝트에서 프로필을 사용하면 생성 요청을 보내지 않는다. API 키와 다른 인증 경로로 전환하지 않는다. 두 API의 스트리밍·함수 도구 왕복과 프로젝트 격리는 모의 검증했으며 실제 Google Cloud 인증·호출·과금은 검증하지 않았다.
