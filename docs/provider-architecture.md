# 공급자 확장 구조

OpenAI 호환은 **앱과 게이트웨이 사이의 계약**이다. 게이트웨이와 공급자 사이에는 서로 다른 API와 인증 방식을 사용할 수 있어야 한다.

## 적용된 1단계: 실행 어댑터

- [`providers/contracts.ts`](../apps/api/src/providers/contracts.ts)에 텍스트·이미지·음성 실행 계약을 정의한다. 텍스트 어댑터는 지원하는 공개 경로와 도구·스트리밍 여부를 선언하며, 공급자 응답을 공개 응답과 비용 계산용 사용량으로 따로 변환한다. 미지원 기능은 예약 전에 거절한다.
- [`providers/registry.ts`](../apps/api/src/providers/registry.ts)는 OpenAI, OpenRouter, Seedream, ElevenLabs의 내장 어댑터를 등록한다. API와 워커는 저장된 공급자 ID와 요청 기능으로 조회하고 특정 공급자 이름으로 분기하지 않는다.
- 키 복호화 범위, 예산 예약과 정산, 큐, 결과 저장은 공통 계층이 맡는다. 워커는 등록 시 기록한 공급자·모델·연결·단가만 사용하며, 어댑터를 찾지 못해도 다른 공급자로 보내지 않는다.
- 기존 연결·키와 이력의 ID는 변경하지 않았다.

## 적용된 2단계: 공급자 유형, 회사 연결, 모델 분리

- 마이그레이션 `006`은 허용된 공급자와 기능 조합을 카탈로그 테이블로 관리한다. 기존 모델에 연결 할당을 소급 등록하며, 새로운 회사 연결을 다른 프로젝트에서 모델에 사용할 수 없도록 DB 제약을 둔다.
- 콘솔에서 이름을 붙여 회사 연결을 추가하고, 여러 모델에서 동일한 연결을 선택할 수 있다. 기존 모델과 요청의 ID는 보존한다. 키를 교체하면 연결 ID가 새로 발급되고 연결을 참조하는 모델만 이동한다. 이전 ID로 예약된 작업은 새 키로 전송하지 않는다. 여러 프로젝트가 이미 공유하던 기존 연결은 여기서 회전할 수 없다.
- 콘솔은 텍스트·이미지·음성 중 하나를 먼저 고른 뒤, 카탈로그에서 그 기능을 지원하는 공급자만 표시한다. 기본 모델은 공급자가 아니라 프로젝트의 기능별로 지정한다. **임의 엔드포인트나 새 공급자 유형을 화면에서 등록하는 기능은 아직 없다.**

## OpenRouter

