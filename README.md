# ds-worker

[English](README.en.md) · **한국어**

ds-worker를 쓰면 코딩 에이전트가 작은 일을 직접 운영하는 모델에게 맡길 수 있습니다.

Claude Code, Codex, OpenCode가 ds-worker를 호출할 수 있습니다. 모델이 코드를 읽고, 검색하고, 작은 수정을 합니다. 에이전트는 자기가 쓴 요청과 돌려받은 보고서를 읽습니다. 모델이 연 모든 파일을 읽지는 않습니다.

```mermaid
flowchart LR
  A["코딩 에이전트<br>결정하고 확인"] -- 작은 일 하나 --> B[ds-worker]
  B --> C["OpenCode 안의 내 모델<br>읽기, 검색, 수정"]
  C -- 보고서 --> B
  B -- "보고서, 결과, 패치, 테스트 결과" --> A
  A -- "검토 후 ds-worker apply" --> D[내 폴더]
```

## 동작 방식

1. 에이전트가 역할과 일 하나를 정해 `ds-worker`를 호출합니다.
2. ds-worker는 그 역할의 권한만 가진 에이전트로, OpenCode에서 그 일을 실행합니다. `direct`는 OpenCode를 거치지 않고 모델 서버에 요청 하나를 보냅니다.
3. OpenCode 역할은 모두 모델에게 정해진 형식의 보고서로 끝내라고 요청하고, ds-worker가 그 형식을 확인합니다. 제목들을 보거나, `critic`은 `VERDICT:` 줄 하나를 봅니다. ds-worker는 자기가 기록한 것, 예를 들어 결과, 패치, 테스트의 종료 코드를 덧붙입니다.
4. `worker`는 내 폴더의 복사본을 고칩니다. 에이전트가 패치를 읽은 뒤 `ds-worker apply`를 실행할 때만, ds-worker가 그 변경을 내 폴더에 씁니다.

