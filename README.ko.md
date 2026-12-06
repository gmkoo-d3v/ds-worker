# ds-worker

[English](README.md) · **한국어**

생각은 코딩 에이전트가, 발품은 로컬 모델이 맡습니다.

ds-worker를 쓰면 Claude Code, Codex, OpenCode가 작은 일을 내 컴퓨터나 내부망에 있는 모델에게 맡길 수 있습니다. 그 모델이 코드를 뒤지거나 긴 로그를 읽는 동안, 에이전트는 일을 시키고 보고서를 읽는 데만 토큰을 씁니다.

```mermaid
flowchart LR
  A["코딩 에이전트<br>결정하고 확인"] -- 작은 일 하나 --> B[ds-worker]
  B --> C["내 모델<br>읽기, 검색, 수정"]
  C -- 보고서 --> B
  B -- "보고서, 바뀐 파일, 테스트 결과" --> A
```

## 이렇게 말하면 됩니다

에이전트에게 평소처럼 말하세요.

| 이렇게 말하면 | 실행되는 역할 | 파일 수정 |
|---|---|---|
| "로컬 모델한테 `checkToken`을 호출하는 곳을 다 찾게 해 줘." | `explorer` | 불가 |
| "`test.log`가 왜 실패했는지 로컬 모델한테 알아보게 해 줘." | `reviewer` | 불가 |
| "이건 로컬 모델한테 맡겨. 만료된 토큰이면 `checkToken`이 401을 반환하게 하고 `npm test`로 확인해." | `worker` | **가능** |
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

`direct`는 OpenCode를 거치지 않고 질문 하나와 첨부 파일을 모델에게 바로 보냅니다. 모든 옵션은 `ds-worker --help`에 나옵니다.

### 확인할 수 있는 수정

모델은 끝나지 않은 일을 끝났다고 말할 때가 있습니다. `worker`에 테스트를 함께 주면 ds-worker가 직접 실행합니다.

```console
$ ds-worker worker --verify "python3 test_auth.py" \
    "In src/auth.py, make check_token return 401 for an expired token. Change nothing else."
### STATUS
`DONE` — added the expiry check ...
--
role=worker outcome=CLEAN_RESULT exit=0 ...
changed_files=src/auth.py ...
verify exit=0 ...
```

`--` 아래 줄은 모델이 아니라 ds-worker가 쓴 것입니다.

변경을 내 파일에 넣기 전에 먼저 보려면 `--worktree`를 붙이세요. 모델은 마지막 커밋의 별도 사본에서 작업합니다. 결과가 마음에 들면 저장소 최상위 폴더에서, ds-worker가 출력한 `dir=` 경로를 넣어 실행하세요.

```bash
dir=<dir= 경로>
git -C "$dir" add -A && git -C "$dir" diff --cached --binary --merge-base "$(git rev-parse HEAD)" | git apply && git worktree remove --force "$(git -C "$dir" rev-parse --show-toplevel)"
```

## 안전

- `explorer`, `reviewer`, `critic`은 파일을 고치거나 명령을 실행할 수 없습니다. ds-worker가 실행할 때마다 확인하고, 프로젝트가 이 제한을 풀어 두었으면 시작하지 않습니다.
- `worker`는 내 계정 권한으로 **명령을 실행할 수 있습니다.** macOS에서는 샌드박스(`sandbox-exec`) 안에서 돕니다. 작업 폴더, 임시 폴더, `ds-worker` 전용 OpenCode 폴더에만 쓸 수 있고, 이 컴퓨터와 모델 서버의 포트에만 접속할 수 있습니다. 저장소의 `.git` 설정과 훅은 고칠 수 없고, OpenCode 배경 서비스에도 접속할 수 없습니다. 읽기는 내 계정이 읽을 수 있는 것을 모두 읽을 수 있고, 이 컴퓨터의 다른 서비스에는 접속할 수 있으며, 443 포트를 쓰는 외부 모델이면 사실상 웹 전체에 접속할 수 있습니다. Linux에서는 `ds-worker`가 자체 샌드박스를 두지 않습니다. 다른 AI 도구처럼 bubblewrap과, `chmod`로 권한을 정한 별도 계정으로 격리하세요. 그 계정이 프로젝트의 `.git/config`와 `.git/hooks`에는 쓸 수 없게 하세요. 거기 적힌 내용은 나중에 내가 `git`을 쓸 때 실행됩니다.
- 실행을 취소하거나 시간 제한에 걸리면 그 실행이 시작한 프로세스도 함께 종료합니다. 종료됐는지 확인할 수 없으면 그렇다고 알려 줍니다.
- 모델이 쓰고, 읽고, 실행한 내용은 `~/.local/state/ds-worker/runs`에 기록되며, 나만 읽을 수 있습니다.

## 문제가 생기면

먼저 `ds-doctor`를 실행하세요. 무엇이 빠졌는지 알려 줍니다.

| 이렇게 나오면 | 이렇게 하세요 |
|---|---|
| `is not listed by opencode debug agents` | `./install.sh`를 실행하세요. 에이전트가 샌드박스 안에서 명령을 실행한다면 `ds-worker`는 밖에서 실행하게 하세요. |
| `has more permissions here than its role allows` | `./install.sh`를 실행하세요. 그래도 나오면 프로젝트에 같은 이름의 에이전트가 있는지 보세요. |
| 종료 코드 3과 `the worker sandbox could not be applied` | 에이전트의 샌드박스 밖에서 `ds-worker`를 실행하게 하거나, 그 호출만 `DS_WORKER_SANDBOX=off`로 하세요. |
| `--verify` 로그에 `Operation not permitted` | 테스트가 폴더 밖, 예를 들어 홈 폴더의 캐시에 쓰려 한 것입니다. 캐시를 프로젝트 안으로 돌리거나, 그 호출만 `DS_WORKER_SANDBOX=off`로 하세요. |
| 종료 코드 4 | 최종 보고서가 없거나 덜 쓰였습니다. 다시 시키거나 `--session <id>`로 이어서 하세요. |
| 종료 코드 5 | `--verify` 테스트가 실패했습니다. 수정이 끝나지 않은 것입니다. |
| 종료 코드 124 | 시간 제한에 걸렸습니다. 다시 시키기 전에 바뀐 파일을 먼저 보세요. |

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
| `DS_STATE_DIR` | `~/.local/state/ds-worker` | 로그와 worktree 위치 |
| `DS_WORKER_SANDBOX` | macOS는 `on`, 그 밖은 `off` | `worker`의 샌드박스 (macOS 전용) |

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

두 번째 명령은 `install.sh`가 그 폴더들에 만든 백업(`*.bak.*`)도 지웁니다. 로그와 worktree는 `~/.local/state/ds-worker`에 남습니다. 이 폴더를 지웠다면 `--worktree`를 썼던 저장소에서 `git worktree prune`을 실행하세요.

에이전트가 읽는 스킬은 [SKILL.md](skills/worker/SKILL.md)이고, 코드가 의존하는 OpenCode 동작은 [opencode-cli.md](skills/worker/references/opencode-cli.md)에 있습니다.

[MIT 라이선스](LICENSE)
