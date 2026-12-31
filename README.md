# ds-worker

[English](README.en.md) · **한국어**

`ds-worker` v3는 코딩 에이전트(Claude Code, Codex, Antigravity `agy` / Gemini CLI 등)가 작은 작업을 직접 운영하는 로컬 모델 또는 OpenAI 호환 API에 위임할 수 있게 하는 **외부 런타임 의존성 0개(zero-dependency) 단독형 Node.js CLI**입니다.

OpenCode, `curl`, `pi` 포크/SDK에 전혀 의존하지 않으며 공식 `pi`(`~/.pi/`)와 완전히 분리됩니다.

```mermaid
flowchart LR
  A["코딩 에이전트 (Supervisor)<br>결정하고 확인"] -- 작은 일 하나 --> B["ds-worker Head<br>(Node.js fetch/SSE)"]
  B -- HTTP/SSE --> M["로컬 모델 / OpenAI 호환 API<br>(선택적 API 키)"]
  B -- "stdin/fd JSON IPC" --> H["ds-worker Hands<br>(무네트워크 Seatbelt / bwrap)"]
  H --> W["격리된 복사본 (work/)"]
  B -- "보고서, JSON v2, 패치, verify 결과" --> A
  A -- "검토 후 ds-worker apply" --> D["내 폴더"]
```

## 핵심 특징

- **제로 런타임 의존성 (사용자 빌드 불필요)**: 미리 컴파일된 `skills/worker/lib/*.mjs`가 저장소에 포함되어 있어 일반 사용자는 `Node.js >= 22`와 `git`만 있으면 바로 실행할 수 있습니다(`npm install`·빌드 단계 없음; `npm install && npm run build`는 TypeScript 소스를 수정하는 기여자 전용).
- **무네트워크 허용 목록 OS 샌드박스 (macOS Seatbelt / Linux·WSL2 bwrap)**: macOS에서는 `reader.sb`, `worker.sb`, `helper.sb` 3종 Seatbelt 프로필로, Linux/WSL2에서는 `DS_WORKER_SANDBOX=on`을 설정하면 `bwrap`(bubblewrap)으로 파일 읽기·쓰기·IPC·네트워크를 기본 거부합니다. `DS_WORKER_SANDBOX=on`은 신뢰 홈 설정(`~/.config/ds-worker/config`)과 리다이렉트된 `--config`/`DS_CONFIG`/`XDG_CONFIG_HOME` 설정 파일 모두에서 허용되며, 리다이렉트 설정의 `on`은 신뢰 홈이 `off`여도 샌드박스를 강제합니다. 반면 `DS_WORKER_SANDBOX=off`와 `DS_VERIFY_NETWORK=loopback`은 신뢰 홈 설정 파일 전용으로 리다이렉트 설정에서는 거부됩니다. 환경변수의 `DS_WORKER_SANDBOX`·`DS_VERIFY_NETWORK`는 무시됩니다. 네이티브 Windows 11은 `DS_WORKER_SANDBOX=off` 기본값으로 Git Bash에서 OS 샌드박스 없이 실행되며 명시적 `on`은 지원되지 않습니다.
- **통일된 URL + 선택적 API 키**: 로컬 모델이면 API 키를 비워두고, 외부 API면 `DS_*_API_KEY_ENV`(권장) 또는 `0600` 설정 파일의 직접 키를 사용합니다.
- **5개 역할 개별 오버라이드**: `EXPLORER | REVIEWER | WORKER | CRITIC | DIRECT` 전부 기본 프로필을 상속하며 역할별로 모델·엔드포인트·effort·예산을 따로 지정할 수 있습니다. `DS_WIRE=responses`는 0-도구 역할(`critic`, `direct`)에서만 지원되며, 도구를 사용하는 역할(`explorer`, `reviewer`, `worker`)은 `chat`만 허용하고 `responses`를 거부합니다.
- **자동 `reasoning_effort` 폴백**: `local` 프리셋은 기본값으로 `DS_EFFORT=max`를 설정하며, 로컬 서버(vLLM, SGLang, llama.cpp 등)가 `reasoning_effort`를 HTTP `400`/`422`로 거부하면 해당 파라미터를 자동으로 제거해 재시도합니다(`ds-doctor --probe-effort`로 사전 확인 가능).
- **원자적 결과 스테이징 및 워크스페이스 무결성**: 모든 실행은 잠금을 해제하기 전에 결과를 원자적으로 스테이징(`.result.staged.json` → `result.json`)하며, `ds-worker apply`는 기준 해시(base hash) 검증·고정 디스크립터·보존형 rescue 아카이브로 동시 편집 및 심볼릭 링크 교체(TOCTOU) 경합을 방어합니다.
- **시크릿 자동 마스킹 및 안전한 자격증명 처리**: API 키와 일반 자격증명 패턴(`Bearer`, `sk-`, `fw_`, `ghp_` 등)은 JSON 구조를 보존한 채 로그·오류·JSON 출력·`/models` 프로브·`ds-worker ui` 응답에서 모두 마스킹되며, 시크릿 값처럼 보이는 `DS_*_API_KEY_ENV` 이름은 거부됩니다.
- **APFS CoW 격리 복사본(`work/`), 2단계 A/B 캡처 및 안전한 `apply`/`gc`**: `worker`는 `--dir`의 현재 작업 트리 전체(미커밋 수정분과 `node_modules`/`.venv` 같은 미추적 의존성 포함)를 Copy-on-Write 클론(`COPYFILE_FICLONE`, macOS APFS에서 디스크 오버헤드 거의 없음)으로 `work/`에 복사하되 `.git`, 중첩 저장소, `DS_STATE_DIR`, 특수 파일, 하드링크(`nlink > 1`)는 제외합니다. 실행 후 helper 샌드박스(macOS helper.sb / Linux helper (bwrap))가 patch A(`change.patch`)와 `--verify` 부수 변경분(`verify.patch`, `VERIFY_DIRTY`)을 분리 기록하며, `ds-worker apply`는 `CLEAN_RESULT` + `verdict === "DONE"` 조건과 대상 파일의 원본 기준 해시(base hash)를 검증해 원본 워크스페이스가 동시에 변경되었으면 반영을 거부(종료 코드 `2`)합니다.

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

