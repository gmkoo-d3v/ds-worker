# ds-worker

[English](README.md) · **한국어**

생각은 코딩 에이전트가, 발품은 로컬 모델이 맡습니다.

ds-worker를 쓰면 Claude Code, Codex, OpenCode가 작은 일을 내 컴퓨터나 내부망에 있는 모델에게 맡길 수 있습니다. 그 모델이 코드를 뒤지거나 긴 로그를 읽는 동안, 에이전트는 일을 시키고 보고서를 읽는 데만 토큰을 씁니다.

```mermaid
flowchart LR
  A["코딩 에이전트<br>결정하고 확인"] -- 작은 일 하나 --> B[ds-worker]
  B --> C["내 모델<br>읽기, 검색, 수정"]
  C -- 보고서 --> B
  B -- "보고서, 바뀐 파일, 패치, 테스트 결과" --> A
  A -- "검토 후 ds-worker apply" --> D[내 폴더]
```

## 이렇게 말하면 됩니다

에이전트에게 평소처럼 말하세요.

| 이렇게 말하면 | 실행되는 역할 | 파일 수정 |
|---|---|---|
| "로컬 모델한테 `checkToken`을 호출하는 곳을 다 찾게 해 줘." | `explorer` | 불가 |
| "`test.log`가 왜 실패했는지 로컬 모델한테 알아보게 해 줘." | `reviewer` | 불가 |
| "이건 로컬 모델한테 맡겨. 만료된 토큰이면 `checkToken`이 401을 반환하게 하고 `npm test`로 확인해." | `worker` | **가능**. 사본에서 고치고, 에이전트가 검토한 뒤 반영 |
| "`docs/plan.md`를 ds-worker critic한테 검토받아 줘." | `critic` | 불가 |

## 설치

