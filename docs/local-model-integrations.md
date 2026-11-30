# 로컬 모델 연동 후보

이 문서는 OpenConnector에서 **내 컴퓨터 또는 자체 서버의 추론 서비스를 연결하기 위한 후보 목록**이다. 아래 제품을 현재 지원한다는 뜻은 아니다. 모델, 모델을 실행하는 런타임, HTTP API를 제공하는 서버는 서로 다르다. 예를 들어 Llama·Qwen은 모델이고 Ollama·LM Studio는 이를 실행하는 도구다.

## 텍스트

| 범주 | 연결 후보 | 참고 |
| --- | --- | --- |
| 개인 컴퓨터 | Ollama, LM Studio, llama.cpp (`llama-server`), Jan, GPT4All, KoboldCpp, text-generation-webui, Docker Model Runner | 모델 검색과 OpenAI 호환 API 제공 여부는 제품·버전별로 확인한다. |
| GPU 서버 | vLLM, SGLang, NVIDIA TensorRT-LLM / NIM, Hugging Face TGI, LMDeploy, Ray Serve LLM | 모델과 배포 설정에 따라 스트리밍·함수 도구·멀티모달 지원이 다르다. |
| 하드웨어 특화 | MLX LM, oMLX, MLC LLM, OpenVINO Model Server, Lemonade | 일부는 별도 HTTP 서버 또는 래퍼가 필요하다. |
| 통합 서버 | LocalAI, Xinference | 텍스트 이외의 기능도 제공할 수 있으나 설치된 백엔드와 설정에 따라 다르다. |

[OpenCode V2는 Ollama, LM Studio, vLLM의 모델 검색을 지원한다.](https://opencode.ai/docs/providers#runtimes) OpenConnector에서도 각 서버의 고유한 검색 방식은 별도 검증하고, 공통 요청 변환은 재사용할 수 있다. OpenAI 호환이라는 이유만으로 Responses API, 함수 도구, 스트리밍 사용량까지 같다고 가정하지 않는다.

## 이미지와 영상

| 분야 | 연결 후보 | 참고 |
| --- | --- | --- |
| 이미지 생성·편집 | ComfyUI, AUTOMATIC1111, Forge, SD.Next, InvokeAI, stable-diffusion.cpp, 자체 Diffusers 서버 | Stable Diffusion, SDXL, FLUX 등은 모델이다. 서버별 생성·결과 API를 확인한다. |
| 영상 생성 | ComfyUI 영상 워크플로, 자체 Diffusers 서버 | Wan, HunyuanVideo, LTX-Video 등의 워크플로가 후보이며 OpenConnector의 영상 공개 API도 별도로 필요하다. |

[ComfyUI](https://docs.comfy.org/development/comfyui-server/comms_routes)는 워크플로 제출, 큐, 결과 조회를 별도 경로로 제공한다. 임의 워크플로를 클라이언트가 실행하게 하지 않고 운영자가 검토·등록한 워크플로와 허용 입력만 노출해야 한다. 모델 설치나 실행, 외부 노드 호출에는 별도 운영·보안 검토가 필요하다.

## 음성

| 분야 | 연결 후보 | 참고 |
| --- | --- | --- |
| 음성 합성 (TTS) | Piper, Kokoro, MeloTTS, XTTS, F5-TTS, Chatterbox, Qwen3-TTS, VibeVoice | 모델에 따라 서버 래퍼가 필요하다. 음성·언어, 한국어 지원, 출력 포맷은 개별 검증한다. |
| 받아쓰기 (STT) | whisper.cpp, faster-whisper, WhisperX, NVIDIA NeMo/Parakeet, sherpa-onnx, Vosk | 타임스탬프·화자 분리·실시간 지원은 엔진마다 다르다. OpenConnector에는 받아쓰기 공개 API가 아직 없다. |

## 검색·문서·오디오

| 분야 | 연결 후보 | 참고 |
| --- | --- | --- |
| 임베딩·재정렬 | Ollama, llama.cpp, LocalAI, Hugging Face TEI, Infinity, 자체 Sentence Transformers 서버 | BGE·E5 등 모델로 벡터 생성 또는 재정렬. 별도 공개 API가 필요하다. |
| OCR·문서 파싱 | PaddleOCR, Tesseract, Surya, Docling, MinerU | 이미지·PDF 추출. 입력 크기와 파일 보관 정책, 별도 API가 필요하다. |
| 음악·효과음 | ACE-Step, MusicGen, Stable Audio Open | 별도 서버 또는 워크플로와 공개 API가 필요하다. |

## 연동 원칙과 검증

- 프로젝트별로 연결과 모델을 등록하고, 로컬 서버가 꺼져 있으면 오류를 반환한다. 클라우드 공급자나 다른 결제 계정으로 자동 전환하지 않는다.
- 처음에는 관리자 설정의 루프백 주소만 허용한다. 원격 서버 지원은 인증, 주소 검증, 네트워크 접근 제어와 SSRF 방어를 별도로 설계한다. 임의의 앱 요청에 있는 URL로 접속하지 않는다.
- 실제 서버와 모델을 지정해 모델 목록, JSON·스트리밍, 취소, 사용량과 지원하는 함수 도구 왕복을 검증한다. 지원하지 않는 옵션은 요청 전에 명시적으로 거절한다.
- 로컬 실행은 외부 API 청구액과 구분한다. 서버가 제공한 토큰·이미지·문자 사용량은 기록하고, 알 수 없는 비용이나 사용량을 `0`으로 만들지 않는다. 하드웨어·전력 비용과 유료 원격 서버 가능성도 별도로 표시한다.
- 구현 우선 후보는 **Ollama·LM Studio·vLLM 텍스트 검색 및 호출**, 이후 **ComfyUI 이미지 워크플로**다. 나머지는 실제 사용 환경과 API 계약을 확인한 뒤 독립적으로 추가한다.