- macOS, Linux, 또는 Windows 11 네이티브 (OS 샌드박스는 macOS Seatbelt / Linux `bwrap` 전용; Windows는 `DS_WORKER_SANDBOX=off` 기본값으로 동작하며 Git for Windows의 Git Bash 필요)
- [Node.js](https://nodejs.org) **22 이상** (컴파일된 `skills/worker/lib/*.mjs` 포함, 일반 사용자는 `npm install` 불필요)
- `git` (Windows에서는 Git for Windows — `skills/worker/bin/ds-worker.cmd`, `skills/worker/bin/ds-doctor.cmd` 제공)
- OpenAI 호환 API 서버 (vLLM, llama.cpp, SGLang, Ollama, LM Studio, Fireworks, OpenAI 등)

## 설치 및 빠른 시작

```bash
git clone https://github.com/gmkoo-d3v/ds-worker.git && cd ds-worker
./install.sh                 # 기본 Big-3 스킬 자동 연결 (Claude Code, Codex, Antigravity agy, Gemini CLI)
ds-worker setup              # 대화형 마법사 (프리셋 · 호스트/포트 · /models 선택 · 인증 자동 감지)
ds-worker ui                 # 로컬 웹 GUI 제어판 (127.0.0.1 전용, alias: ds-worker setup --gui)
ds-worker connect            # 툴 스킬 연결 관리 (기본 Big-3: claude/codex/agy/gemini, 선택: opencode/omp/hermes)
ds-doctor
```

`./install.sh`는 기본으로 Big-3 코딩 툴(`~/.claude/skills/worker`, `~/.codex/skills/worker`, `~/.gemini/config/skills/worker`, `~/.gemini/skills/worker`)을 심볼릭 링크하고, 최초 설정 파일에 `DS_CONTEXT_WINDOW=131072` 기본값을 기록해 로컬 모델이 컨텍스트 미설정으로 즉시 거부되지 않도록 합니다. 선택 툴(`opencode`, `omp`, `hermes`)은 필요할 때 `ds-worker connect` 또는 `ds-worker ui`의 Connect 탭에서 연결할 수 있습니다(`~/.pi/`는 절대 건드리지 않습니다).

지원 프리셋 (`--preset <id>`):
- `local`: 로컬 서버 (vLLM, llama.cpp, Ollama, LM Studio 등 — API 키 없음, 호스트/IP·포트 입력, `effort` 기본 `max`)
- `fireworks` / `fireworks-us`: Fireworks / Nexus (`https://api.fireworks.ai/inference/v1` / `https://us.api.fireworks.ai/inference/v1`, `FIREWORKS_API_KEY`) — Fireworks `/models` API와 공식 `docs.fireworks.ai` 문서에서 공식 버전 모델·flash·ultrafast·US 라우터 라인업(`deepseek-v4p1-flash-1214`, `-ultrafast`, `glm-5p4`, `kimi-k3p1-pro` 등)을 동적으로 조회
- `coralbricks`: CoralBricks (`https://inference.coralbricks.ai/v1`, `CORALBRICKS_API_KEY`)
- `commandcode`: Command Code (`https://api.commandcode.ai/provider/v1`, `COMMAND_CODE_API_KEY` / `COMMANDCODE_API_KEY`)
- `opencode-zen` / `opencode-go`: OpenCode Zen / Go (`https://opencode.ai/zen/v1`, `https://opencode.ai/zen/go/v1`, `OPENCODE_API_KEY`)
- `openai`, `deepseek`, `openrouter`, `custom`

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
ds-worker connect codex --mcp --unlink # Codex MCP 설정만 제거 (Codex 스킬 심볼릭 링크는 유지)
ds-worker connect opencode omp hermes  # 선택 툴 필요 시 연결
ds-worker connect opencode --unlink

# 로컬 웹 GUI (127.0.0.1 전용, 랜덤 세션 토큰 + CSRF/Origin 검증, API 키 원문 절대 미노출)
ds-worker ui [--port <n>] [--no-open] [--config <path>]
```

> `api.commandcode.ai`에는 `CommandCode-Session-Id`, `api.fireworks.ai` / `us.api.fireworks.ai`에는 `x-fireworks-session-id` 헤더를 실행 단위 UUID로 자동 첨부합니다. 다른 호스트(로컬 서버 등)에는 전송하지 않습니다.

`ds-doctor`는 4가지 모드를 지원합니다:
- `ds-doctor --config`: 설정 요약만 출력 (네트워크 없음, 모델 미설정이어도 종료 코드 `0`)
- `ds-doctor --offline`: 5역할 라우팅 테이블, 보안 정책, `reader.sb`/`worker.sb`/`helper.sb` / Linux bwrap 프로브 (네트워크 없음)
- `ds-doctor` (기본): 오프라인 점검 + 중복 제거된 `GET /models` 프로브
- `ds-doctor --live` / `--probe-effort`: 최소 0-툴 추론 프로브 (`reasoning_effort` 미지원 400/422 구분)

## 설정 (`~/.config/ds-worker/config`)

전체 키 예시는 `skills/worker/config.example`을 참고하세요:

```ini
# 기본 프로필 (로컬 서버 예시: vLLM, llama.cpp, Ollama, LM Studio — API 키 비워둠)
DS_MODEL=local
DS_ENDPOINT=http://127.0.0.1:8000/v1
DS_EFFORT=max                  # none | low | medium | high | max | off | minimal | xhigh
DS_WIRE=chat
DS_CONTEXT_WINDOW=131072
DS_MAX_OUTPUT_TOKENS=8192
DS_TOKEN_BUDGET=400000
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

# DS_WORKER_SANDBOX=on은 신뢰 홈 및 리다이렉트 설정 파일 모두에서 허용(리다이렉트 on은 신뢰 홈 off도 강제),
# DS_WORKER_SANDBOX=off와 DS_VERIFY_NETWORK=loopback은 신뢰 홈 설정 파일 전용(리다이렉트 설정에서 거부)
# 환경변수의 DS_WORKER_SANDBOX·DS_VERIFY_NETWORK는 무시됨; 네이티브 Windows는 명시적 on 미지원
#DS_WORKER_SANDBOX=on          # on | off (macOS 기본 on; Linux/WSL2 기본 off (bwrap 옵트인); Windows 기본 off)
#DS_VERIFY_NETWORK=none        # none | loopback
```

> **Linux / WSL2 / Windows 주의**: OS 샌드박스는 macOS Seatbelt 및 Linux `bwrap` 전용입니다. Windows 11 네이티브에서는 `DS_WORKER_SANDBOX` 기본값이 `off`이며 `worker`의 bash 명령이 Git Bash에서 OS 샌드박스 없이 실행됩니다. Windows에서는 `DS_API_KEY_ENV` 사용을 권장하며, 직접 키를 저장한 설정 파일은 NTFS 소유자 전용 ACL을 검사합니다(`ds-worker setup`이 자동 강화). Windows CLI 래퍼는 `skills/worker/bin/ds-worker.cmd` 및 `skills/worker/bin/ds-doctor.cmd`를 사용하세요.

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

### 로컬·소형 모델 위임 운용 가이드 (프론티어 쿼터 손익분기)

- **`worker`를 위임하지 말아야 할 때**: 상위 에이전트가 이미 파일을 열어 두었고 수정이 작거나(`~1–30`줄) 미묘한 동시성·보안 설계 판단이 필요하면, 오케스트레이션 턴을 추가로 쓰지 말고 직접 수정하는 편이 더 빠르고 저렴합니다.
- **위임이 유리한 작업**: 다중 파일 탐색(`explorer`), 긴 테스트·빌드 로그 분석(`reviewer`), 문서 1차 감사(`critic`), 중대형 기계적 수정(`50–300+`줄, 보일러플레이트, 모듈 분리, 대량 테스트) 또는 OS 샌드박스(Seatbelt/bwrap) 격리가 필요한 수정(`worker`)입니다. 이때 상위 에이전트는 전체 파일을 다시 읽지 않고 `change.patch` (`git diff`)와 결과 메타데이터(`changed_files`, `flagged`, `ignored`, `excluded`, `verify_changes`)를 검토합니다.
- **좁은 범위 및 가벼운 `--verify`**: 각 `worker` 호출은 파일 1개(`<= 800–1,000`줄 권장)와 1~4개의 명확한 수정으로 제한하고, 전체 테스트 스위트 실행이나 임시 빌드 디렉터리(`.build-*`) 생성을 금지하며 단일 파일에 맞는 빠른 검증 명령(예: `npx tsc -p . --noEmit --incremental false`)을 넘기세요.
- **공유 로컬 GPU 직렬 실행**: 공유 로컬 모델 서버에는 큐 경합과 타임아웃을 피하기 위해 한 번에 **1개**의 `ds-worker` 프로세스만 실행하세요.

### 장시간 로컬 모델 실행과 상위 CLI 타임아웃 (Big-3 툴별 가이드)

로컬 추론 모델은 `DS_IDLE_TIMEOUT=1200`(20분) · `DS_MAX_RUNTIME=3600`(60분)까지 실행될 수 있어 상위 코딩 에이전트의 일반 bash 도구 타임아웃(2~10분)을 초과할 수 있습니다. **`status`/`wait`를 루프나 cron으로 폴링하지 마세요**(매 깨어남마다 상위 에이전트 토큰이 낭비됩니다). 기본 `--progress-interval 60`초마다 stderr 진행 하트비트가 출력됩니다.

- **Antigravity (`agy`) 및 Claude Code** (완료 시 자동 0-토큰 푸시 알림 지원 — `run_command` 백그라운드 / `Bash` `run_in_background: true`):
  - **패턴 A**: `ds-worker ...` 자체를 네이티브 백그라운드 작업으로 실행해 토큰 0으로 대기하고 종료 시 1회 깨어납니다.
  - **패턴 B (`--detach`, 권장)**: `ds-worker ... --detach`로 상위 세션 끊김·컨텍스트 압축에도 살아남게 띄운 뒤, `ds-worker wait <run> --timeout 0`을 네이티브 백그라운드 작업으로 실행해 토큰 0으로 완료 알림을 받습니다.
- **Codex CLI** (자동 `on_exit: wake` 없음, 기본 `background_terminal_max_timeout = 300000`ms = 5분):
  - **기본 CLI 계층 (`--detach`)**: 5분 이하 작업은 동기 실행(`--max-runtime 240`), 20~60분 로컬 작업은 `--detach`로 실행하고 `write_stdin`/`wait`를 루프로 폴링하지 마세요(토큰 낭비). 대신 다른 작업을 진행하거나 턴을 마친 뒤 `ds-worker status <run>`으로 회수합니다.
  - **선택형 Codex MCP 브리지 (`ds-worker connect codex --mcp`, 권장 opt-in)**: `${CODEX_HOME:-~/.codex}/config.toml`에 `[mcp_servers.ds-worker]`(`command = ".../ds-worker"`, `args = ["mcp"]`, `tool_timeout_sec = 3600`, `startup_timeout_sec = 15`, 시크릿 원문 없이 필요한 변수명만 전달하는 `env_vars`)를 안전하게 등록합니다. `ds-worker mcp` stdio 서버는 4개 도구(`ds_run`, `ds_status`, `ds_wait`, `ds_cancel`)만 노출하며 전부 디스크 기반 `--detach`로 동작해 Codex의 30초 폴링 루프와 5분 셸 상한을 제거하고 브리지 크래시·리로드 이후에도 작업을 복구할 수 있습니다(해제: `ds-worker connect codex --mcp --unlink`, 기본 범용 계층은 그대로 CLI + `--detach`).

```bash
ds-worker worker --detach --json --dir . --verify "npm test" "..."
ds-worker wait <run> --timeout 0 --json        # Antigravity / Claude Code 네이티브 백그라운드 대기 (0토큰, 완료 시 1회 깨어남)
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
| `4` | `FINAL_ARTIFACT_MISSING` (필수 보고서/제목/`VERDICT:` 누락) |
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

`src/*.mts`는 외부 런타임 의존성이 없는 평면 구조의 **36개 모듈**이며, `npm run build`를 통해 `skills/worker/lib/*.mjs`로 컴파일됩니다:

- **엔진 · CLI**: `ds-worker`, `agent-loop`, `hands`, `hands-runner`, `tools`, `outcome`, `prompts`
- **HTTP · SSE · 카탈로그**: `http-client`, `http-sse`, `http-models`, `fireworks-catalog`
- **격리 · 캡처 · 반영 · GC**: `isolated-copy`, `capture`, `helper-runner`, `sandbox`, `apply`, `gc`, `process-sweep`, `process-watchdog`
- **Detach · MCP**: `detach`, `detach-process`, `detach-result`, `mcp`, `mcp-validation`, `mcp-protocol`
- **설정 · 연결 · UI · 점검**: `config`, `setup`, `setup-presets`, `setup-storage`, `connect`, `connect-toml`, `ui`, `ui-html`, `install`, `ds-doctor`, `io`

## 테스트 (기여자용)

일반 사용자는 `npm install`이나 빌드가 필요 없습니다(컴파일된 `skills/worker/lib/*.mjs` 포함). TypeScript(`src/*.mts`)를 수정하는 기여자는 먼저 `npm install && npm run build`를 실행한 뒤 테스트를 돌리세요:

```bash
npm install && npm run build   # 기여자 전용 (src/*.mts 수정 시)
bash tests/test_types.sh
bash tests/test_shellcheck.sh
bash tests/test_v3_cli.sh
bash tests/test_unit.sh        # 단위 테스트 (tests/unit/*.test.mts)
bash tests/test_sandbox_default_deny.sh   # macOS 전용; IPC 지연 측정을 위해 단독 실행 권장
bash tests/test_sandbox_bwrap_linux.sh    # Linux/WSL2 bwrap 샌드박스 프로브
bash tests/run-all.sh          # 단위 + 통합 20종 + Seatbelt 전체 실행
DS_STRICT_TESTS=1 bash tests/run-all.sh
```

엄격 모드(`DS_STRICT_TESTS=1`)에서는 테스트 하나라도 `SKIP`을 출력하면 종료 코드가 `1`입니다(예: Java / `tools/tla2tools.jar`가 없으면 `test_tla.sh`가 `SKIP`으로 실패 처리됨). `NOTE SKIP`은 참고용이며 결과에 영향을 주지 않습니다.