macOS나 Linux, [OpenCode](https://opencode.ai) v2, [Node.js](https://nodejs.org) 18 이상, `git`, `curl`이 필요합니다. 우분투에서 `apt install nodejs`로 설치되는 Node.js로도 충분합니다.

**1. OpenCode에 모델을 추가합니다.** vLLM, llama.cpp, Ollama, LM Studio처럼 OpenAI 호환 API가 있는 서버면 됩니다. 모델은 도구 호출(tool call)을 지원해야 합니다. `~/.config/opencode/opencode.jsonc`에 넣으세요.

```jsonc
{
  "providers": {
    "local": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://localhost:8000/v1", "apiKey": "none" },
      "models": { "my-model": {} }   // 서버에서 쓰는 모델 이름
    }
  }
}
```

호스팅 모델을 쓰려면 `opencode auth login`을 실행하고 `opencode models`에 나오는 이름을 고르세요.

**2. ds-worker를 설치합니다.** 설치된 명령은 이 폴더로 연결된 링크이니 폴더를 지우지 마세요.

```bash
git clone https://github.com/gmkoo-d3v/ds-worker.git && cd ds-worker
./install.sh --model local/my-model
```

**3. 확인합니다.** `FAIL`이 나오는 줄이 없어야 합니다. 명령을 찾을 수 없다고 나오면 `~/.local/bin`을 `PATH`에 추가하세요.

```bash
ds-doctor
```

`critic`은 다른 모델을 지정할 때 가장 쓸모 있습니다: `./install.sh --critic-model <provider/model>`

## 터미널에서 직접 쓰기

```bash
ds-worker explorer "List every caller of checkToken, with file:line."
ds-worker reviewer --file test.log "What is the root cause of this failure?"
ds-worker direct --file test.log "Which assertion failed?"
```

`direct`는 질문 하나와 첨부 파일을 모델에게 바로 보냅니다. 질문은 OpenCode를 거치지 않습니다. 다만 `DS_MODEL_ENDPOINT`가 설정되지 않았으면 서버 주소를 찾으려고 그 폴더에서 `opencode debug config --standalone`을 실행하고, 이때 프로젝트의 OpenCode 플러그인이 로드됩니다. 확인하지 않은 프로젝트에서는 `DS_MODEL_ENDPOINT`를 설정하세요. 모든 옵션은 `ds-worker --help`에 나옵니다.

### 확인할 수 있는 수정

`worker`는 내 폴더에 직접 쓰지 않습니다. `~/.local/state/ds-worker/runs/<run>/` 아래의 사본에서 작업합니다. `--dir`이 git 저장소 안에 있으면 저장소 전체를, 아니면 `--dir`을 복사합니다.

모델은 끝나지 않은 일을 끝났다고 말할 때가 있습니다. `worker`에 테스트를 함께 주면 ds-worker가 사본에서 직접 실행합니다.

```console
$ ds-worker worker --verify "python3 test_auth.py" \
    "In src/auth.py, make check_token return 401 for an expired token. Change nothing else."
### STATUS
`DONE` — added the expiry check ...
--
role=worker outcome=CLEAN_RESULT exit=0 ...
changed_files=src/auth.py run=20261206-141502-4242-worker work_dir=... sandbox=seatbelt
patch=/Users/you/.local/state/ds-worker/runs/20261206-141502-4242-worker/change.patch
verify exit=0 ...
```

`--` 아래 줄은 모델이 아니라 ds-worker가 쓴 것입니다. 패치를 읽어 보고, 괜찮으면 내 폴더에 반영하세요.

```bash
less ~/.local/state/ds-worker/runs/20261206-141502-4242-worker/change.patch
ds-worker apply 20261206-141502-4242-worker
```

다음 중 하나에 해당하면 `apply`는 아무것도 쓰지 않고 종료 코드 2로 끝납니다.

- 실행이 `CLEAN_RESULT`로 끝나지 않았습니다(예: `--verify` 실패, 시간 제한, 취소). 이런 실행은 반영하지 않습니다. worker를 다시 실행하세요.
- 실행 뒤에 패치에 든 파일이 내 폴더에서 바뀌었습니다. 지금 파일을 기준으로 worker를 다시 실행하세요.
- 실행 뒤에 경로 중간의 폴더가 별도 git 저장소가 되었습니다.
- 패치에 주의 대상 파일(flagged)이 있습니다. 나중에 어떤 도구가 코드를 실행하게 만드는 파일로, `package.json`, `.github/`, `.vscode/`, `.claude/`, `CLAUDE.md`, `AGENTS.md`, `.cursor/`, `.devcontainer/`, `.envrc` 같은 것입니다. git이 바이너리로 보는 내용(NUL 바이트)이 든 파일도 모두 해당합니다. 패치가 그 내용을 글자로 보여 주지 못하기 때문입니다. 패치에서 그 부분을 읽어 본 뒤(바이너리 부분은 풀어서 확인한 뒤) `--allow-flagged`를 붙이세요.
- 대소문자나 유니코드 표기만 다른 두 이름이 있거나, 파일과 폴더가 서로 자리를 바꿨습니다. 이런 변경은 직접 반영하세요.
- 실행이 끝나지 않았거나 이미 반영된 실행이거나, 같은 폴더나 같은 실행에 다른 `apply`가 진행 중입니다.

내 무시 규칙(실행을 시작할 때의 `.gitignore`와 `.git/info/exclude`)에 걸리는 파일, 예를 들어 `node_modules/`나 `__pycache__/`는 worker나 `--verify`가 썼더라도 패치에서 빠지고 반영되지 않습니다. 결과의 `ignored`에 목록이 나오고, `apply`의 메시지에도 나옵니다. 그 밖에 실행이 바꾼 것은 `--verify`가 쓴 파일까지 모두 반영됩니다.

사본(`work_dir`)에는 worker가 쓴 내용이 들어 있습니다. 거기서 OpenCode나 `ds-worker`, 프로젝트 자체 명령을 실행하지 마세요. 대신 패치를 읽으세요. ds-worker는 상태 폴더 안의 `--dir`과 `.git` 폴더 안의 `--dir`을 거부합니다.

`apply`가 성공하면 사본은 지워지고, 패치와 로그는 남습니다. 사본 일부를 지울 수 없으면(worker가 잠근 파일) `apply`는 그대로 성공하고 남은 것을 알려 줍니다. `apply`는 git에 아무것도 스테이징하지 않습니다. 결과는 `git status`와 `git diff`로 확인하세요.

사본에는 `node_modules`나 `.env`처럼 git이 무시하는 파일도 들어가므로, 사본에서도 `--verify`가 그대로 돕니다. macOS(APFS)에서는 복사 비용이 거의 없지만, Linux(ext4)에서는 전체를 실제로 복사하므로 저장소가 크면 시간과 디스크가 듭니다. `.git`, 따로 저장소인 폴더(서브모듈), 소켓 같은 특수 파일은 복사하지 않습니다. 결과의 `excluded`에 하나하나 이유와 함께 나옵니다.

## 안전

- `explorer`, `reviewer`, `critic`은 파일을 고치거나 명령을 실행할 수 없습니다. ds-worker가 실행할 때마다 확인하고, 프로젝트가 이 제한을 풀어 두었으면 시작하지 않습니다.
- `worker`는 내 계정 권한으로 **명령을 실행할 수 있습니다.** 다만 실행 중에 ds-worker가 내 폴더에 쓰는 일은 없습니다. worker는 사본에서 일하고, 내 폴더에 쓰는 것은 검토 뒤에 실행하는 `ds-worker apply`뿐입니다.
- macOS에서는 worker가 샌드박스(`sandbox-exec`) 안에서 돕니다. 쓸 수 있는 곳은 자기 사본, 그 실행 전용 `tmp` 폴더, 그 실행 전용 OpenCode 데이터뿐이고, 접속할 수 있는 곳은 이 컴퓨터와 모델 서버의 포트뿐입니다. OpenCode 배경 서비스 접속, 앱 열기, 환경설정 쓰기, Apple 이벤트 보내기도 막혀 있습니다. 읽기는 막지 않습니다. 사본에 든 `.env`를 포함해 내 계정이 읽을 수 있는 것은 모두 읽을 수 있습니다. 이 컴퓨터의 다른 서비스에는 접속할 수 있고, 443 포트를 쓰는 외부 모델이면 사실상 웹 전체에 접속할 수 있습니다.
- Linux에서는 ds-worker가 자체 샌드박스를 두지 않습니다. 사본 덕분에 ds-worker가 내 폴더에 쓰지는 않지만, worker가 실행하는 명령은 내 계정이 쓸 수 있는 곳 어디에나 쓸 수 있습니다. 격리는 실행 환경이 맡아야 합니다. bubblewrap과, `chmod`로 권한을 정한 별도 계정을 쓰세요. 그 계정이 프로젝트의 `.git/config`와 `.git/hooks`에는 쓸 수 없게 하세요. 거기 적힌 내용은 나중에 내가 `git`을 쓸 때 실행됩니다.
- 실행을 취소하거나 시간 제한에 걸리면 그 실행이 시작한 프로세스도 함께 종료합니다. 종료됐는지 확인할 수 없으면 그렇다고 알려 줍니다.
- 모델이 쓰고, 읽고, 실행한 내용은 `~/.local/state/ds-worker/runs`에 기록되며, 나만 읽을 수 있습니다. worker 실행의 사본도 반영할 때까지 여기 남습니다. 필요 없는 실행은 `rm -rf ~/.local/state/ds-worker/runs/<run>`으로 지우세요.

## 문제가 생기면

먼저 `ds-doctor`를 실행하세요. 무엇이 빠졌는지 알려 줍니다.

| 이렇게 나오면 | 이렇게 하세요 |
|---|---|
| `is not listed by opencode debug agents` | `./install.sh`를 실행하세요. 에이전트가 샌드박스 안에서 명령을 실행한다면 `ds-worker`는 밖에서 실행하게 하세요. |
| `has more permissions here than its role allows` | `./install.sh`를 실행하세요. 그래도 나오면 프로젝트에 같은 이름의 에이전트가 있는지 보세요. |
| 종료 코드 3과 `the worker sandbox could not be applied` | 에이전트의 샌드박스 밖에서 `ds-worker`를 실행하게 하세요. 막힌 것이 `--verify`라면 worker는 이미 사본에서 실행을 마쳤고, 내 폴더는 그대로입니다. `DS_WORKER_SANDBOX=off`는 평소에 쓰는 해결책이 아닙니다. 모든 경계가 사라져 worker가 내 폴더, 그 실행의 `private.git`, `result.json`에 쓸 수 있게 됩니다. 내가 직접 판단할 때만 쓰고, 에이전트가 요청했다는 이유로 쓰지 마세요. |
| `--verify` 로그에 `Operation not permitted` | 테스트가 사본과 그 실행의 `tmp` 밖에 쓰려 한 것입니다. 예를 들어 홈 폴더의 캐시나 macOS 사용자 임시 폴더입니다(일부 Xcode·clang 도구, `bash -lc` 안에서 인자 없이 부른 `mktemp`). 캐시를 프로젝트 안으로 돌리거나, 그 검사는 `apply` 뒤에 직접 실행하세요. 샌드박스를 끄면 모든 경계가 사라집니다(종료 코드 3 참고). |
| `--verify`가 비공개 git 의존성을 받아 오지 못함 | worker와 `--verify`에는 `GIT_SSH_COMMAND`, `GIT_ASKPASS` 같은 `GIT_*` 환경변수가 넘어가지 않습니다. 그 테스트는 `apply` 뒤에 직접 실행하세요. |
| 샌드박스 안의 `worker`가 외부 모델에 로그인하지 못함 (macOS) | worker는 실행마다 빈 OpenCode 데이터로 시작하므로, `opencode auth login`으로 저장한 로그인이 보이지 않습니다. 아직 시험해 보지 않은 경우입니다. `opencode.jsonc`에 `"apiKey": "{env:MY_KEY}"`처럼 키를 넣으세요. 샌드박스를 꺼도 로그인은 돌아오지 않습니다. worker 실행마다 OpenCode 데이터가 따로 있기 때문입니다. |
| 종료 코드 4 | 최종 보고서가 없거나 덜 쓰였습니다. 다시 시키세요. 읽기 전용 역할이면 `--session <id>`로 이어서 할 수 있습니다. |
| 종료 코드 5 | `--verify` 테스트가 실패했습니다. 수정이 끝나지 않은 것입니다. |
| 종료 코드 124 | 시간 제한에 걸렸습니다. 내 폴더는 바뀌지 않았고, 이 실행은 반영할 수 없습니다. 어디까지 했는지 패치로 확인한 뒤 다시 시키세요. |
| `ds-worker apply`가 종료 코드 2 | 아무것도 쓰지 않았습니다. 메시지에 이유와 경로가 나옵니다. [확인할 수 있는 수정](#확인할-수-있는-수정)을 보세요. |
| `ds-worker apply`가 종료 코드 1 | 반영하다가 중간에 실패했습니다. 그때까지 쓴 것을 보여 주고, 실행은 남겨 둡니다. |

## 설정

설정은 `~/.config/ds-worker/config`에 있습니다. 한 번만 바꾸려면 같은 이름의 환경변수를 쓰세요. 지금 적용된 값은 `ds-doctor --config`로 봅니다. 이 파일은 읽기만 하고 실행하지 않습니다. 한 줄이 `KEY=value` 하나이고, 값 앞뒤의 공백과 뒤에 붙은 ` # 주석`은 버립니다. 따옴표로 감싸면 `#`과 공백이 그대로 남습니다.

| 설정 | 기본값 | 뜻 |
|---|---|---|
| `DS_MODEL` | – | `critic`을 뺀 모든 역할의 모델 |
| `DS_MODEL_CRITIC` | OpenCode 기본 모델 | `critic`의 모델 |
| `DS_IDLE_TIMEOUT` | 1200 | 이 시간(초) 동안 출력이 없으면 중단(0이면 중단 안 함) |
| `DS_MAX_RUNTIME` | 3600 | 출력이 있어도 이 시간(초)이 지나면 중단(0보다 커야 함). `--verify`도 같은 시간을 한 번 더 받음 |
| `DS_MODEL_ENDPOINT` | `opencode.jsonc`의 값 | `direct` 전용: 서버 주소 |
| `DS_MODEL_API_KEY_ENV` | – | `direct` 전용: API 키가 든 환경변수의 *이름* |
| `DS_STATE_DIR` | `~/.local/state/ds-worker` | 로그와 worker 실행(`runs/`) 위치 |
| `DS_WORKER_SANDBOX` | macOS는 `on`, 그 밖은 `off` | `worker`의 샌드박스 (macOS 전용). `off`는 worker의 모든 경계를 없앰 |

## 업데이트, 제거, 개발

```bash
git pull && ./install.sh     # 업데이트
bash tests/run-all.sh        # 테스트. 모델은 호출하지 않음
```

코드는 `src/`의 TypeScript입니다. 처음 한 번 `npm install`을 실행하고, 고칠 때마다 `npm run build`를 실행하세요. 타입을 검사하고, 명령이 실제로 실행하는 JavaScript를 `skills/worker/lib/`에 만듭니다. 둘 다 커밋하세요. 테스트에는 `jq`가 필요하고, JavaScript가 소스보다 오래되면 `tests/test_types.sh`가 실패합니다.

제거하려면 다음을 실행하세요.

```bash
rm -f ~/.local/bin/ds-{worker,doctor} ~/.{claude,codex}/skills/worker ~/.config/opencode/agent/{ds-explorer,ds-reviewer,ds-worker,doc-critic}.md
rm -rf ~/.config/opencode/skills/worker ~/.config/ds-worker
```

두 번째 명령은 `install.sh`가 그 폴더들에 만든 백업(`*.bak.*`)도 지웁니다. 로그와 worker 실행은 `~/.local/state/ds-worker`에 남습니다. worker 실행에는 내 폴더의 사본이 들어 있으니, 다음 명령으로 지우세요.

```bash
rm -rf ~/.local/state/ds-worker/runs
```

에이전트가 읽는 스킬은 [SKILL.md](skills/worker/SKILL.md)이고, 코드가 의존하는 OpenCode 동작은 [opencode-cli.md](skills/worker/references/opencode-cli.md)에 있습니다.

[MIT 라이선스](LICENSE)