worker의 명령은 내 권한으로 실행됩니다. macOS에서는 샌드박스가 그 명령이 복사본과 그 실행의 폴더 밖에 쓰지 못하게 막습니다. 내 파일을 읽는 것은 여전히 가능합니다. Linux에서는 직접 격리해야 합니다. [안전](#안전)을 보세요.

| 역할 | 하는 일 | 파일을 바꿀 수 있나요? |
|---|---|---|
| `explorer` | 코드를 훑고, 검색을 반복하고, 후보를 모읍니다 | 아니요 |
| `reviewer` | 로그, 스택 트레이스, diff를 진단합니다 | 아니요 |
| `worker` | 꼼꼼히 지정된 수정 하나를 하고 명령을 실행합니다 | 예, 복사본에서 |
| `critic` | 문서를 감사합니다. 모델은 `DS_MODEL_CRITIC`을 씁니다 | 아니요 |
| `direct` | 질문 하나와 첨부 파일을 모델 서버로 보냅니다. OpenCode도 도구도 쓰지 않습니다 | 아니요 |

무엇을 맡길지 에이전트에게 내 말로 알려 주세요:

| 이렇게 말하면 | 실행되는 것 |
|---|---|
| "로컬 모델이 `checkToken`을 호출하는 곳을 모두 찾게 해 줘." | `explorer` |
| "로컬 모델이 `test.log`가 왜 실패하는지 알아내게 해 줘." | `reviewer` |
| "이건 맡겨: `checkToken`이 만료된 토큰에 401을 반환해야 해. `npm test`로 확인해." | `worker` |
| "ds-worker critic이 `docs/plan.md`를 검토하게 해 줘." | `critic` |

## 설치

필요한 것:

- macOS 또는 Linux만 지원. Windows는 지원하지 않습니다.
- [OpenCode](https://opencode.ai) v2. ds-worker는 v2.4.5로 시험했습니다.
- [Node.js](https://nodejs.org) 18 이상. `node --version`으로 확인하세요. Ubuntu 22.04에 들어 있는 Node.js 12는 너무 오래되었습니다.
- `git`과 `curl`.
- vLLM, llama.cpp, Ollama, LM Studio처럼 OpenAI 호환 API로 서빙하는 모델. `direct`를 뺀 모든 역할은 모델이 도구 호출을 지원해야 합니다.

### 1. OpenCode에 모델 추가

서버를 `~/.config/opencode/opencode.jsonc`에 넣으세요. 주소와 모델 이름은 내 것으로 바꾸세요:

```jsonc
{
  "providers": {
    "local": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://localhost:8000/v1", "apiKey": "none" },
      "models": { "my-model": {} }
    }
  }
}
```

`opencode models`를 실행하세요. `local/my-model`이 나와야 합니다.

ds-worker는 직접 서빙하는 모델을 기준으로 만들어 시험했습니다. 읽기 전용 역할은 기존 OpenCode 로그인을 그대로 쓰므로, `opencode auth login`으로 추가한 호스팅 모델이 그 역할들에서 동작합니다. `worker`는 자기만의 빈 데이터로 OpenCode를 시작하므로, 그 로그인을 보지 못합니다. [문제가 생기면](#문제가-생기면)을 보세요.

### 2. ds-worker 설치

복제한 폴더를 지우지 마세요. 설치된 명령은 그 폴더로 연결된 링크입니다.

```bash
git clone https://github.com/gmkoo-d3v/ds-worker.git && cd ds-worker
./install.sh --model local/my-model
```

`install.sh`는 다음을 합니다:

- `ds-worker`와 `ds-doctor`를 `~/.local/bin`에 링크합니다.
- Claude Code(`~/.claude/skills/worker`)와 Codex(`~/.codex/skills/worker`)용 `worker` 스킬을 링크합니다. 그 자리에 진짜 폴더가 이미 있으면 그대로 두고, 그렇다고 알려 줍니다.
- 네 가지 역할 에이전트는 `~/.config/opencode/agent/`로, `SKILL.md`와 그 참조 문서는 `~/.config/opencode/skills/worker/`로 복사합니다. OpenCode는 링크된 에이전트를 무시하기 때문입니다.
- 준 `--model`과 `--critic-model`을 `~/.config/ds-worker/config`에 쓰고, 주지 않은 값은 그대로 둡니다. 그 파일이 아직 없으면 먼저 `skills/worker/config.example`로 만듭니다. `--model` 없이 설치했다면 그 파일에 `DS_MODEL`을 직접 적으세요.

명령, 스킬, 에이전트 자리에 ds-worker가 배포한 적 없는 일반 파일이 있으면, 그것을 바꾸기 전에 `install.sh`는 그 파일을 바로 옆에 `<name>.bak.<random>`으로 저장합니다. 모르는 옵션을 받거나 Node.js가 18보다 오래되었으면, `install.sh`는 아무것도 바꾸지 않고 종료 코드 2로 끝납니다.

여기서 `~/.config`는 `$XDG_CONFIG_HOME`이 설정되어 있으면 그 폴더를 뜻합니다.

`critic`에 별도 모델을 주려면 `--critic-model <provider/model>`을 붙이세요.

### 3. 설치 확인

```bash
ds-doctor
```

모든 검사를 통과하면 종료 코드 0, 하나라도 실패하면 1로 끝납니다. `FAIL`로 시작하는 줄은 고칠 것을 알려 줍니다. `--`로 시작하는 줄은 참고 사항입니다. 셸이 `ds-doctor`를 찾지 못하면 `~/.local/bin`을 `PATH`에 추가하세요. `ds-doctor --config`는 설정 파일의 경로, 적용되는 값과 그 출처, 더는 쓰지 않는 `DS_*` 줄을 출력하고, 검사 없이 끝납니다.

## 사용법

에이전트가 스킬을 읽고 스스로 ds-worker를 호출합니다. 터미널에서 직접 호출할 수도 있습니다. 다음 예제는 `test.log`가 있는 프로젝트를 전제로 합니다:

```bash
ds-worker explorer "List every caller of checkToken, with file:line."
ds-worker reviewer --file test.log "What is the root cause of this failure?"
ds-worker direct --file test.log "Which assertion failed?"
```

OpenCode 역할은 현재 폴더에서 작업합니다. 다른 폴더에서 작업하려면 `--dir <path>`를 붙이세요. `direct`는 `--dir`을 받지 않으므로, 먼저 그 폴더로 이동하세요. 표준 입력에서 프롬프트를 읽으려면 프롬프트 대신 `-`을 주세요. `--`는 옵션의 끝입니다. 그 뒤는 모두 프롬프트가 됩니다.

보고서는 표준 출력으로 나갑니다. ds-worker의 요약은 `--` 줄 뒤에 표준 오류로 나갑니다. 스크립트에서는 `--json --quiet`을 쓰고, 이름이 붙은 필드를 읽으세요.

ds-worker는 상태 폴더 안의 `--dir`을 거부합니다. worker가 그곳에 파일을 썼기 때문입니다. `.git` 폴더 안의 `--dir`, 그리고 `..`이 링크를 거쳐 다른 곳을 가리키는 `--dir`도 거부합니다. `direct`는 같은 이유로 그런 폴더에서 실행되기를 거부합니다.

### 옵션

`ds-worker --help`도 같은 목록을 출력합니다.

| 옵션 | 역할 | 뜻 |
|---|---|---|
| `--file <path>` | 모두 | 파일을 첨부합니다. 여러 개면 반복하세요. `direct`는 바이너리로 보이는 파일을 거부합니다. |
| `--model <provider/model>` | 모두 | 이번 호출에만 설정 대신 이 모델을 씁니다 |
| `--max-runtime <sec>` | 모두 | 이 시간이 지나면 모델 실행을 포기합니다 (기본값 `DS_MAX_RUNTIME`). `--verify`는 같은 길이의 제한을 따로 받습니다 |
| `--json` | 모두 | 결과를 JSON 객체 하나로 출력합니다 |
| `--quiet` | 모두 | 시작 안내, 진행 메시지, 요약을 숨깁니다. 오류와 정리 경고는 그래도 나옵니다 |
| `--progress-interval <sec>` | 모두 | 이 간격마다 아직 실행 중이라고 알립니다 (기본 300, `0`은 알리지 않음) |
| `--dir <path>` | `direct` 외 모두 | 에이전트가 작업할 폴더 (기본: 현재 폴더). `worker`는 그 복사본에서 작업합니다 |
| `--variant <name>` | `direct` 외 모두 | 제공자의 추론 강도, 예: `high`, `max`. `critic`에서는 `DS_MODEL_CRITIC`이나 `--model`로 모델을 정했을 때만 넘어갑니다 |
| `--idle-timeout <sec>` | `direct` 외 모두 | OpenCode의 표준 출력에 새 내용이 없이 이 시간이 지나면 실행을 포기합니다 (기본값 `DS_IDLE_TIMEOUT`) |
| `--raw` | `direct` 외 모두 | OpenCode의 원본 이벤트 스트림을 출력합니다 |
| `--session <id>`, `--continue` | `explorer`, `reviewer`, `critic` | 이전 세션이나 마지막 세션을 이어 갑니다 |
| `--verify <command>` | `worker` | OpenCode가 오류 없이 끝나면 복사본에서 이 테스트를 실행하고 실제 결과를 보고합니다 |

### OpenCode는 프로젝트의 플러그인을 불러옵니다

모든 OpenCode 역할은 자기가 실행되는 프로젝트의 OpenCode 설정과 플러그인을 불러옵니다. macOS의 worker는 샌드박스가 시작되기 전에 원래 폴더에서 그 설정을 읽습니다. OpenCode 파일을 신뢰하는 프로젝트에서만 ds-worker를 실행하세요. `ds-doctor`도 현재 폴더에서 OpenCode를 실행하므로, 신뢰하는 폴더에서 실행하세요.

`direct`는 모델 서버의 주소가 필요합니다. `DS_MODEL_ENDPOINT`가 설정되지 않았으면, `direct`가 OpenCode에 그 주소를 물어보고, 이때 프로젝트의 플러그인도 함께 불러옵니다. 확인하지 않은 프로젝트에서 `direct`를 실행하기 전에 `DS_MODEL_ENDPOINT`를 설정하세요.

## worker로 수정하기

### 1. 테스트와 함께 worker 실행

`--verify`로 `worker`에게 테스트를 주세요. 모델이 오류 없이 끝나면 ds-worker가 복사본에서 그 테스트를 직접 실행합니다. 이 예제는 `src/auth.py`와 `test_auth.py`가 있는 프로젝트를 전제로 합니다:

```console
$ ds-worker worker --verify "python3 test_auth.py" \
    "In src/auth.py, make check_token return 401 for an expired token. Change nothing else."
### STATUS
DONE. Added the expiry check to check_token.
...
--
role=worker outcome=CLEAN_RESULT exit=0 model=local/my-model session=ses_... tools=6 raw_log=...
changed_files=src/auth.py run=20261206-141502-4242-worker work_dir=... sandbox=seatbelt
patch=/Users/you/.local/state/ds-worker/runs/20261206-141502-4242-worker/change.patch
verify exit=0 log=...
```

`outcome=CLEAN_RESULT`는 OpenCode가 오류 없이 끝났고, 보고서에 모든 제목이 있고, 변경이 기록되었고, `--verify`를 줬다면 테스트가 종료 코드 0으로 끝났다는 뜻입니다. 일이 끝났다는 뜻은 아닙니다. `STATUS` 줄도 읽으세요. worker는 `PARTIAL`이나 `BLOCKED`인 채로 `CLEAN_RESULT`로 끝날 수 있습니다.

worker는 코드뿐 아니라 테스트도 고칠 수 있습니다. 테스트 명령은 직접 고르고, 패치에서 테스트와 그 입력이 바뀐 곳을 확인하세요.

worker는 `~/.local/state/ds-worker/runs/<run>/work` 아래의 복사본에서 작업합니다. `--dir`이 git 저장소 안에 있으면, 복사본은 저장소 전체를 담고, 버리는 `.git`을 따로 가집니다. 아니면 복사본은 `--dir`을 담습니다. ds-worker는 `/`, 내 홈 폴더, 그 위의 폴더는 복사하지 않습니다.

복사본에는 `node_modules`나 `.env`처럼 무시된 파일도 들어가므로, 그 안에서 테스트가 돌 수 있습니다. ds-worker는 복사본을 두 개 만듭니다. 시작 상태와 worker의 복사본입니다. macOS(APFS)에서는 처음에 복사본이 대개 디스크를 거의 쓰지 않습니다. Linux(ext4)에서는 각각이 전체 복사이므로, 큰 저장소는 시간과 공간을 씁니다.

다음은 복사하지 않습니다:

- 저장소의 `.git` 폴더
- 서브모듈처럼 그 자체로 저장소인 폴더
- ds-worker 상태 폴더
- 소켓, FIFO, 장치
- Linux에서는 올바른 UTF-8이 아닌 이름

결과의 `excluded` 필드에 각각이 이유와 함께 나옵니다. `--json`으로 읽거나, 실행의 `result.json`에서 읽으세요.

### 2. 패치 읽기

요약이 실행 이름과 그 패치의 경로를 출력합니다. 내 실행이 출력한 패치를 여세요:

```bash
less ~/.local/state/ds-worker/runs/20261206-141502-4242-worker/change.patch
```

복사본이 아니라 패치를 읽으세요. 복사본(`work_dir`)의 내용은 worker가 통제했습니다. 그곳에서 OpenCode, `ds-worker`, 프로젝트 자체 명령을 실행하지 마세요.

패치 전체를 읽으세요. 요약은 두 종류의 파일도 표시합니다:

- `flagged=`는 더 주의해야 할 파일을 표시합니다. ds-worker는 이름이나 바로가기 대상 경로로 표시합니다. 이런 이름의 파일(`package.json`, `.github/`, `.vscode/`, `.idea/`, `.claude/`, `.codex/`, `.gemini/`, `.agents/`, `CLAUDE.md`, `AGENTS.md`, `AGENTS.override.md`, `GEMINI.md`, `.cursor/`, `.cursorrules`, `.devcontainer/`, `.devcontainer.json`, `.envrc`, `.npmrc`, `opencode.json`, `opencode.jsonc`, `.yarn/plugins/`, `.cargo/config.toml`, `lefthook*`, `mise*` 등)은 나중에 어떤 도구가 코드를 실행하게 만들 수 있기 때문입니다. 바깥을 가리키는 바로가기와 새로 쓰거나 수정한 파일 중 git이 바이너리로 보는 파일도 모두 표시됩니다. 패치가 그 내용을 글자로 보여 주지 못하기 때문입니다. 바이너리 파일은 승인하기 전에 풀어서 확인하세요. 이 목록은 완전하지 않습니다. 평범한 스크립트도 코드를 실행할 수 있습니다.
- `ignored (not in the patch, not applied)=`는 내 무시 규칙에 걸리는 파일, 예를 들어 `node_modules/`나 `__pycache__/`를 표시합니다. `--dir`이 git 저장소 안에 있을 때만 이렇게 됩니다. ds-worker는 실행을 시작할 때의 `.gitignore` 파일과 `.git/info/exclude`를 쓰고, 전역 제외 파일(global excludes)은 쓰지 않습니다. 무시된 파일은 절대 반영되지 않습니다.

테스트가 쓴 파일은 무시된 파일이 아니면 패치의 일부입니다. 나머지와 함께 반영됩니다.

### 3. 적용하기

내 실행이 출력한 실행 이름이나, 그 실행 폴더의 경로를 넘기세요:

```bash
ds-worker apply 20261206-141502-4242-worker
```

`apply`는 실행이 복사한 폴더에 그 변경을 쓰고, 종료 코드 0으로 끝납니다. 실행 자체의 기록에서 바이트를 가져와 패치와 대조합니다. 쓴 것과 빼놓은 무시된 파일을 출력합니다. 그다음 시작 상태 복사본과 작업 복사본을 모두 지웁니다. 패치, 로그, 실행 기록은 남습니다. 복사본의 일부를 지울 수 없으면, `apply`는 그래도 종료 코드 0으로 끝나고 남은 것을 알려 줍니다.

`apply`는 git에 아무것도 스테이징하지 않습니다. 저장소 안에서는 `git status`와 `git diff`로 결과를 확인하세요. `git diff`는 새 파일을 보여 주지 않으므로, 새 파일은 직접 여세요.

`--allow-flagged`는 `apply`가 표시된 파일을 쓰게 합니다. 다른 검사를 무시하지는 않습니다. 붙이기 전에 패치에서 표시된 파일을 모두 읽으세요.

다음 경우에 `apply`는 종료 코드 2로 거부하고, 내 파일을 하나도 바꾸지 않습니다. 메시지에 이유가 나오고, 해당하는 경로가 있으면 경로도 나옵니다.

| 이유 | 이렇게 하세요 |
|---|---|
| 실행이 `CLEAN_RESULT`로 끝나지 않았습니다. 예를 들어 테스트가 실패했거나, 시간 제한으로 끝났거나, 보고서가 불완전했습니다. | 결과를 읽고 worker를 다시 실행하세요. 이런 실행은 절대 반영되지 않습니다. |
| 실행 뒤에 패치에 든 파일이 내 폴더에서 바뀌었습니다. | 지금 파일을 기준으로 worker를 다시 실행하세요. |
| 실행 뒤에 경로 중간의 폴더가 링크나 파일, 또는 별도 git 저장소가 되었습니다. | 그 폴더를 확인한 뒤 worker를 다시 실행하세요. |
| 패치에 표시된 파일이 있습니다. | 그 파일을 읽은 뒤 `--allow-flagged`를 붙이세요. |
| 대소문자나 유니코드 표기만 다른 두 이름이 있거나, 파일과 폴더가 자리를 바꿉니다. | 이런 변경은 직접 반영하세요. |
| `.git` 안의 경로처럼 안전하지 않은 경로가 있거나, 패치나 기록이나 파일 목록이 무결성 검사를 통과하지 못합니다. | 그 실행을 지우고 worker를 다시 실행하세요. |
| 실행이 끝나지 않았거나 이미 반영되었습니다. | worker를 다시 실행하세요. |
| 같은 폴더나 같은 실행에 다른 `apply`가 진행 중입니다. | 끝날 때까지 기다리세요. |

`apply`가 종료 코드 1로 끝나면 중간에 실패한 것입니다. 쓴 것을 나열하고, 실행은 남겨 둡니다.

## 안전

`worker`에게 실제 일을 주기 전에 이 절을 읽으세요.

**읽기 전용 역할.** `explorer`, `reviewer`, `critic`에 기본 포함된 에이전트는 파일을 고치거나 명령을 실행할 수 없습니다. ds-worker는 OpenCode를 실행할 때마다 그 역할의 에이전트가 쓸 수 있는 도구를 확인합니다. 에이전트가 파일을 고치거나, 명령을 실행하거나, 역할의 목록에 없는 도구를 쓸 수 있으면 거부합니다. OpenCode가 그래도 제한 없는 기본 에이전트를 실행하면, ds-worker는 종료 코드 3으로 끝납니다. 그 결과는 버리고, 프로젝트에 변경이 있는지 확인하세요.

**worker는 내 권한으로 명령을 실행합니다.** ds-worker 자신은 `ds-worker apply`에서만 내 폴더에 씁니다. worker의 명령이 내 폴더에 닿을 수 있는지는 샌드박스에 달려 있습니다.

**macOS.** worker와 `--verify` 테스트는 샌드박스(`sandbox-exec`) 안에서 실행됩니다:

- worker의 복사본, 그 실행의 `tmp`와 OpenCode 폴더, `/dev/null` 같은 몇몇 장치에만 쓸 수 있습니다.
- 이 컴퓨터와 모델 서버의 포트에만 접속할 수 있고, 호스트 이름을 조회할 수 있습니다. 그 포트를 쓰는 호스트는 어디든 닿을 수 있습니다. ds-worker가 모델 서버의 주소를 찾지 못하면 포트는 443이 되고, 이는 웹 대부분을 엽니다.
- macOS 서비스는 사용자 이름을 찾아 주는 하나만 쓸 수 있습니다. OpenCode의 배경 서비스에 닿거나, 앱을 열거나, 환경설정을 쓰거나, Apple 이벤트를 보내거나, 클립보드·단축어·키체인을 쓰거나, 샌드박스 밖의 프로그램을 멈추거나, 내 터미널을 쓸 수 없습니다.
- 내가 읽을 수 있는 것은 모두 읽을 수 있습니다. 복사본의 `.env`도 포함됩니다. 다만 다른 터미널 탭 같은 터미널 장치는 읽을 수 없습니다.

샌드박스를 켜 두세요. 샌드박스가 있으면 worker는 내 폴더나, `apply`가 신뢰하는 실행 기록에 쓸 수 없습니다.

**Linux.** Linux에서 ds-worker는 자체 샌드박스가 없습니다. worker와 `--verify` 테스트는 ds-worker를 실행한 계정으로 실행됩니다. 그 계정이 쓸 수 있는 곳 어디에나 쓸 수 있고, 네트워크를 쓰고, 실행 기록을 바꿀 수 있습니다. 그래서 `apply`의 검사는 그 계정이 격리된 만큼만 믿을 수 있습니다. ds-worker를 컨테이너나 별도 계정에서, 프로젝트의 복사본과 그 환경 전용 `DS_STATE_DIR`로 실행하세요. 그 환경에는 진짜 폴더에 쓸 권한을 주지 말고, 그 일에 필요한 네트워크와 자격 증명만 주세요. 그 환경이 만든 패치를 읽은 뒤, 진짜 폴더에는 직접 옮기세요. 예를 들어 `git apply`를 쓸 수 있습니다.

**취소와 시간 제한.** 한 단계가 끝나면, 스스로 끝났든 시간 제한이나 취소나 오류로 끝났든, ds-worker는 그 단계가 시작한 프로세스와 그 자식 중 찾은 것을 멈춥니다. 다음은 살아남을 수 있습니다:

- 자기만의 세션으로 옮겨 가서, ds-worker가 살펴볼 때 그 단계와 이어지지 않는 자식 프로세스
- 정리를 시작하고 2초 안에 멈췄는지 확인하지 못한 프로세스. ds-worker가 표준 오류에 그 번호를 알려 줍니다.
- ds-worker가 프로세스 목록을 볼 수 없는 환경의 모든 프로세스. 이때도 그렇다고 알려 줍니다.

ds-worker는 프로세스 목록을 읽은 뒤 번호로 프로세스를 멈춥니다. 그 사이에 프로세스가 끝나고 시스템이 그 번호를 새 프로그램에 주면, 그 새 프로그램이 대신 멈출 수 있습니다. ds-worker는 이 틈을 막지 못합니다.

**로그.** 각 실행의 로그는 `~/.local/state/ds-worker/runs`에 있습니다. 모델과 OpenCode가 보고한 내용이 들어 있습니다. 내 계정만 읽을 수 있습니다. 실행 폴더 전체를 민감한 것으로 다루세요. 지울 때까지 `.env` 같은 내 파일의 복사본을 담을 수 있습니다. 실행 하나를 버리려면 그 폴더를 지우세요. 이 예의 실행 이름을 내 실행 이름으로 바꾸고, 실행하기 전에 확인하세요:

```bash
rm -rf ~/.local/state/ds-worker/runs/20261206-141502-4242-worker
```

## 종료 코드

| 코드 | 결과 | 뜻 |
|---|---|---|
| 0 | `CLEAN_RESULT` | 보고서에 그 역할이 요구하는 것이 다 있습니다. `--verify`를 줬으면 테스트가 종료 코드 0으로 끝났습니다. |
| 1 | `FAILED` | OpenCode나 모델 서버가 실패했거나, ds-worker가 변경을 기록하지 못했습니다. |
| 2 | 없음 | ds-worker가 시작하기 전에 요청을 거부했습니다. 예를 들어 잘못된 옵션이나 안전하지 않은 `--dir`입니다. |
| 3 | `UNRESTRICTED_AGENT` | OpenCode가 그 역할이 허용하는 것보다 많은 권한을 가진 에이전트를 실행했습니다. 그 결과는 버리세요. |
| 3 | `SANDBOX_NOT_APPLIED` | worker 샌드박스를 적용할 수 없었습니다. |
| 4 | `FINAL_ARTIFACT_MISSING` | 보고서에 제목이 빠졌거나 유효하지 않거나, OpenCode가 오류를 보고했거나, `direct`가 HTTP 2xx에서 오류·불완전 응답(`length`, `content_filter`, 빈 응답/비-JSON)을 돌려주었습니다. |
| 5 | `VERIFY_FAILED` | `--verify` 테스트가 실패했습니다. 변경이 끝나지 않았습니다. |
| 124 | `IDLE_TIMEOUT` 또는 `MAX_RUNTIME` | 시간 제한으로 실행이 끝났습니다. |
| 130 | `INTERRUPTED` | 실행이 취소되었습니다. |

시작하기 전에 실패하거나 취소된 실행은 결과 없이 종료 코드만 돌려줍니다.

## 문제가 생기면

먼저 `ds-doctor`를 실행하세요. 무엇이 빠졌는지 알려 줍니다. 아래 표에서 `./install.sh`를 실행하라고 하면, 지켜 둔 ds-worker 폴더에서 실행하세요.

| 이렇게 나오면 | 이렇게 하세요 |
|---|---|
| `is not listed by opencode debug agents` | `./install.sh`를 실행하세요. 그래도 나오면 같은 `ds-worker` 명령을 내 터미널에서 실행해 보세요. 거기서 되면 코딩 에이전트 자체의 샌드박스가 OpenCode를 막고 있는 것입니다. |
| `has more permissions here than its role allows` | `./install.sh`를 실행하세요. 그래도 메시지가 나오면 프로젝트에서 같은 이름의 에이전트를 찾아보세요. |
| 종료 코드 3과 `SANDBOX_NOT_APPLIED` (macOS) | 메시지를 읽으세요. 대개 에이전트 자체의 샌드박스가 원인입니다. macOS는 다른 샌드박스 안에서 샌드박스를 시작할 수 없기 때문입니다. 그 밖에서 `ds-worker`를 실행하세요. 거부가 `--verify`에서 났다면 worker는 이미 복사본에서 실행을 마쳤습니다. 내 폴더는 그대로입니다. |
| `--verify` 로그의 `Operation not permitted` | 샌드박스가 테스트가 한 일을 거부한 것입니다. 흔히 복사본 밖에 쓰려 한 경우로 홈 폴더의 캐시가 그렇고, 키체인 같은 macOS 서비스일 수도 있습니다. 무엇이 거부됐는지는 `log show --last 10m --predicate 'eventMessage CONTAINS "ds-worker"'`가 알려 줍니다. 단, 모든 프로그램이 시작할 때 일으키는 거부 세 가지는 기록되지 않습니다. 캐시를 프로젝트 안으로 돌리거나, 그 테스트를 빼세요. 그런 뒤 worker를 다시 실행하세요. `apply` 뒤에 그 테스트를 직접 실행하세요. |
| `--verify`의 인증서 오류 (macOS), 예: `SSL certificate problem: unable to get local issuer certificate` | 샌드박스가 macOS 자체의 인증서 서비스를 막습니다. 그러면 Apple의 `curl`, `git`, Xcode의 `python3`가 올바른 인증서 일부도 거부합니다. OpenCode와 Node는 영향이 없습니다. 테스트 명령 안에서 `curl`이나 `git`에 최신 인증서 묶음을 주거나(`curl --cacert`, `GIT_SSL_CAINFO=...`; 물려받은 `GIT_*` 변수는 지워집니다), `apply` 뒤에 그 테스트를 직접 실행하세요. |
| `--verify`가 비공개 git 의존성을 받아 오지 못함 | worker와 테스트에는 `GIT_SSH_COMMAND`나 `GIT_ASKPASS` 같은 `GIT_*` 변수가 넘어가지 않습니다. 그 테스트 없이 worker를 다시 실행하고, `apply` 뒤에 테스트를 직접 실행하세요. |
| 호스팅 모델을 쓰는 샌드박스 안의 `worker`가 로그인하지 못함 (macOS) | worker 실행마다 빈 데이터로 OpenCode를 시작하므로, `opencode auth login`으로 한 로그인이 없습니다. 아직 시험하지 않은 부분입니다. `opencode.jsonc`에 `"apiKey": "{env:MY_KEY}"`처럼 키를 주세요. worker의 명령과 테스트도 그 변수를 읽을 수 있으므로, 이 용도로만 만든 키를 쓰세요. |
| 종료 코드 4 | 다시 요청하세요. `explorer`, `reviewer`, `critic`은 `--session <id>`로 세션을 이어갈 수 있습니다. |
| 종료 코드 5 | `verify exit=`에 나온 테스트 로그를 읽으세요. 일이나 테스트를 고치고, worker를 다시 실행하세요. |
| 종료 코드 124 | 그 실행은 반영할 수 없습니다. 결과에 패치가 나오면 읽어서 worker가 어디까지 했는지 보세요. 그런 뒤 다시 시도하세요. |

`DS_WORKER_SANDBOX=off`는 macOS 샌드박스를 끕니다. 평소에 쓰는 해결책이 아닙니다. 샌드박스가 없으면 worker가 내 폴더와 실행 기록에 쓸 수 있습니다. 내가 결정할 때만 끄고, 에이전트가 요청했다는 이유로는 절대 끄지 마세요.

## 설정

설정은 `~/.config/ds-worker/config`에 있고, 한 줄에 `KEY=value` 하나입니다. ds-worker는 이 파일을 읽기만 하고 실행하지 않습니다. 값 앞뒤의 공백과 뒤에 붙은 ` # comment`는 버립니다. 따옴표로 감싸면 `#`과 공백이 그대로 남습니다.

같은 이름의 환경변수는 비어 있지 않으면 한 번의 호출에서 우선합니다. `--model`, `--max-runtime`, `--idle-timeout` 같은 옵션은 둘보다 우선합니다. `DS_CONFIG`는 다른 설정 파일을 지정합니다. `ds-doctor --config`는 지금 적용되는 값과 각 값의 출처를 보여 줍니다.

| 설정 | 기본값 | 뜻 |
|---|---|---|
| `DS_MODEL` | 없음 | `critic`을 뺀 모든 역할의 모델 |
| `DS_MODEL_CRITIC` | OpenCode의 기본 모델 | `critic`의 모델 |
| `DS_IDLE_TIMEOUT` | `1200` | 새 출력이 없는 채로 이 초가 지나면 OpenCode를 멈춥니다. `0`은 멈추지 않는다는 뜻입니다. `direct`와 `--verify`에는 이 제한이 없습니다. |
| `DS_MAX_RUNTIME` | `3600` | 어쨌든 이 초가 지나면 모델을 멈춥니다. 0보다 커야 합니다. `--verify`는 같은 길이의 제한을 따로 받습니다. |
| `DS_MODEL_ENDPOINT` | OpenCode에서 읽음 | 모델 서버의 주소, `direct` 전용 |
| `DS_MODEL_API_KEY_ENV` | 없음 | API 키가 든 변수의 *이름*, `direct` 전용 |
| `DS_STATE_DIR` | `~/.local/state/ds-worker` (`$XDG_STATE_HOME`이 있으면 `$XDG_STATE_HOME/ds-worker`) | 로그와 worker 실행 |
| `DS_WORKER_SANDBOX` | macOS는 `on`, 그 밖은 `off` | worker 샌드박스, macOS 전용 |

폴더 복사와 변경 기록은 두 시간 제한 어디에도 포함되지 않습니다.

## 업데이트, 제거, 개발

업데이트하려면, 지켜 둔 ds-worker 폴더에서 이것을 실행하세요:

```bash
git pull && ./install.sh
```

ds-worker를 제거하려면, 먼저 남겨 둘 파일과 백업을 아래 폴더들 밖으로 옮기세요. 아래는 기본 경로입니다. `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `DS_STATE_DIR`을 설정했다면 내 경로를 쓰세요. 그다음 bash나 zsh에서 이것들을 실행하세요. 중괄호 목록은 둘 중 하나가 필요합니다.

```bash
rm -f ~/.local/bin/ds-{worker,doctor} ~/.{claude,codex}/skills/worker ~/.config/opencode/agent/{ds-explorer,ds-reviewer,ds-worker,doc-critic}.md
rm -rf ~/.config/opencode/skills/worker ~/.config/ds-worker
```

두 번째 명령은 `install.sh`가 그 두 폴더 안에 만든 백업도 지웁니다. 명령, 스킬 링크, 에이전트 바로 옆에 만든 백업(`~/.local/bin`, `~/.claude/skills`, `~/.codex/skills`, `~/.config/opencode/agent`의 `*.bak.*`)은 남습니다. 더 필요 없으면 직접 지우세요. 로그, worker 실행, `apply` 잠금(`locks/`)은 `~/.local/state/ds-worker`에 남습니다. worker 실행에는 내 폴더의 복사본이 들어 있습니다. 실행 중인 `apply`가 없을 때 `runs`와 `locks`만 직접 지우세요(`DS_STATE_DIR`이 다른 파일과 공유될 수 있으므로 상위 폴더 전체를 지우지 마세요):

```bash
rm -rf ~/.local/state/ds-worker/runs ~/.local/state/ds-worker/locks
```

개발하려면:

- 코드는 `src/`의 TypeScript입니다. `npm install`을 한 번 실행하세요.
- 고칠 때마다 `npm run build`를 실행하세요. 타입을 검사하고, 명령이 실행하는 JavaScript를 `skills/worker/lib/`에 씁니다. 둘 다 커밋하세요.
- 테스트는 `bash tests/run-all.sh`로 실행하세요. 테스트 파일들을 동시에 돌리고, 샌드박스 테스트 두 개만 차례로 돌립니다. `jq`가 필요하고, 모델은 호출하지 않습니다. `npm install`, `shellcheck`, `opencode`가 없으면 그것이 필요한 테스트는 `SKIP`을 출력합니다. `tests/test_types.sh`는 코드를 다시 빌드하고, 결과가 `skills/worker/lib/`의 JavaScript와 다르면 실패합니다.
- 단위 테스트와 성질 테스트는 `tests/unit/`에 있습니다(TypeScript, `node:test`와 fast-check). `tests/test_unit.sh`가 실행합니다. 후보(candidates)와 왕복(round-trip) 성질 테스트에서 무작위 사례를 더 돌리려면 `DS_PROPERTY_RUNS=300`을 주세요. 왕복(round-trip) 테스트의 실패한 사례는 seed와 path를 출력합니다. `DS_PROPERTY_SEED`와 `DS_PROPERTY_PATH`로 다시 재현하세요.
- `tests/test_tla.sh`는 `apply`의 잠금을 모델 검사합니다(`models/`). `java`와 [TLA+ 릴리스](https://github.com/tlaplus/tlaplus/releases)의 `tools/tla2tools.jar`가 필요합니다. 없으면 `SKIP`을 출력합니다. `DS_TLA_FULL=1`이면 몇 분 걸리는 프로세스 4개 검사도 돌립니다.
- macOS에서는 다른 샌드박스 밖에서 테스트를 실행하세요. 그러지 않으면 샌드박스 테스트가 `SKIP`을 출력합니다.

에이전트는 [SKILL.md](skills/worker/SKILL.md)를 읽습니다. worker의 복사본, 변경 기록, `apply`가 어떻게 동작하는지는 [worker-copy.md](skills/worker/references/worker-copy.md)에 있습니다. 코드가 의존하는 OpenCode 동작은 [opencode-cli.md](skills/worker/references/opencode-cli.md)에 있습니다. 역할이 돌려준 결과를 확인하는 방법은 [verification.md](skills/worker/references/verification.md)에 있습니다.

[MIT 라이선스](LICENSE)
