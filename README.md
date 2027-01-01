# ds-worker

[English](README.en.md) · **한국어**

`ds-worker` v3는 코딩 에이전트(Claude Code, Codex, Antigravity `agy` / Gemini CLI 등)가 작은 작업을 로컬 모델 서버나 OpenAI 호환 API에 위임하는 **Node.js CLI**입니다.

OpenCode, `curl`, `pi` 포크/SDK에 전혀 의존하지 않으며 공식 `pi`(`~/.pi/`)와 완전히 분리됩니다.

```mermaid
flowchart LR
  A["코딩 에이전트 (Supervisor)<br>결정하고 확인"] -- 작은 일 하나 --> B["ds-worker Head<br>(Node.js fetch/SSE)"]
  B -- HTTP/SSE --> M["로컬 모델 / OpenAI 호환 API<br>(선택적 API 키)"]
  B -- "stdin/fd JSON IPC" --> H["ds-worker Hands<br>활성화 시 Seatbelt / bwrap"]
  H -- "worker 전용" --> W["작업 복사본 (work/)"]
  B -- "보고서, JSON v2, 패치, verify 결과" --> A
  A -- "검토 후 ds-worker apply" --> D["내 폴더"]
```

## 핵심 특징

- **런타임 npm 의존성 0개**. 컴파일된 `skills/worker/lib/**/*.mjs`가 포함되어 일반 사용자는 `npm install`이나 TypeScript 빌드가 필요 없습니다.
- **OS 샌드박스**. macOS는 Seatbelt가 기본으로 켜지고 Linux/WSL2는 기본값이 `off`입니다. Linux/WSL2에서는 설정 파일에 `DS_WORKER_SANDBOX=on`을 지정해 `bwrap`을 사용합니다. 네이티브 Windows는 OS 샌드박스가 없고 `on`을 지원하지 않습니다. **`off`이면 `--verify`를 포함해 파일 시스템과 네트워크 접근을 OS 샌드박스로 제한하지 않습니다.**
- **통일된 URL + 선택적 API 키**: 로컬 모델이면 API 키를 비워두고, 외부 API면 `DS_*_API_KEY_ENV`(권장) 또는 `0600` 설정 파일의 직접 키를 사용합니다.
- **5개 역할 개별 오버라이드**: `EXPLORER | REVIEWER | WORKER | CRITIC | DIRECT` 전부 기본 프로필을 상속하며 역할별로 모델·엔드포인트·effort·예산을 따로 지정할 수 있습니다. `DS_WIRE=chat`(OpenAI 호환)과 `DS_WIRE=anthropic`(Anthropic Messages API, 공식 및 커스텀 호환 엔드포인트)은 5개 역할 모두에서 지원되며, `DS_WIRE=responses`는 0-도구 역할(`critic`, `direct`)에서만 지원됩니다.
- **자동 `reasoning_effort` 폴백**: `local` 프리셋은 기본값으로 `DS_EFFORT=max`를 설정하며, 로컬 서버(vLLM, SGLang, llama.cpp 등)가 `reasoning_effort`를 HTTP `400`/`422`로 거부하면 해당 파라미터를 자동으로 제거해 재시도합니다(`ds-doctor --probe-effort`로 사전 확인 가능).
- **원자적 결과 스테이징 및 워크스페이스 무결성**: 모든 실행은 잠금을 해제하기 전에 결과를 원자적으로 스테이징(`.result.staged.json` → `result.json`)하며, `ds-worker apply`는 기준 해시(base hash) 검증·고정 디스크립터·보존형 rescue 아카이브로 동시 편집 및 심볼릭 링크 교체(TOCTOU) 경합을 방어합니다.
- **시크릿 자동 마스킹 및 안전한 자격증명 처리**: API 키와 일반 자격증명 패턴(`Bearer`, `sk-`, `fw_`, `ghp_` 등)은 JSON 구조를 보존한 채 로그·오류·JSON 출력·`/models` 프로브·`ds-worker ui` 응답에서 모두 마스킹되며, 시크릿 값처럼 보이는 `DS_*_API_KEY_ENV` 이름은 거부됩니다.
- **작업 복사본과 검증**. `worker`만 `--dir`의 미커밋 변경과 미추적 의존성까지 `work/`에 복사합니다(APFS에서는 CoW 사용). 원본 `.git` 메타데이터, 중첩 저장소, `DS_STATE_DIR`, 특수 파일과 하드링크는 제외하지만 복사본에는 별도 Git 저장소가 생길 수 있습니다. 샌드박스를 켜면 helper에도 적용됩니다. helper는 작업 변경(`change.patch`)과 `--verify`의 변경(`verify.patch`, `VERIFY_DIRTY`)을 분리합니다. 기본적으로 `apply`는 `CLEAN_RESULT`, `DONE` 판정과 대상 파일의 기준 해시 일치를 요구합니다.
- **Windows 잠금과 Git**. 파일 시스템이 NTFS 방식의 임시 파일 배타적 핸들 잠금을 지원하는지 먼저 검사합니다. 브랜치 이름 충돌을 처리하는 복사본은 일반 브랜치를 `origin`, 예약된 `head`와 `head/*`를 `dswork-head`로 나눠 가져옵니다. 두 원격 모두 push가 비활성화됩니다.