1. 콘솔에서 **텍스트 → OpenRouter → 공급자 연결**의 **연결 추가**를 사용한다. OpenRouter에서 BYOK·자동 플러그인·강제 라우팅을 설정하지 않은 전용 워크스페이스의 OpenRouter API 키를 사용하고, OpenRouter 쪽 키 지출 한도도 설정한다. Connector의 BYOK는 이 공급자에서 사용할 수 없다.
2. 모델 ID는 `openai/gpt-4o-mini`처럼 명시적인 `공급사/모델`로 입력한다. 자동 라우터·프리셋·모델 변형 접미사는 받지 않는다. [모델 페이지](https://openrouter.ai/models)에서 해당 모델의 [공급자 엔드포인트 슬러그](https://openrouter.ai/docs/guides/routing/provider-selection#targeting-specific-provider-endpoints)를 복사한다. 리전·서비스 변형을 구분해야 한다면 그 변형의 전체 슬러그를 사용한다.
3. 해당 엔드포인트의 전체 컨텍스트 한도와 최대 입력·출력 단가를 확인해 저장한다. 입력 단가는 캐시 쓰기 등 적용될 수 있는 가장 높은 입력 토큰 단가를 포함해야 한다. 요청당 추가 과금이 있거나 토큰 단가로 상한을 산정할 수 없는 조합은 사용하지 않는다. 기준일도 기록한다.
4. 저장한 모델을 텍스트 기본값으로 설정하거나 앱에서 별칭을 선택한다. 기존 게이트웨이 주소와 프로젝트 키는 그대로 사용한다.

고정된 공식 OpenRouter 주소로만 요청하며, 설정한 슬러그 하나와 `allow_fallbacks: false`, 입력·출력 가격 상한을 보낸다. 요청 파라미터를 지원하지 않는 엔드포인트와 데이터 수집을 허용해야 하는 엔드포인트는 사용하지 않는다. 반환된 비용과 계산 비용은 별도로 저장하고, 비용이 없거나 BYOK로 보고되면 예약을 유지한다.

두 텍스트 경로의 JSON·SSE, Chat Completions 함수 도구 스트리밍과 비용 처리를 모의 응답으로 검증했다. 모델별 실제 기능·가격 및 실청구는 아직 검증하지 않았다. `strict: true` 함수 도구와 스트림 난독화는 허용하지 않으며, OpenCode 커스텀 플러그인은 도입하지 않는다.

## TypeSafe Jev

`POST /v1/decisions`는 프로젝트 키로 텍스트나 구조화된 텍스트에 대한 `choice`, `noul`, `score` 질문을 평가한다. 응답의 `answers`는 질문 이름으로 조회하며, 공급자가 질문을 거절하면 해당 답변은 `type: "refusal"`로 표시된다. 이미지·`box`, 스트리밍, TypeSafe SDK의 `/v1/systemone` 경로는 지원하지 않는다.

| 콘솔의 판단 공급자 | 등록 모델 | 공급자 경로 |
| --- | --- | --- |
| TypeSafe | `jev-1.14.0` | [TypeSafe System One](https://docs.typesafe.ai/api)의 `/v1/systemone` |
| OpenRouter | `typesafe/jev-1.14` | [OpenRouter Decisions](https://openrouter.ai/docs/guides/community/jev)의 `/api/alpha/decisions` |

OpenRouter는 텍스트에 쓰는 회사 연결을 재사용할 수 있다. 판단 요청은 TypeSafe에만 라우팅하고, 다른 모델이나 결제 계정으로 재시도하지 않는다. OpenRouter에서 BYOK를 사용하지 않는 워크스페이스 키를 사용한다.

워크스페이스와 프로젝트의 월 예산을 모두 확인하고, 등록 단가와 각 경로의 입력 토큰 상한을 기준으로 최대 비용을 예약한다. 두 연결 모두 입력·출력 토큰을 기록한다. TypeSafe는 등록 단가로 정산하고, OpenRouter는 공급자가 보고한 청구액을 별도로 기록한다. OpenRouter가 정상 청구액을 제공하지 않으면 예약을 유지한다.

## Anthropic과 Gemini

| 공급자 | 인증 | `/v1/chat/completions` 및 `/v1/responses` |
| --- | --- | --- |
| Anthropic | Claude Console의 워크스페이스 범위 API 키 또는 서버용 OAuth 워크로드 ID | 네이티브 Messages로 텍스트·스트리밍·함수 도구 변환 |
| Gemini | Gemini API 키 | 네이티브 `generateContent`와 `streamGenerateContent`로 텍스트·스트리밍·함수 도구 변환. `gemini-3.5-flash-lite`, `gemini-2.5-flash-lite`를 설정할 수 있으며 후자는 계정 접근 여부를 확인해야 한다. |

Responses는 같은 네이티브 생성 경로를 재사용하며 응답과 스트리밍 이벤트만 변환한다. 도구는 앱에서 실행하고, 후속 호출에는 도구 호출 아이템과 결과를 함께 보낸다. Gemini에서는 도구 호출 ID가 공급자의 불투명한 이어가기 정보를 포함할 수 있으므로 잘라내거나 재생성하지 않는다.

`strict: true`, reasoning 아이템 재전송, 자동 잘라내기 등 이 연결이 구현하지 않은 옵션은 예산 예약 전에 거절한다. Gemini는 함수 도구의 `parallel_tool_calls: false`도 지원하지 않는다. 모델 컨텍스트 전체와 표준 최대 단가를 설정한다. Gemini 3.5 Flash-Lite는 사고 토큰을 출력에 포함해 계산하고, 예약 시 공개 출력 한도만큼 보수적으로 여유를 둔다. 두 어댑터 모두 모의 응답으로 검증했으며 실계정·실청구는 검증하지 않았다.

### Anthropic 서버용 OAuth

1. [Claude Console의 Workload Identity Federation](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation)에서 OIDC 발급자와 서비스 계정, 프로젝트에 사용할 워크스페이스의 연동 규칙을 만든다. 발급자에서 워크로드 전용 `subject`와 `audience`를 사용하고 규칙을 해당 워크스페이스에 제한한다.
2. 신뢰할 수 있는 런타임에서 갱신되는 OIDC 토큰 파일을 게이트웨이 API 프로세스에 읽기 전용으로 제공한다. 토큰을 콘솔에 붙여넣거나 `.env`에 넣지 않는다. 아래 설정은 **게이트웨이용** `.env` 또는 서버 환경에만 추가한 뒤 API를 다시 실행한다.

   ```dotenv
   CONNECTOR_ANTHROPIC_WORKLOADS='{"claude-prod":{"project":"00000000-0000-4000-8000-000000000001","organization":"00000000-0000-4000-8000-000000000002","rule":"fdrl_example","serviceAccount":"svac_example","workspace":"wrkspc_example","tokenFile":"/var/run/secrets/anthropic/token"}}'
   ```

   `project`는 Connector의 프로젝트 ID다. 이미 사용 중인 프로필을 다른 서비스 계정이나 결제 워크스페이스로 덮어쓰지 말고, 새 이름과 새 연결을 만든 뒤 모델에서 선택한다.
3. **텍스트 → Anthropic → 워크로드 ID로 연결 (OAuth)**에서 해당 프로필 이름(`claude-prod`)을 저장하고 모델의 공급자 연결로 선택한다. 콘솔의 설정 확인은 저장 상태만 확인하며 토큰 교환은 모델 호출 때 수행한다.

같은 프로필의 동시 호출은 토큰 교환을 공유한다. 짧은 수명의 액세스 토큰은 메모리에서만 재사용하며, 갱신 때 토큰 파일을 다시 읽는다. 프로필이 없거나 다른 프로젝트에 속했거나 토큰을 얻을 수 없으면 생성 전 실패하고 API 키로 전환하지 않는다. 개인 Claude 구독 로그인, Google 사용자 OAuth·Vertex 인증, OpenCode 커스텀 플러그인은 이 범위에 없다.

## OpenCode Go, Console, Mistral

| 콘솔의 공급자 | 등록할 키 | 제공 경로 |
| --- | --- | --- |
| **OpenCode Go** | Go 구독이 적용되는 [OpenCode Console API 키](https://opencode.ai/docs/console/harnesses#get-an-api-key) | [공식 Go API](https://opencode.ai/docs/console/go#endpoints). 예: `kimi-k3` |
| **OpenCode Console** | 종량제 크레딧을 사용할 OpenCode Console API 키 | [공식 종량제 API](https://opencode.ai/docs/console/api/inference). 예: `gpt-5.4-mini` |
| **Mistral** | Mistral Studio API 키 | [공식 Chat API](https://docs.mistral.ai/api/endpoint/chat). 게이트웨이가 Responses를 이 경로로 변환한다. 예: `mistral-large-latest` |

세 연결은 기존 `/v1/chat/completions`와 `/v1/responses`에서 텍스트·스트리밍·함수 도구를 제공한다. 해당 계정에서 사용 가능한 텍스트 모델 ID와 가격 상한을 등록한다. 무료 전용 모델, 임베딩, Decisions, 호스팅 도구는 범위 밖이다. `strict: true` 함수 도구는 지원하지 않는다.

**Go의 `x-opencode-session`:** OpenCode Go는 코딩 앱을 위한 서비스다. 요청마다 새 ID를 만드는 대신, 한 코딩 대화에 임의의 ID를 하나 만들고 후속 요청에 재사용한다. 게이트웨이는 ID를 프로젝트별로 변환해 전달하고 원문은 저장하지 않는다. 헤더가 빠지면 공급자를 호출하거나 예산을 예약하기 전에 `400 session_required`를 반환한다. 예를 들어 OpenAI SDK를 쓸 때는 다음과 같이 설정한다.

```ts
const client = new OpenAI({
  baseURL: "http://127.0.0.1:3000/v1",
  apiKey: process.env.CONNECTOR_API_KEY,
  defaultHeaders: { "x-opencode-session": codingConversationId },
});
```

**구독과 종량제는 자동 전환하지 않는다.** Connector는 Go 요청을 공식 Go 주소로만 보내고, 한도 초과 시 종량제 연결이나 다른 키로 재시도하지 않는다. 다만 OpenCode 서버의 [Extra Usage](https://opencode.ai/docs/console/go#usage-beyond-limits)가 켜져 있으면 OpenCode가 같은 워크스페이스의 크레딧을 차감할 수 있다. Go를 등록하기 전에 반드시 끈다. Connector는 이 원격 설정을 바꾸거나 검증하지 않는다.

OpenCode가 보고한 잔액 차감액은 `confirmed_microusd`에, 정가 기준 비용과 Go 구독 한도 차감은 `usage.provider_billing.list_microusd`와 `allowance_microusd`에 기록한다. 구독 내 사용의 **잔액 차감액 `$0`은 한도 미사용을 뜻하지 않는다.** Go 요청에 잔액 차감이 보고되면 콘솔에 표시한다. 비용을 확인할 수 없으면 예약을 유지한다. 새 연결은 모의 응답으로 검증했으며 실제 호출은 하지 않았다.

## 다음 단계

**서로 다른 두 규격으로 검증.** 승인된 호환 엔드포인트는 코드 변경 없이 연결 설정만으로, Gemini 네이티브처럼 다른 규격은 등록 정보와 어댑터 추가만으로 연결한다. 임의 URL에는 자격 증명을 보내지 않는다. 두 경우 모두 앱 코드는 변경하지 않고, 이후 공급자 추가마다 공통 API·워커·콘솔 분기나 DB 마이그레이션을 추가하지 않는 것이 목표다.

비용 단위는 공급자 API 형식에서 추정하지 않는다. 어댑터가 실제 사용량을 해석하고 등록된 단가로만 계산하며, 사용량이나 비용을 모르는 요청은 `0`으로 기록하지 않는다.
