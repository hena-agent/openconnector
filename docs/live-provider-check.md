# 실제 공급자 소액 검증

기본 `pnpm test`와 `pnpm test:browser`는 공급자를 모의하므로 과금되지 않는다. 아래의 `--accept-provider-charges` 명령만 실제 생성 요청을 보낸다.

## 준비

1. 전용 테스트 프로젝트에 회사 연결로 OpenAI·Seedream·ElevenLabs 모델을 등록한다. 공식 단가와 모델 한도를 적용하고, 프로젝트·워크스페이스 월 예산을 낮게 설정한다. 가능하면 공급자 계정에서도 지출 한도를 건다. 게이트웨이 예산은 등록 단가에 기반하므로 실제 청구액의 절대 상한은 아니다.
2. 루트에서 `pnpm dev`를 실행해 게이트웨이·워커·콘솔을 함께 시작한다. 미디어는 DB, 워커, 비공개 스토리지가 정상이어야 한다.
3. 테스트 프로젝트의 키를 `CONNECTOR_API_KEY` 환경변수에 넣는다. 공급자 키는 스크립트나 명령줄 인자로 전달하지 않는다. 게이트웨이 주소를 바꿨다면 `CONNECTOR_VERIFY_ORIGIN`에 `http://127.0.0.1:<포트>`를 지정한다(`/v1` 제외).

## 과금 없는 사전 확인

```sh
pnpm verify:live --check openai chat/primary
pnpm verify:live --check seedream image/primary
pnpm verify:live --check elevenlabs voice/primary
```

별칭은 테스트 프로젝트에 맞게 바꾼다. 이 단계는 회사 연결과 스토리지 상태만 확인한다. 공급자 자격 증명의 유효성이나 실제 생성 성공을 보장하지 않는다.

## 승인 후 실제 생성

아래 명령을 **한 줄씩 실행하고 결과를 확인**한다. 각각 텍스트 스트리밍 1회(최대 출력 32토큰), 2048×2048 이미지 1장, 짧은 한국어 MP3 1건을 요청한다.

```sh
pnpm verify:live --accept-provider-charges openai chat/primary
pnpm verify:live --accept-provider-charges seedream image/primary
pnpm verify:live --accept-provider-charges elevenlabs voice/primary
```

성공하면 응답 형식과 일치하는 사용량 기록을 확인하고 요청 ID, 사용량, `calculated_microusd`(계산 비용), `confirmed_microusd`(공급자 확인 비용)를 출력한다. `confirmed_microusd: null`은 청구액을 확인하지 못했다는 뜻이다. 생성 결과와 키 원문은 출력하지 않는다.

실패나 타임아웃도 과금될 수 있다. 자동 재시도는 하지 않는다. 다시 실행하기 전에 콘솔의 **사용량 및 예산**에서 해당 시각과 모델을 확인하거나, `/v1/usage`의 `id`를 출력된 요청 ID와 대조한다. 공급자 사용량도 확인한다. 재실행은 새 생성 요청이다.