## 역할

| 역할 | 도구 | 용도 |
|---|---|---|
| `explorer` | 4개 (읽기 전용: `read`, `grep`, `glob`, `list`) | `--dir` 기준 코드베이스 구조 탐색, 반복 검색, 후보 수집 |
| `reviewer` | 4개 (읽기 전용) | `--file` 또는 `--dir` 기준 테스트 로그, 스택 트레이스, diff 원인 진단 |
| `worker` | 7개 (`read`, `grep`, `glob`, `list`, `edit`, `write`, `bash`) | 격리 복사본(`work/`)에서 지정된 수정 및 `--verify` 실행 |
| `critic` | 0개 (`--file` 필수, `chat`\|`responses`) | 문서 감사 (`VERDICT: PASS\|FIX_NEEDED`) |
| `direct` | 0개 (`--file` 선택, `chat`\|`responses`) | 단발 질의응답 (`--file` 첨부 선택 가능) |

> `explorer`는 `--dir`로 코드베이스를 훑고 후보·호출처를 수집할 때, `reviewer`는 `--file` 로그나 `--dir` diff/스택 트레이스의 원인을 진단할 때 사용합니다.

## 요구 사항

- macOS, Linux/WSL2 또는 네이티브 Windows 11
- [Node.js](https://nodejs.org) **22 이상** 및 `git`
- Windows에서는 Git for Windows의 Git Bash가 필요합니다(`DS_GIT_BASH`로 실행 파일 지정 가능). Git Bash 명령 실행 시 필요에 따라 .NET Framework의 `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`로 Win32 Job Object 실행기를 컴파일합니다. `Framework64` 대신 `Framework`도 찾으며 두 경로에 모두 컴파일러가 없으면 실행기가 빌드되지 않습니다.
- OpenAI 호환 API 서버 (vLLM, llama.cpp, SGLang, Ollama, LM Studio, Fireworks, OpenAI 등)

## 설치 및 빠른 시작

`~/.local/bin`이 `PATH`에 없으면 직접 추가하세요. 설치 스크립트는 안내만 출력합니다.

- **POSIX**에서는 명령과 스킬을 심볼릭 링크로 연결합니다. 아래 예시는 POSIX 셸 기준입니다.
- **Windows**에서는 Git Bash에서 `./install.sh`를 실행하세요. 설치 시 스킬 정션과 `~/.local/bin`의 명령별 `.cmd` 및 `.shim.mjs` 쌍을 만듭니다. 이후 PowerShell이나 cmd에서 `ds-worker.cmd`와 `ds-doctor.cmd`를 사용하세요. 실행 파일 검색 시 `PATH` 항목 일부만 큰따옴표로 감싸면 거부되므로 인용할 때는 항목 전체를 감싸세요.

```bash
git clone https://github.com/gmkoo-d3v/ds-worker.git && cd ds-worker
./install.sh                 # 기본 Big-3 스킬 자동 연결 (Claude Code, Codex, Antigravity agy, Gemini CLI)
ds-worker setup              # 대화형 마법사 (프리셋 · 호스트/포트 · /models 선택 · 인증 자동 감지)
ds-worker ui                 # 로컬 웹 GUI 제어판 (127.0.0.1 전용, alias: ds-worker setup --gui)
ds-worker connect            # 툴 스킬 연결 관리 (기본 Big-3: claude/codex/agy/gemini, 선택: opencode/omp/hermes)
ds-doctor
```

`./install.sh`는 기본으로 Big-3 코딩 툴(`~/.claude/skills/worker`, `~/.codex/skills/worker`, `~/.gemini/config/skills/worker`, `~/.gemini/skills/worker`)을 연결하고, 최초 설정 파일에 `DS_CONTEXT_WINDOW=131072` 기본값을 기록해 로컬 모델이 컨텍스트 미설정으로 즉시 거부되지 않도록 합니다. 선택 툴(`opencode`, `omp`, `hermes`)은 필요할 때 `ds-worker connect` 또는 `ds-worker ui`의 Connect 탭에서 연결할 수 있습니다(`~/.pi/`는 절대 건드리지 않습니다).

지원 프리셋 (`--preset <id>`):
- `local`: 로컬 서버 (vLLM, llama.cpp, Ollama, LM Studio 등 — API 키 없음, 호스트/IP·포트 입력, `effort` 기본 `max`)
- `fireworks` / `fireworks-us`: Fireworks / Nexus (`https://api.fireworks.ai/inference/v1` / `https://us.api.fireworks.ai/inference/v1`, `FIREWORKS_API_KEY`) — Fireworks `/models` API와 공식 `docs.fireworks.ai` 문서에서 공식 버전 모델·flash·ultrafast·US 라우터 라인업(`deepseek-v4p1-flash-1214`, `-ultrafast`, `glm-5p4`, `kimi-k3p1-pro` 등)을 동적으로 조회
- `coralbricks`: CoralBricks (`https://inference.coralbricks.ai/v1`, `CORALBRICKS_API_KEY`)
- `commandcode`: Command Code (`https://api.commandcode.ai/provider/v1`, `COMMAND_CODE_API_KEY` / `COMMANDCODE_API_KEY`)
- `opencode-zen` / `opencode-go`: OpenCode Zen / Go (`https://opencode.ai/zen/v1`, `https://opencode.ai/zen/go/v1`, `OPENCODE_API_KEY`)
- `openai`, `anthropic` (Claude, `https://api.anthropic.com/v1`, `ANTHROPIC_API_KEY`, `DS_WIRE=anthropic`), `google` (Gemini, `https://generativelanguage.googleapis.com/v1beta/openai`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `DS_WIRE=chat`), `deepseek`, `openrouter`, `custom` (OpenAI 호환), `custom-anthropic` (임의 Anthropic Messages API 호환 URL)

비대화형 설정 예시:

```bash
# 로컬 서버
ds-worker setup --non-interactive --preset local \
  --model local \
  --endpoint http://127.0.0.1:8000/v1 \
  --effort max \
  --context-window 131072

# Fireworks / Nexus
ds-worker setup --non-interactive --preset fireworks --model auto

# 역할별 오버라이드 예시 (critic만 Command Code)
ds-worker setup --non-interactive --preset commandcode --role critic --model <model-id>

# 코딩 툴 스킬 연결 / 해제 (list | core | all | claude | codex | agy | gemini | opencode | omp | hermes)
ds-worker connect list
ds-worker connect core                 # 기본 Big-3 일괄 연결 (claude, codex, agy, gemini)
ds-worker connect codex --mcp          # (선택) Codex 스킬 연결 + ~/.codex/config.toml에 MCP 브리지 등록
ds-worker connect codex --mcp --unlink # Codex MCP 설정만 제거 (Codex 스킬 연결은 유지)
ds-worker connect opencode omp hermes  # 선택 툴 필요 시 연결
ds-worker connect opencode --unlink

# 로컬 웹 GUI (127.0.0.1 전용, EN/한국어 전환 지원, 랜덤 세션 토큰 + CSRF/Origin 검증, API 키 원문 절대 미노출)
ds-worker ui [--port <n>] [--no-open] [--config <path>]
```

> `api.commandcode.ai`에는 `CommandCode-Session-Id`, `api.fireworks.ai` / `us.api.fireworks.ai`에는 `x-fireworks-session-id` 헤더를 실행 단위 UUID로 자동 첨부합니다. 다른 호스트(로컬 서버 등)에는 전송하지 않습니다.

진단은 독립 명령 `ds-doctor`로 실행합니다. `ds-worker doctor` 하위 명령은 없습니다.
- `ds-doctor --config`: 설정 요약만 출력 (네트워크 없음, 모델 미설정이어도 종료 코드 `0`)
- `ds-doctor --offline`은 네트워크 없이 5개 역할의 라우팅과 보안 정책을 표시합니다. 샌드박스가 켜져 있을 때만 Seatbelt 또는 `bwrap`을 검사하며 꺼져 있으면 `off`를 표시합니다.
- `ds-doctor` (기본): 오프라인 점검 + 중복 제거된 `GET /models` 프로브
- `ds-doctor --live`와 `ds-doctor --probe-effort`는 모두 도구 없이 실제 추론을 요청합니다. `reasoning_effort` 거부 시 이 값을 빼고 재시도하는 진단은 `--probe-effort`만 수행합니다.

## 설정 (`~/.config/ds-worker/config`)

전체 키 예시는 `skills/worker/config.example`을 참고하세요:

```ini
# 기본 프로필 (로컬 서버 예시: vLLM, llama.cpp, Ollama, LM Studio — API 키 비워둠)
DS_MODEL=local
DS_ENDPOINT=http://127.0.0.1:8000/v1
DS_EFFORT=max                  # none | low | medium | high | max | off | minimal | xhigh
DS_WIRE=chat
DS_CONTEXT_WINDOW=131072
DS_MAX_OUTPUT_TOKENS=65536
DS_TOKEN_BUDGET=1000000
DS_STREAM_OPTIONS_USAGE=auto   # auto | on | off
# DS_API_KEY_ENV=
# DS_API_KEY=

# 역할별 개별 오버라이드 (EXPLORER | REVIEWER | WORKER | CRITIC | DIRECT)
# DS_CRITIC_MODEL=gpt-critic
# DS_CRITIC_ENDPOINT=https://api.openai.com/v1
# DS_CRITIC_API_KEY_ENV=OPENAI_API_KEY
# DS_CRITIC_EFFORT=high
# DS_CRITIC_WIRE=responses

# 공통 런타임
DS_IDLE_TIMEOUT=1200           # 초 (출력 없이 대기 허용 시간)
DS_MAX_RUNTIME=3600            # 초 (전체 최대 실행 시간)
DS_STATE_DIR=~/.local/state/ds-worker
# DS_ALLOW_DOTENV=               # unset: block remote, allow loopback; 1/true: allow everywhere; 0/false: block everywhere

# 신뢰 홈 설정과 리다이렉트 설정(--config, DS_CONFIG, XDG_CONFIG_HOME) 모두 DS_WORKER_SANDBOX=on 허용
# 리다이렉트 설정의 on은 신뢰 홈 설정이 off여도 샌드박스를 켬
# DS_WORKER_SANDBOX=off와 DS_VERIFY_NETWORK=loopback은 신뢰 홈 설정 파일 전용(리다이렉트 설정에서 거부)
# 환경변수의 DS_WORKER_SANDBOX·DS_VERIFY_NETWORK는 무시됨; 네이티브 Windows는 명시적 on 미지원
#DS_WORKER_SANDBOX=on          # on | off (macOS 기본 on; Linux/WSL2 기본 off (bwrap 옵트인); Windows 기본 off)
#DS_VERIFY_NETWORK=none        # none | loopback
```

- `DS_MAX_OUTPUT_TOKENS` 기본값은 `65536`이며, 미지정 상태에서 `DS_CONTEXT_WINDOW < 131072`이면 자동으로 `max(1024, floor(contextWindow / 2))`로 클램프됩니다. `DS_TOKEN_BUDGET` 기본값(`1000000`)은 단일 요청 컨텍스트가 아니라 실행 1회의 전체 턴 누적 토큰 상한입니다.
- 상태 디렉터리는 환경변수 `DS_STATE_DIR` → 설정 파일의 `DS_STATE_DIR` → `$XDG_STATE_HOME/ds-worker` → `~/.local/state/ds-worker` 순으로 결정합니다. Windows에서는 대소문자가 섞인 환경변수 이름도 인식합니다.
- `DS_ALLOW_DOTENV`는 환경변수가 설정 파일보다 우선합니다. 기본값은 루프백에만 허용하며 `1/true/yes/on`은 모두 허용하고 `0/false/no/off`는 모두 차단합니다. MCP의 `ds_run.allow_dotenv=true`는 `--allow-dotenv`를 전달해 유효한 정책을 덮어씁니다. `false` 또는 생략 시 기존 정책을 따릅니다.
- Windows에서는 `DS_API_KEY_ENV`를 권장합니다. 직접 키를 저장한 설정 파일은 소유자 전용 NTFS ACL을 검사하며 `ds-worker setup`이 자동으로 강화합니다.

## 사용법

```bash
ds-worker explorer --dir src "List every caller of checkToken with file:line."
ds-worker reviewer --file test.log "Rank root-cause candidates."
ds-worker worker --dir . --verify "npm test -- auth" --fail-on-verdict --json "Return 401 for expired tokens. This function only."
ds-worker critic --file docs/plan/foo.md --fail-on-verdict "Audit this plan."
ds-worker direct --file test.log "Which assertion failed?"

ds-worker apply <run> [--allow-flagged] [--allow-verify-dirty]
ds-worker gc [--older-than 7d] [--dry-run|--yes] [--include-unapplied] [--json]
```

- CLI `--effort`와 MCP `effort`는 `minimal`과 `xhigh`도 지원합니다.
- CLI `direct`는 `--dir`과 `--idle-timeout`을 거부합니다. MCP `direct`는 `dir`을 검증한 뒤 `--dir` 전달 없이 작업 디렉터리로 사용합니다.
- `apply <run>`에는 실행 ID나 실행 폴더 하나를 지정하세요.
- `gc`는 기본적으로 `7d`보다 오래된 정리 대상만 미리 보여줍니다. `--older-than`에는 양의 정수 뒤에 `s`, `m`, `h`, `d` 중 하나를 붙입니다. 삭제하려면 `--yes`를 사용하세요.

### 로컬·소형 모델 위임 운용 가이드 (프론티어 쿼터 손익분기)

- **`worker`를 위임하지 말아야 할 때**: 상위 에이전트가 이미 파일을 열어 두었고 수정이 작거나(`~1–30`줄) 미묘한 동시성·보안 설계 판단이 필요하면, 오케스트레이션 턴을 추가로 쓰지 말고 직접 수정하는 편이 더 빠르고 저렴합니다.
- **위임이 유리한 작업**: 다중 파일 탐색(`explorer`), 긴 테스트·빌드 로그 분석(`reviewer`), 문서 1차 감사(`critic`), 중대형 기계적 수정(`50–300+`줄, 보일러플레이트, 모듈 분리, 대량 테스트) 또는 Seatbelt/bwrap을 켠 환경에서 격리가 필요한 수정(`worker`)입니다. 이때 상위 에이전트는 전체 파일을 다시 읽지 않고 `change.patch` (`git diff`)와 결과 메타데이터(`changed_files`, `flagged`, `ignored`, `excluded`, `verify_changes`)를 검토합니다.
- **좁은 범위 및 가벼운 `--verify`**: 각 `worker` 호출은 파일 1개(`<= 800–1,000`줄 권장)와 1~4개의 명확한 수정으로 제한하고, 전체 테스트 스위트 실행이나 임시 빌드 디렉터리(`.build-*`) 생성을 금지하며 단일 파일에 맞는 빠른 검증 명령(예: `npx tsc -p . --noEmit --incremental false`)을 넘기세요.
- **공유 로컬 GPU 직렬 실행**: 공유 로컬 모델 서버에는 큐 경합과 타임아웃을 피하기 위해 한 번에 **1개**의 `ds-worker` 프로세스만 실행하세요.

### 장시간 실행과 Codex MCP 브리지

완료 알림, 토큰 비용, 셸 타임아웃은 클라이언트와 버전에 따라 달라집니다. 셸 제한을 넘길 수 있는 작업은 `--detach`로 시작하세요. 완료 알림을 지원하면 백그라운드에서 `wait`를 실행하고, 그렇지 않으면 나중에 `status`로 확인하세요. 진행 상황은 기본적으로 60초마다 stderr에 출력됩니다(`--progress-interval 60`).

`ds-worker connect codex --mcp`는 `${CODEX_HOME:-~/.codex}/config.toml`에 `[mcp_servers.ds-worker]`를 등록합니다. Windows에서는 설치된 `ds-worker.cmd`를 우선하고 POSIX에서는 `ds-worker`를 사용합니다. `args = ["mcp"]`, `tool_timeout_sec = 3600`, `startup_timeout_sec = 15`를 설정하고 `env_vars`에는 변수명만 기록합니다. stdio 도구 `ds_run`, `ds_status`, `ds_wait`, `ds_cancel`은 디스크에 저장된 실행 상태를 사용하므로 브리지를 다시 시작해도 결과를 조회할 수 있습니다.

```bash
ds-worker worker --detach --json --dir . --verify "npm test" "..."
ds-worker wait <run> --timeout 0 --json        # 시간 제한 없이 대기
ds-worker status <run> [--json]                # 단발 상태·결과 확인 (Codex 등, 폴링 루프 금지)
ds-worker wait <run> [--timeout 120] [--json]  # 유한 대기 시 타임아웃 만료되면 종료 코드 7
ds-worker cancel <run> [--json]
ds-worker connect codex --mcp [--unlink]       # (선택) Codex stdio MCP 브리지 등록/해제 (`ds-worker mcp`)
```

## 종료 코드

| 코드 | 의미 |
|---:|---|
| `0` | 완료 (`CLEAN_RESULT` 또는 `VERIFY_DIRTY`) |
| `1` | 실패 (`FAILED`, `MODEL_PROTOCOL_ERROR`, `TOKEN_BUDGET_EXCEEDED`, `sweep_ok: false`, HTTP 오류) |
| `2` | 거부/미시작 (인자 오류, argv `--api-key`, `--session`/`--continue`/`--raw`, 레거시 v2 키 미이전, `apply` 거부 등) |
| `3` | `SANDBOX_NOT_APPLIED` (macOS 중첩 샌드박스, Linux bwrap 미설치/userns 제한 등) |
| `4` | `FINAL_ARTIFACT_MISSING` (`### STATUS` 누락·중복, critic 첫 줄 `VERDICT:` 불일치, 빈 `direct` 응답) |
| `5` | `VERIFY_FAILED` (`--verify` 실패) |
| `6` | `--fail-on-verdict` 미통과 (`worker !== DONE` 또는 `critic !== PASS`) |
| `7` | `STILL_RUNNING` (`ds-worker wait --timeout <초>` 만료 시 백그라운드 작업이 계속 실행 중) |
| `124` | `IDLE_TIMEOUT` 또는 `MAX_RUNTIME` |
| `130` | `INTERRUPTED` (취소) |

> **자동화 주의 및 주요 용어**:
> - `VERIFY_DIRTY`는 작업과 `--verify` 자체는 성공했으므로 종료 코드 `0`을 반환하지만, `ds-worker apply`는 `--allow-verify-dirty` 없이는 기본적으로 거부(종료 코드 `2`)합니다. 자동화 스크립트는 종료 코드 `0`만 보지 말고 `result.json`의 `.outcome == "CLEAN_RESULT"`와 `.verdict == "DONE"`을 함께 확인하세요.
> - **`flagged`**: `package.json`, `.github/`, `.claude/`, `.codex/`, `.gemini/`, `AGENTS.md`, `CLAUDE.md`, `.npmrc` 등 민감한 툴 설정·매니페스트 경로, 작업 트리 밖이나 `.git*`을 가리키는 심볼릭 링크, 또는 바이너리 파일(`apply` 시 `--allow-flagged` 필요).
> - **`sweep_ok: false`**: 실행 종료 후 백그라운드 자식 프로세스 정리(sweep)에 실패해 잔존 프로세스가 남은 상태(보안상 `apply` 불가).
> - **레거시 v2 키 미이전 거부**: v3 `DS_ENDPOINT` 없이 구 v2 키(`DS_MODEL_ENDPOINT` 등)만 설정된 경우 종료 코드 `2`로 거부.

## 프로젝트 구조 (기여자용)

`npm run build`는 `src/**/*.mts` 모듈 **149개**를 디렉터리 구조 그대로 `skills/worker/lib/**/*.mjs`에 1:1로 컴파일합니다. 도메인 폴더 17개에 144개가 있고 `src/` 루트의 진입점은 `ds-worker`, `ds-doctor`, `hands-runner`, `helper-runner`, `install` 5개입니다.

## 테스트 (기여자용)

`test_unit.sh`는 컴파일된 테스트 38개 파일을 재귀적으로 찾습니다(최상위 31개, `property/` 7개). `run-all.sh`는 단위 테스트, Seatbelt, `bwrap`을 포함한 `tests/test_*.sh` 24개를 실행합니다.

```bash
npm install && npm run build   # TypeScript 수정 후 테스트 준비
bash tests/test_types.sh
bash tests/test_shellcheck.sh
bash tests/test_v3_cli.sh
bash tests/test_unit.sh
bash tests/test_sandbox_default_deny.sh   # macOS 전용; IPC 지연 측정을 위해 단독 실행 권장
bash tests/test_sandbox_bwrap_linux.sh    # Linux/WSL2 bwrap 샌드박스 프로브
bash tests/run-all.sh
DS_STRICT_TESTS=1 bash tests/run-all.sh
```

엄격 모드는 `DS_STRICT_TESTS=1`로 켭니다. `run-all.sh`는 `--strict` 인자를 처리하지 않습니다. `SKIP`으로 시작하는 줄이 있으면 종료 코드가 `1`이고 `NOTE SKIP`은 정보만 표시합니다. 일반적인 단일 OS에서는 Seatbelt와 `bwrap` 중 적어도 하나가 `SKIP`을 출력하므로 엄격 모드가 실패합니다.

**`0c66498` 검증 기록** (통과 / 실패 / 건너뜀)

- Windows 11 (Node 26.15.1)에서 컴파일된 테스트 38개 파일 전체를 `node --test --test-concurrency=1`로 실행해 **553 / 0 / 86**을 기록했습니다.
- WSL2 Ubuntu (Node 22.24.0)에서 셸 테스트 5종(`types`, `isolation`, `gc`, `install`, `ds_doctor`)이 통과했습니다. 컴파일된 파일 2개(`holistic-r2`, `isolated-copy-v3`)의 결과는 **8 / 0 / 49**입니다. 전체 Linux 테스트, macOS Seatbelt, ShellCheck, TLA+는 실행하지 않았습니다.
