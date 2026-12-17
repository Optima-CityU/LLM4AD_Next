# Docker 本地启动与部署

本目录提供两类 Docker 工作流：

- **贡献者本地开发**：macOS/Linux 使用 `./dev.sh infra`，Windows PowerShell 使用 `.\dev.ps1 infra`，启动 PostgreSQL、Redis、RustFS、mailcatcher、code-server proxy 等基础设施，后端和前端在宿主机运行。
- **本地完整栈 / 部署调试**：macOS/Linux 使用 `./dev.sh full`，Windows PowerShell 使用 `.\dev.ps1 full`，从本地源码构建完整栈；也可以使用 `./start.sh --debug` 运行已发布镜像并暴露调试端口。

完整双语说明见：

- English: [Docker Local Startup](../docs/en/contributing/docker-local.md)
- 中文： [Docker 本地启动](../docs/zh/contributing/docker-local.md)

## 使用

### 安装 Docker

本地启动依赖 Docker Engine 和 Docker Compose v2。推荐安装方式：

- Windows：安装 [Docker Desktop for Windows](https://docs.docker.com/desktop/setup/install/windows-install/)，使用 WSL 2 Linux backend，启动 Docker Desktop 后在 PowerShell 运行 `docker compose version` 验证。
- macOS：安装 [Docker Desktop for Mac](https://docs.docker.com/desktop/setup/install/mac-install/)，启动 Docker Desktop 后运行 `docker compose version` 验证。
- Linux：按发行版安装 [Docker Engine](https://docs.docker.com/engine/install/) 和 [Docker Compose plugin](https://docs.docker.com/compose/install/)。

Windows 用户请使用 PowerShell 运行 `.\dev.ps1 ...`；macOS/Linux 用户使用 `./dev.sh ...`。

### 配置

首次部署请复制示例文件并按需修改：

```bash
cp .env.develop.local.example .env
```

Windows PowerShell：

```powershell
Copy-Item .env.develop.local.example .env
```

`.env` 中以下变量**必须**显式配置（未设置时 compose 会直接报错或服务无法正常工作）：

**安全密钥**

- `SECRET_KEY`：应用密钥，可通过 `python -c "import secrets; print(secrets.token_urlsafe(32))"` 生成
- `PROVIDER_ENCRYPTION_KEY`：供应商凭据加密专用密钥，务必显式设置且设置后不要再变更（留空会回退到 `SECRET_KEY` 派生，`SECRET_KEY` 轮换后会导致已加密的供应商凭据无法解密）。生成方式同上

**管理员账户**

- `FIRST_SUPERUSER`：首个超级管理员邮箱
- `FIRST_SUPERUSER_PASSWORD`：超管密码，至少 8 位

**基础服务凭据**

- `POSTGRES_PASSWORD`：PostgreSQL 数据库密码
- `REDIS_PASSWORD`：Redis 密码
- `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY`：RustFS 对象存储凭据

**项目目录**

- `HOST_PROJECT_HOME`：宿主机上的项目工作目录，必须使用绝对路径，例如 `/srv/llm4ad/app-data` 或 `D:\data\project_home`，不能使用 `./app-data`。
- `DOCKER_PROJECT_HOME`：容器内项目工作目录，默认 `/data/project_home/`；Compose 会把 `HOST_PROJECT_HOME` 挂载到该路径。

**后端运行位置**

`.env.develop.local.example` 适用于 `dev.sh infra` 和宿主机后端。运行 `dev.sh full` 或部署镜像前，请按最后一列调整本地服务地址。使用外部服务时保留自己的地址。

| 变量 | 宿主机后端 | Compose 内的后端 |
| --- | --- | --- |
| `POSTGRES_SERVER` | `localhost` | `db` |
| `REDIS_HOST` | `localhost` | `redis` |
| `RUSTFS_ENDPOINT` | `http://localhost:9000` | `http://rustfs:9000` |
| `SMTP_HOST` | `localhost` | `mailcatcher` |
| `AUTH_BACKEND_URL` | `http://host.docker.internal:8000` | `http://backend:8000` |
| `CHAT_TUNE_CONTAINER_NETWORK` | `false` | `true` |
| `LLM_PROXY_BASE_URL` | `http://host.docker.internal:8000/api/v1/llm4ad/llmproxy` | `http://backend:8000/api/v1/llm4ad/llmproxy` |

工作区容器通过 `LLM_PROXY_BASE_URL` 访问模型代理。即使演化任务的 `LLM_PROXY_ENABLE=false`，研究助手仍需能访问该地址。如果 Docker 无法解析 `host.docker.internal`，请在两个回连地址中填写容器能访问的宿主机地址，并检查后端监听地址。请将 `FRONTEND_HOST` 设为用户浏览器实际访问的前端地址。

Compose 默认让任务、研究和知识解析容器使用同一发布版本的任务镜像。仅在单独部署专用镜像时设置 `TASK_RUNNER_IMAGE`、`RESEARCH_RUNNER_IMAGE` 或 `KNOWLEDGE_PARSER_IMAGE`。显式设置的镜像名优先。

模型代理默认最多重试 4 次，设置 `PAPER_MODEL_MAX_RETRIES=0` 可关闭重试。原生助手和旧通道分别使用 `PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS=5` 和 `PAPER_MODEL_RETRY_DELAY_SECONDS=1`。重试等待预算由 `PAPER_MODEL_MAX_RETRY_WAIT_SECONDS` 控制，默认 60 秒。`PAPER_MODEL_WRITE_TIMEOUT_SECONDS` 仅限制上传请求的等待时间，默认 30 秒。

本地构建默认使用 Docker Hub、GitHub 和 PyPI 官方来源。需要加速时，可在 `.env` 中设置 `DOCKERHUB_REGISTRY`（镜像站前缀，必须以 `/` 结尾）、`APT_MIRROR`、`UV_INDEX_URL` / `UV_DEFAULT_INDEX`、`GITHUB_PROXY_URL`、`CC_SWITCH_RELEASE_BASE` 和 `OPENCODE_RELEASE_BASE`。`DOCKERHUB_REGISTRY` 控制 Compose 中的基础镜像和基础设施镜像；它不修改 Docker daemon 的 `/etc/docker/daemon.json`。如果 daemon 仍配置了不可用的 `registry-mirrors`，留空的官方镜像引用仍可能被 daemon 转发到该镜像站。

使用 GitHub 下载代理时，可在 `.env` 分别设置 `GITHUB_PROXY_URL=https://gh-proxy.org`（Git 依赖）、`CC_SWITCH_RELEASE_BASE=https://gh-proxy.org/https://github.com/SaladDay/cc-switch-cli/releases/download` 和 `OPENCODE_RELEASE_BASE=https://gh-proxy.org/https://github.com/anomalyco/opencode/releases/download`（二进制发行包）。只影响构建阶段，下载后的发行包仍会经过 Dockerfile 中固定的 SHA-256 校验。

知识库解析、AutoProposal 和 AutoRebuttal 共用任务镜像内固定版本的 `cc-switch-cli`：Claude Code 与 Skill 始终使用 Anthropic Messages 协议；选择 OpenAI/OpenAI-compatible 供应商时，由每个任务或工作区独立的本地适配器转换为 OpenAI Chat Completions。适配器只接收短期网关令牌，不会把供应商真实密钥写入任务工作区，并统一禁用 Claude 的全局 `WebSearch` / `WebFetch` 工具。

在 AutoRebuttal 右侧点击“添加审稿意见”，逐位粘贴或输入 Markdown 或纯文本。保存后可让助手分析并逐点起草回复。OpenReview 页面不会由系统自动抓取，请粘贴评审原文。

页脚备案信息可通过 `VITE_FOOTER_BEIAN` 配置；留空时不会显示。前端镜像的页脚版本在构建时固定读取仓库根目录的 `VERSION` 文件。

## 本地开发

首次本地开发推荐只启动基础设施：

```bash
./dev.sh infra
```

Windows PowerShell：

```powershell
.\dev.ps1 infra
```

该命令会使用 `compose.yml` + `compose.override.yml`，并启用 `debug` profile。应用容器会被禁用，你可以在宿主机运行：

```bash
# 后端
cd ../src/backend
uv sync
uv run alembic upgrade head
uv run fastapi dev app/main.py

# 前端
cd ../src/frontend
bun install
bun run dev
```

需要从本地源码构建并运行完整栈时：

```bash
./dev.sh full
```

Windows PowerShell：

```powershell
.\dev.ps1 full
```

常用命令：

```bash
./dev.sh logs backend worker
./dev.sh ps
./dev.sh stop
./dev.sh remove
```

Windows PowerShell：

```powershell
.\dev.ps1 logs backend worker
.\dev.ps1 ps
.\dev.ps1 stop
.\dev.ps1 remove
```

## 镜像部署

镜像部署默认读取 `docker/version`：

```bash
VERSION=latest
DOCKER_REGISTRY=docker.io/noah2012
```

未显式传入 `TAG` 时使用 `VERSION`；未显式传入 `--mirrors` 或 `SWR_REGISTRY` 时使用 `DOCKER_REGISTRY`。默认镜像仓库为 Docker Hub。

- 启动指定版本（示例：`v1.0.0`）
```shell
TAG=v1.0.0 ./start.sh start
```

- 启动默认版本（`latest`）
```shell
./start.sh start
```

`start` 是默认命令，也可以直接执行 `./start.sh`。启动脚本会先拉取当前版本所需镜像，以及后端运行时动态容器所需镜像，再启动服务。

- 使用指定镜像仓库或加速地址
```shell
./start.sh start --mirrors docker.io/noah2012
./start.sh start --mirrors registry.example.com/noah2012
```

- 停止服务和后端动态容器
```shell
./start.sh stop
```

- 移除服务和后端动态容器
```shell
./start.sh remove
```

- 升级到指定版本
```shell
TAG=v1.0.1 ./start.sh upgrade
```

- 以 debug 模式启动部署镜像并暴露基础服务端口
```shell
TAG=v1.0.0 ./start.sh start --debug
```

`--debug` 会引入 `compose.deploy.debug.yml` 并启用 `debug` profile，额外暴露 PostgreSQL、Redis、RustFS、backend、Adminer 和 Flower 端口。
