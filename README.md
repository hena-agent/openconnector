# OpenConnector

OpenConnector는 Disco에서 `main` 브랜치를 기준으로 배포합니다.

새 앱에서 게이트웨이 주소와 프로젝트 키를 설정해 텍스트, 이미지(Seedream), 음성(ElevenLabs)을 생성하는 내부용 게이트웨이입니다. 텍스트 공급자는 OpenAI, OpenRouter, Anthropic, Gemini, OpenCode Go, OpenCode Console, Mistral, DeepSeek, Groq, Google Vertex AI, Cerebras입니다. 운영 콘솔에서 공급자 연결, 앱 키·사용량·예산과 선택적인 BYOK를 관리합니다. 영상은 아직 구현되지 않았습니다.

## Disco 배포

Disco 프로젝트 `openconnector`의 `web` 서비스가 `connector.bvlt.run`에서 텍스트·판단 API와 콘솔을 제공합니다. 스토리지가 없는 경우 `GET /api/ready`의 `storage`는 `unconfigured`입니다.

Disco는 기본적으로 미디어 경로를 비활성화합니다. 비공개 S3 버킷과 접근 설정을 준비하고 `CONNECTOR_LLM_ONLY=0`을 명시하면 미디어 API(이미지·음성·작업)와 별도 워커 프로세스가 함께 시작됩니다. 이때 기존에 등록된 미디어 모델도 사용할 수 있으므로 프로젝트별 연결을 먼저 확인하세요. ChatGPT 이미지는 [추가 허용 설정](docs/openai-chatgpt-oauth.md#이미지-생성-및-편집-실험-기능)이 필요합니다.

- OpenAI SDK 주소: `https://connector.bvlt.run/api/v1` (`/v1`도 계속 지원)
- 콘솔 주소: `https://connector.bvlt.run/console`
- 랜딩과 사용 가이드: `https://connector.bvlt.run/` 및 `https://connector.bvlt.run/docs`
- Vercel AI SDK 가이드: `https://connector.bvlt.run/docs/ai-sdk`
- API 문서: `https://connector.bvlt.run/api/openapi.json`

기존 운영자 전용 콘솔(`ADMIN_AUTH_MODE=legacy`, 기본값)을 열려면 Cloudflare Access에서 `connector.bvlt.run/console`과 하위 경로를 보호하고, `hena.dev` 및 `ambivalent.dev` 이메일 도메인을 허용합니다. 기존 배포를 전환할 때는 배포 전에 같은 Access 앱에 `/console`과 하위 경로를 추가해 기존 AUD를 유지하세요. Disco의 `openconnector` 프로젝트에는 `ADMIN_ORIGIN=https://connector.bvlt.run`, `ADMIN_ACCESS_ISSUER`(예: `https://팀이름.cloudflareaccess.com`), `ADMIN_ACCESS_AUDIENCE`(Access 앱의 AUD), `ADMIN_DATABASE_URL`을 설정합니다. 이 모드에서 Access 설정이 없으면 콘솔 경로는 열리지 않습니다. 원격 콘솔에서 연결한 ChatGPT 플랜 모델을 API에서도 사용하려면 `CONNECTOR_CHATGPT_HOSTED=1`을 설정합니다. 기기 코드 로그인은 별도 클라이언트 ID 없이 Codex device public client를 사용합니다.

공개 랜딩과 문서는 Disco 웹 프록시에서 제공하며 로컬 API나 별도 로컬 콘솔에는 포함되지 않습니다. 기존 `/admin` 북마크는 같은 하위 경로의 `/console`로 이동합니다.

Disco의 legacy 모드에서 `CONNECTOR_ADMIN_TOKEN`은 선택 사항입니다. 설정하면 Access 인증 후 토큰 입력 화면이 표시되고, 비워두면 Access 인증만으로 콘솔에 들어갑니다. 공급자 연결을 콘솔에서 저장할 경우 `CONNECTOR_ADMIN_COMPANY_KEY`는 API의 암호화 키와 일치해야 합니다.

### 초대 전용 콘솔

1. `pnpm db:migrate`로 인증 테이블을 만든 뒤 `ADMIN_AUTH_MODE=invite`, `ADMIN_ORIGIN`(HTTPS, `/console` 제외), `ADMIN_DATABASE_URL`, `ADMIN_AUTH_SECRET`(`openssl rand -hex 32`), `ADMIN_MAIL_FROM`, `ADMIN_RESEND_API_KEY`를 설정합니다. Resend에서 발신 도메인을 인증하고 로그인 링크의 클릭 추적은 끄세요. Disco에서 외부 사용자를 초대할 때는 Cloudflare Access는 기존 운영자 전용 호스트에서 사용하고, 초대 전용 호스트의 `/console` 및 하위 경로에는 적용하지 않습니다.
2. DB 운영자 권한으로 기존 워크스페이스의 첫 소유자 초대를 등록합니다. 해당 주소로 콘솔에서 로그인 링크를 직접 요청한 뒤 로그인하여 초대를 수락하세요.

   ```sql
   INSERT INTO console_workspace_invitations (workspace_id, email, role)
   VALUES ('<기존 워크스페이스 UUID>', lower('<소유자 이메일>'), 'owner');
   ```

3. 소유자는 **워크스페이스 → 팀원 관리**에서 관리자나 조회 전용 팀원을 초대하고, **공급자 및 모델**에서 자기 워크스페이스의 공급자 연결과 모델 단가를 관리할 수 있습니다. 소유자는 워크스페이스·프로젝트 예산도 설정하고, 관리자는 프로젝트와 프로젝트 API 키를 관리합니다. 배포 서버의 공용 워크로드 자격 증명을 새 연결에 할당하는 작업은 운영자 전용 콘솔에서 합니다. 멤버 제거는 콘솔 권한을 철회합니다. 팀원이 보관한 프로젝트 API 키는 필요하면 별도로 폐기하세요.

공개 가입을 열려면 `ADMIN_ALLOW_SIGNUP=true`도 설정하세요. 로그인 화면의 **회원가입**에서 이메일을 인증하면 새 워크스페이스의 소유자가 됩니다. 기존 팀에서 유효한 초대를 받은 주소는 새 워크스페이스 생성 대신 받은 초대로 연결됩니다. 신규 워크스페이스에는 공급자 키를 연결하지 않으며 초기 예산은 $0입니다. 소유자는 프로젝트 생성 시 월 예산(기본 $10)을 입력하고 **사용량 및 예산**에서 워크스페이스 한도도 설정하세요. 관리자가 만든 프로젝트는 소유자가 예산을 설정할 때까지 $0으로 시작합니다.

Disco 마이그레이션은 `ADMIN_DATABASE_URL`로 접속하는 역할에 인증 테이블 권한을 적용합니다. 수동 배포에서는 `ADMIN_AUTH_MODE=invite`와 `ADMIN_DATABASE_URL`을 설정한 상태에서 DB 소유자 권한으로 `pnpm db:migrate`를 실행하세요. 공개 가입을 열 때는 마이그레이션에도 `ADMIN_ALLOW_SIGNUP=true`를 전달합니다. 발송 시도는 UTC 하루 기준으로 가입 링크 30회, 로그인 링크 50회, 팀 초대 20회로 제한되며, 같은 주소의 가입·로그인 링크는 1분에 한 번만 요청할 수 있습니다.

로컬에서 초대를 시험할 때는 `pnpm dev:console`을 사용하고, `ADMIN_MAIL_SMTP_URL=smtp://127.0.0.1:1025`로 Mailpit에 연결합니다. SMTP 설정이 있으면 Resend보다 우선합니다.

이메일 인증을 마친 사용자는 콘솔 상단 **계정**에서 비밀번호를 설정하고 이후 비밀번호로 로그인할 수 있습니다. 로그인 화면의 **비밀번호를 잊으셨나요?**에서 재설정 메일을 요청할 수 있습니다. 로그인 링크와 재설정 링크는 같은 발송 한도를 사용합니다.

메일을 받지 못하는 기존 사용자의 신원을 운영자가 별도로 확인한 경우, 기존 계정에 10분짜리 일회성 재설정 링크를 발급할 수 있습니다. 아래 예시에서 원본 토큰은 로컬에만 두고, 해시만 Disco에 전달합니다.

```sh
token=$(openssl rand -hex 32)
digest=$(printf 'reset-password:%s' "$token" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')
disco run 'sh -c '\''export DATABASE_URL="${MIGRATION_DATABASE_URL:-$DATABASE_URL}"; exec node apps/api/dist/src/cli.js console-recover "$1" "$2"'\'' sh owner@example.com '"$digest" \
  --project openconnector --service web
printf 'https://connector.bvlt.run/console/ko/reset-password#%s\n' "$token"
```

출력된 URL은 지정한 사용자에게만 전달합니다. 이 절차는 이메일을 인증하고 워크스페이스에 가입한 기존 계정에만 적용되며, 새 계정이나 멤버십을 만들지 않습니다.

## 로컬 실행

Node.js 22+, `package.json`에 지정된 pnpm 버전, Docker Compose가 필요합니다.

### 공급자 API 키로 빠르게 시작하기

```sh
pnpm install
pnpm setup:local
docker compose up -d --wait db storage
pnpm db:migrate
pnpm storage:init
pnpm dev
```

`setup:local`은 새 로컬 환경에만 `.env`와 `.env.admin`을 생성합니다. 암호화 키와 관리자 토큰은 랜덤으로 만들고 터미널에는 출력하지 않습니다. 기존 환경 파일은 덮어쓰지 않습니다.

초기 설정 이후에는 루트에서 `pnpm dev`만 실행하면 Turbo가 API·미디어 워커·콘솔을 함께 띄웁니다. PostgreSQL과 스토리지는 Docker Compose에서 실행합니다. `pnpm dev:all`은 같은 명령의 별칭입니다.

- API: `http://127.0.0.1:3000` · [OpenAPI 명세](http://127.0.0.1:3000/openapi.json)
- 콘솔: `http://connector.localhost:3040` · 기본값은 `.env.admin`의 `CONNECTOR_ADMIN_TOKEN`으로 로그인

단일 운영자 셀프호스트에서 로그인 없이 쓰려면 `.env.admin`에 `ADMIN_AUTH_MODE=local`을 설정하세요. 콘솔은 기본값인 `127.0.0.1`에 직접 바인딩해야 하며 공개 리버스 프록시에는 연결하지 않습니다.

콘솔과 API는 공급자 키 없이 켜집니다. **기본 워크스페이스 만들기 → 공급자 및 모델에서 회사 키와 모델 등록 → 프로젝트 추가 → 프로젝트 API 키 발급** 순서로 설정합니다. 같은 워크스페이스의 프로젝트가 모델과 기본값을 공유하며, API 키·예산·사용량은 프로젝트별로 관리합니다. 기존 프로젝트의 모델과 호출 ID는 그대로 작동합니다. 기존 프로젝트 전용 모델을 다른 프로젝트에도 제공하려면 **프로젝트 전용 설정 → 워크스페이스에 추가**를 선택하세요. 저장된 연결을 그대로 사용합니다. 상단에서 한국어·영어를 전환하고, 환경 설정에서 API 주소와 서비스 상태를 확인할 수 있습니다. **이 로컬 경로에는 KMS·Cloudflare·BYOK 설정이 필요하지 않습니다.**

프로젝트 API 키를 발급할 때 용도를 구분할 수 있는 이름을 선택적으로 입력할 수 있습니다. 이름을 비워도 발급되며 기존 키에는 영향이 없습니다. 키 원문은 발급 직후에만 표시됩니다.

OpenRouter는 **공급자 및 모델 → 텍스트 → OpenRouter**에서 추가합니다. OpenRouter에서 발급받은 API 키, 모델 ID, 모델 페이지의 공급자 엔드포인트 슬러그가 필요합니다. [지원 범위와 예산 설정](docs/provider-architecture.md#openrouter)을 먼저 확인하세요.

Anthropic과 Gemini도 **텍스트**에서 연결합니다. 두 공급자 모두 `/v1/chat/completions`와 `/v1/responses`에서 텍스트·스트리밍·함수 도구를 지원합니다. Anthropic은 API 키와 [서버용 OAuth 워크로드 ID](docs/provider-architecture.md#anthropic과-gemini), Gemini는 API 키를 지원합니다.

**OpenCode Go**, **OpenCode Console**(종량제), **Mistral**도 **텍스트**에서 연결합니다. Go는 코딩 앱 전용이며 같은 대화의 모든 요청에 `x-opencode-session` 헤더가 필요합니다. [연결 방법과 결제 차이](docs/provider-architecture.md#opencode-go-console-mistral)를 참고하세요.

**DeepSeek**, **Groq**, **Cerebras**는 각 공급자의 API 키로 직접 연결합니다. **Google Vertex AI**는 Gemini API 키 연결과 별개로 [서버의 Google Cloud 워크로드 프로필](docs/opencode-provider-parity.md#google-vertex-ai)을 사용합니다. [지원 모델 및 OpenCode V2 대조](docs/opencode-provider-parity.md)를 참고하세요.

OpenAI API 키와 별도로 **[ChatGPT OAuth 연결](docs/openai-chatgpt-oauth.md)**을 사용할 수 있습니다. 워크스페이스 화면에서 기기 코드로 연결하면 같은 워크스페이스의 프로젝트가 연결과 모델을 함께 사용합니다. 계정을 여러 개 등록해 연결마다 이름을 붙이고 나중에 변경할 수 있습니다. 로컬 콘솔은 브라우저 로그인도 지원합니다. ChatGPT OAuth는 명시적으로 등록한 워크스페이스·프로젝트에서만 사용하며 API 키 결제로 자동 전환하지 않습니다.

텍스트 모델의 대표 호출 ID는 `openai/gpt-6.2-sol`, `google/gemini-2.5-flash-lite`처럼 `공급자/모델`입니다. 기존 설정에도 충돌하지 않는 경우 대표 ID가 추가됩니다. 기존 호출 ID는 계속 같은 연결을 사용합니다. OpenAI API 키와 ChatGPT OAuth는 같은 `openai/` 이름을 사용하며, 하나의 ID는 한 연결에만 속합니다.

로컬 추론 서비스는 아직 지원하지 않습니다. [로컬 모델 연동 후보와 검증 기준](docs/local-model-integrations.md)을 참고하세요.

### OpenAI 연결 만들기

이미 빠른 시작을 실행했다면 `.env`에 OpenAI 설정을 추가하고 `pnpm db:provision`만 실행하면 됩니다. 텍스트 API만 별도로 실행하려면 아래 절차를 사용합니다.

```sh
pnpm install
docker compose up -d --wait db
cp .env.example .env
openssl rand -hex 32
```

`.env`의 `CONNECTOR_ENCRYPTION_KEY`에 생성한 값을 설정합니다. `OPENAI_API_KEY`, 공식 Chat Completions 호환 모델 ID, 그리고 해당 모델의 **토큰 한도와 USD 단가**를 채웁니다. `PRICE_VERSION`에는 단가 기준일이나 내부 버전을 적습니다. 기본 예산은 워크스페이스 $25, 프로젝트 $10입니다.

```sh
pnpm db:migrate
pnpm db:provision
pnpm dev:llm
```

`db:provision`은 새 프로젝트와 회사 OpenAI 연결을 만들고 `projectKey`를 한 번만 출력합니다. 기존 워크스페이스에 프로젝트를 추가할 때는 `WORKSPACE_ID`를 설정합니다. 프로비저닝이 끝나면 `.env`에서 `OPENAI_API_KEY`를 제거할 수 있습니다. `CONNECTOR_ENCRYPTION_KEY`는 저장된 공급자 키를 복호화하는 데 필요하므로 안전하게 보관합니다.

`pnpm dev:llm`은 텍스트 API만 띄웁니다. 이미지·음성·작업 경로는 등록되지 않고, `/v1/models`에도 텍스트 모델만 표시됩니다. 스토리지, 미디어 워커, 콘솔은 필요하지 않습니다. 빌드된 API에서도 `CONNECTOR_LLM_ONLY=1`로 같은 모드를 켤 수 있습니다.

### 이미지와 음성 활성화

`.env`에서 예제의 `S3_*` 설정을 활성화하고, `PROJECT_ID`에 위에서 출력된 `projectId`를 넣습니다. 같은 프로젝트 키로 세 가지 기능을 호출할 수 있습니다. 각 공급자 설정에는 실제 계정의 모델과 단가를 넣습니다.

- **Seedream:** [BytePlus ModelArk 싱가포르 리전](https://docs.byteplus.com/en/docs/modelark/image-generation-api)의 모델 또는 엔드포인트 ID를 사용합니다. MVP는 텍스트에서 `2048x2048` 한 장을 생성하며 참조 이미지, 배치, 편집은 지원하지 않습니다. `SEEDREAM_USD_PER_IMAGE`에는 해당 해상도 한 장의 [단가](https://docs.byteplus.com/en/docs/modelark/model-pricing)를 넣습니다.
- **ElevenLabs:** [공식 TTS API](https://elevenlabs.io/docs/api-reference/text-to-speech/convert)를 사용합니다. 음성 ID와 앱에서 사용할 별칭(예: `narrator-ko`)을 설정합니다. `ELEVENLABS_USD_PER_COST_UNIT`은 공급자가 보고하는 `character-cost` 단위당 USD 환산값입니다. 설정한 모델과 계정의 과금 상한이 `ELEVENLABS_MAX_COST_UNITS_PER_BYTE` 이내인지 확인해야 합니다.

```sh
docker compose up -d storage
pnpm storage:init
pnpm db:migrate
pnpm db:configure-media seedream
pnpm db:configure-media elevenlabs
pnpm dev:media
```

`pnpm dev` 실행 중이면 새로 시작할 필요가 없습니다. 텍스트 API만 실행 중이라면 종료한 뒤 `pnpm dev`로 함께 띄우거나, 콘솔 없이 `pnpm dev:media`를 사용합니다. API와 워커는 별도 프로세스로 실행됩니다. 필요 기능만 설정할 수 있으며, 설정 후 공급자 키는 런타임 `.env`에서 제거할 수 있습니다. 외부 S3를 쓰는 경우 클라이언트가 접근 가능한 엔드포인트와 비공개 버킷을 사용하세요. 다운로드 링크는 5분에 만료되고, 저장된 파일의 보관 기간은 버킷 수명 주기로 별도 관리합니다.

### 운영 콘솔과 BYOK

`pnpm setup:local`로 `.env.admin`을 만든 경우 아래 수동 생성 단계는 건너뜁니다. `pnpm dev`에는 콘솔도 포함됩니다.

```sh
cp .env.admin.example .env.admin
chmod 600 .env.admin
openssl rand -hex 32
```

위 명령은 안전한 임의 토큰을 만드는 예시입니다. `.env.admin`의 `CONNECTOR_ADMIN_TOKEN`에는 16진수가 아닌 값도 사용할 수 있습니다. 이 공유 토큰은 로컬 개발 콘솔용이며, 공개 운영 환경의 인증 수단으로 사용하지 마세요.

```sh
pnpm db:migrate
pnpm dev:console
```

브라우저에서 `http://connector.localhost:3040`을 열고 토큰으로 로그인합니다. `127.0.0.1` URL이나 다른 Host 이름으로는 접근할 수 없습니다. 콘솔은 회사 비용과 예약액, 최근 요청, 앱 키 발급·폐기, 관리 변경 기록을 제공합니다.

Next.js App Router 콘솔은 `apps/console`에 있습니다. `/ko`와 `/en`은 같은 기능을 제공합니다. `pnpm --filter @connector/console start`로 빌드된 콘솔을 실행할 때 공급자 연결 정보를 저장하려면 콘솔의 `CONNECTOR_ADMIN_COMPANY_KEY`를 런타임 `CONNECTOR_ENCRYPTION_KEY`와 일치하도록 설정합니다. 분리된 DB 역할을 사용할 때는 기존 역할 스크립트에 이어 [`ops/postgres-console-setup.sql`](ops/postgres-console-setup.sql), [`ops/postgres-provider-connections.sql`](ops/postgres-provider-connections.sql), [`ops/postgres-workload-identity.sql`](ops/postgres-workload-identity.sql)을 적용하세요.

**BYOK는 기본적으로 꺼져 있습니다.** 필요할 때만 [Cloudflare Workers Free 설정](docs/byok-security.md#선택-사항-cloudflare-workers-free)을 따라 활성화하세요. Worker에는 공급자 키를 보내지 않고, 콘솔과 API·워커의 토큰을 분리합니다. 회사 키와 관리 콘솔에는 Cloudflare 계정이 필요하지 않습니다.

## 첫 호출

`CONNECTOR_API_KEY`에는 위에서 발급받은 프로젝트 키를 설정합니다. OpenAI SDK, Pi, OpenCode에서 주소는 `http://127.0.0.1:3000/v1`입니다. 별도 SDK가 필요하지 않습니다. [클라이언트 설정과 지원 범위](docs/sdk-compatibility.md)를 참고하세요. 다음 생성 요청은 실제 OpenAI 사용량에 포함됩니다.

관리 콘솔의 **API 키 → 빠른 시작**에서도 현재 프로젝트의 API 주소와 기본 모델을 반영한 텍스트·이미지·음성·판단 `curl` 예제를 복사할 수 있습니다. 예제에는 키 원문을 넣지 않습니다.

```sh
curl -NsS http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer $CONNECTOR_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"한국어로 짧게 인사해 줘."}],"stream":true,"max_completion_tokens":64}'
```

HTTP 요청에서 `model`을 생략하면 프로젝트 기본 모델을 사용합니다. SDK가 `model`을 요구하면 `chat/primary` 또는 프로젝트의 실제 모델 ID를 넣습니다. Chat Completions와 Responses에서 텍스트, 함수 도구 호출과 결과, 스트리밍을 지원합니다. ChatGPT 구독 텍스트는 Responses 스트리밍만 지원합니다. Responses의 `image_generation` 도구는 지원하지 않습니다.

### TypeSafe Jev 판단

콘솔의 **공급자 → 판단**에서 TypeSafe API 키로 `jev-1.14.0`을 등록하거나, 기존 OpenRouter 연결을 선택해 `typesafe/jev-1.14`를 등록합니다. 입력 단가는 공급자의 현재 단가를 확인해 저장합니다. 두 연결 모두 기존 프로젝트 키와 같은 경로를 사용합니다.

```sh
curl -sS --fail-with-body http://127.0.0.1:3000/v1/decisions \
  -H "Authorization: Bearer $CONNECTOR_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "decision/primary",
    "state": "구독 요금이 두 번 청구됐어요.",
    "questions": {
      "billing": {"type": "noul", "instructions": "결제 관련 문의인가요?"}
    }
  }'
```

`answers.billing.noul`은 ‘예’의 확률입니다. `choice`는 후보 중 하나를 고르고, `score`는 순서가 있는 기준으로 점수를 매깁니다. `model`을 생략하면 판단 기본 모델을 사용합니다. 호출 후 콘솔의 **사용량**에서 토큰과 비용 상태를 확인할 수 있습니다. 이 요청은 선택한 공급자 계정에 과금될 수 있습니다.

### 이미지와 음성

OpenAI SDK의 `images.generate()`는 이미지 결과를, `audio.speech.create()`는 MP3 데이터를 받습니다. 두 표준 경로에서 작업 ID를 성공 응답으로 반환하지 않습니다.

기본 이미지 공급자는 Seedream입니다. [ChatGPT 기기 코드 이미지 생성·편집](docs/openai-chatgpt-oauth.md#이미지-생성-및-편집-실험-기능)은 별도 허용한 프로젝트에서 명시적 별칭(`image/chatgpt`)으로만 호출합니다. 실제 구독 백엔드 호환성은 미검증이며 기본값은 비활성입니다.

```ts
import OpenAI from "openai";

const ai = new OpenAI({
  baseURL: "http://127.0.0.1:3000/v1",
  apiKey: process.env.CONNECTOR_API_KEY,
});

const image = await ai.images.generate({
  model: "image/primary",
  prompt: "A small ceramic lamp on a workshop table",
});
const speech = await ai.audio.speech.create({
  model: "voice/primary",
  voice: "narrator-ko",
  input: "안녕하세요.",
});
```

### 비동기 이미지와 음성 작업

**기존 호출 이전:** `/v1/images/generations` 또는 `/v1/audio/speech`에서 `202`와 작업 ID를 받던 코드는 각각 `/v1/jobs/images`, `/v1/jobs/speech`로 주소를 바꾸면 됩니다. 요청 본문, 필수 `Idempotency-Key`, 작업 조회 경로는 이전과 같습니다.

아래 요청은 활성화한 제공자 계정에 과금될 수 있습니다.

```sh
IMAGE_REQUEST_KEY=$(openssl rand -hex 16)
SPEECH_REQUEST_KEY=$(openssl rand -hex 16)

curl -sS http://127.0.0.1:3000/v1/jobs/images \
  -H "Authorization: Bearer $CONNECTOR_API_KEY" \
  -H "Idempotency-Key: $IMAGE_REQUEST_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"A small ceramic lamp on a workshop table"}'

curl -sS http://127.0.0.1:3000/v1/jobs/speech \
  -H "Authorization: Bearer $CONNECTOR_API_KEY" \
  -H "Idempotency-Key: $SPEECH_REQUEST_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"input":"안녕하세요. 음성 생성 테스트입니다.","voice":"narrator-ko"}'
```

두 작업 등록 요청은 `202`와 작업 `id`를 반환합니다. 같은 프로젝트에서 실패 여부를 모르는 전송을 다시 시도할 때는 **같은 키와 본문**을 사용합니다. 같은 키에 다른 본문을 보내면 `409 idempotency_conflict`를 반환합니다. 이 두 작업 등록 경로는 OpenConnector의 확장입니다.

```sh
curl -sS "http://127.0.0.1:3000/v1/jobs/$JOB_ID" -H "Authorization: Bearer $CONNECTOR_API_KEY"
```

응답의 `status`가 `queued` 또는 `running`이면 잠시 뒤 다시 조회합니다. `succeeded` 상태의 `result.url`에서 이미지·MP3를 받습니다. 만료된 링크는 같은 작업을 다시 조회해 갱신합니다. `failed` 상태는 `error.code`를 반환하며 워커는 과금 여부가 불명확한 요청을 자동 재시도하지 않습니다.

### 모델과 사용량 조회

```sh
curl -sS http://127.0.0.1:3000/v1/models -H "Authorization: Bearer $CONNECTOR_API_KEY"
curl -sS http://127.0.0.1:3000/v1/usage -H "Authorization: Bearer $CONNECTOR_API_KEY"
curl -sS http://127.0.0.1:3000/openapi.json
```

`/v1/usage`는 프로젝트의 최근 50건을 반환합니다. 비용은 문자열 형태의 정수 USD 마이크로 단위입니다(`1000000` = $1). `reserved_microusd`는 예약액, `calculated_microusd`는 사용량과 등록 단가로 계산한 값입니다. `confirmed_microusd`에는 OpenRouter나 OpenCode가 응답에서 확인해 준 차감액을 기록합니다. OpenCode Go의 구독 한도 사용액과 정가 기준 비용은 별도의 `usage.provider_billing`에 표시합니다. `routing_target`은 예약에 사용한 엔드포인트 슬러그 또는 `null`입니다. 공급자 청구서와의 자동 대사는 지원하지 않습니다.

콘솔의 **사용량 및 예산**에서는 모델 ID·상태·결제 주체로 조건에 맞는 최근 50건을 조회하고 요청 ID를 복사할 수 있습니다. 필터는 목록에만 적용되며 월 예산 합계는 바뀌지 않습니다.

## 예산 동작

- 월 경계는 UTC입니다. 회사 연결은 워크스페이스와 프로젝트 예산을 동시에 확인합니다.
- 프로젝트 또는 워크스페이스의 월 한도가 $0이거나 예약액을 포함한 잔액이 소진되면 모든 새 생성·판단 요청을 `402 budget_exceeded`로 차단합니다. 예: `{"error":{"code":"budget_exceeded","message":"Project budget is set to $0.","type":"budget_exceeded"}}`. ChatGPT 구독과 BYOK도 차단 대상이지만 회사 예산을 차감하지 않습니다. 사용량·기존 작업 조회는 가능합니다.
- OpenAI는 모델 컨텍스트 한도와 요청 출력 상한을 적용해 보수적으로 예약합니다. Seedream은 이미지 한 장, 음성은 입력 바이트 수와 설정된 최대 비용 단위에 맞춰 예약합니다. 예약액이 잔액보다 크면 `402 budget_exceeded`로 차단합니다. 설정한 모델 한도와 단가가 정확하다는 전제이며 공급자 청구서와의 일치를 보장하지 않습니다.
- 공급자의 사용량을 받으면 등록된 단가로 정산합니다. 불명확한 실패는 예약을 유지합니다. 미접수 이미지·음성 작업은 최대 1시간 또는 그달 말까지 대기한 뒤 예약을 풀고, 이미 시작한 작업이 중단되면 재시도하지 않습니다. OpenAI 프로세스 중단 건은 `pending`으로 남습니다. 자동 청구 대사는 아직 없습니다.

## 개발과 검증

다음 개발 작업과 완료 기준은 [개발 TODO](docs/roadmap.md)를 참고하세요.

```sh
pnpm build
pnpm test
pnpm test:public
TEST_DATABASE_URL=postgres://connector:connector@127.0.0.1:55432/connector pnpm test
TEST_S3_ENDPOINT=http://127.0.0.1:59000 pnpm test
```

DB 통합 테스트는 지정된 데이터베이스에 임시 스키마를 만들고 제거합니다. S3 통합 테스트는 `pnpm storage:init`으로 준비한 로컬 Compose 버킷을 대상으로 합니다. 공급자 응답은 모두 모의하므로 API 키나 유료 호출이 필요하지 않습니다.
