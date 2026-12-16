# Web UI 概览

LLM4AD 提供一个可选的 Web UI，由 FastAPI 后端 + React + Vite 前端组成。它对外暴露的能力与 CLI 一致，并加入了项目管理、配置表单、运行监控、"快速分析"轨迹视图，以及你正在读的这份 in-app 使用手册。

本页讲架构、部署模式、环境变量与延伸阅读。

## 架构

```mermaid
flowchart LR
  Browser[浏览器] -->|HTTPS| Nginx
  Nginx --> Frontend[静态 React 构建<br/>src/frontend/]
  Nginx -->|/api| Backend[FastAPI<br/>src/backend/]
  Nginx -->|/code-server| CodeServer[code-server<br/>docker/code-server/]
  Backend --> SQLite[(SQLite / Postgres)]
  Backend --> LLM4AD[(llm4ad 库)]
  LLM4AD --> Runs[runs/ 目录]
```

三个容器可单机部署，也可分别上不同主机。

| 组件 | 路径 | 用途 |
|---|---|---|
| 前端 | `src/frontend/` | React + Vite + TypeScript；生产模式下用 nginx 提供静态资源 |
| 后端 | `src/backend/` | FastAPI 服务，对外暴露项目/任务/报告/provider 等 API |
| code-server | `docker/code-server/` | 可选的浏览器内 VS Code，用于编辑生成代码 |

## 用 ZIP 迁移演化实验

1. **选择范围。** 在演化任务的版本树中点击「导出」，默认选中当前查看的版本。可以改选其他版本或「此任务的全部版本」。在项目卡片或列表的操作菜单中点击「导出项目」，可以选择单个版本或「全部任务和版本」。
2. **选择内容。** 每个版本都会带上已保存的输入、参数和系统配置。可以取消勾选结果、报告或演化历史来减小文件。诊断日志与离线 Git 历史需要主动勾选。排队和运行中的版本只打包已保存的输入和配置。
3. **预览。** 进入「新建项目 → 导入 ZIP」，或在已有项目中通过新建任务进入导入。选择文件并点击「预览 ZIP」，检查版本、大小和模型绑定提示。预览不会创建项目或运行代码。旧版单目录任务包也可以导入，目录中需包含 `config.yaml`。
4. **确认导入。** 选择全部时保留各任务的分支、标签和当前版本。只选一个子版本时，它会成为独立的根版本。在「导入的结果」或「导入的配置」中可以查看原始版本号和状态。带有效结果或演化记录的版本可供查阅，继续实验会创建新版本。其余版本作为草稿打开。

要保留完整的演化图，请勾选「演化历史」。诊断日志可以不选。最佳解和节点附件支持自定义后缀或无后缀的 UTF-8 源码。若某个文件因安全限制被跳过，导出时会提示，节点、评分和父子关系仍会保留。导入后可点击「导入的结果」核对节点数。

导入不会启动任务。运行前请检查代码、数据、依赖及远程评估配置。平台会按当前账号可用的供应商类型与模型名匹配模型，无法匹配时会提示使用默认模型。平台密钥、私有服务地址和历史对话不随项目迁移。分享前请自行检查代码、数据、日志和提交说明中手写的敏感信息。单独下载的「原始 IDE 工作区」保留原始文件，适合手动检查。

### ZIP 格式与部署

`llm4ad-evolution-project` 格式 v1 用 `manifest.json` 描述版本关系，`project.json` 保存项目信息。每个 `versions/<key>/` 包含 `config.yaml`、`environment.json`、`metadata.json` 以及可用的输入和历史记录。相同的大文件可以通过 `metadata.json` 的 `shared` 引用复用，导入后各版本独立保存。Git 历史仅保留经过筛选的提交摘要和引用。SHA-256 校验清单 `checksums.json` 可以发现文件损坏，无法证明来源可信。

升级时执行数据库迁移到 `e77bc4dd6102` 或后续版本。所有 API 工作进程需共享项目卷上的 `.evolution-archives/` 暂存目录，并为 ZIP、解压和导入预留空间。上传按 8 MiB 分块，每个账号最多有 3 个暂存传输。以下后端设置保留单任务输入配额限制。

| 变量 | 默认值 | 限制 |
|---|---:|---|
| `EVOLUTION_ARCHIVE_MAX_MB` | 2048 | ZIP 和展开后内容分别受此 MiB 上限约束，展开量计入共享引用 |
| `EVOLUTION_ARCHIVE_MAX_FILES` | 50000 | 包内条目数上限，含共享文件引用 |
| `EVOLUTION_ARCHIVE_MAX_VERSIONS` | 500 | 每包版本数上限 |
| `EVOLUTION_ARCHIVE_TTL_MINUTES` | 60 | 未完成传输的暂存有效期，单位为分钟 |

## 运行模式

### 开发（不依赖 Docker）

```bash
# 后端
cd src/backend
uv sync
uv run fastapi dev app/main.py            # http://localhost:8000

# 前端
cd src/frontend
bun install
bun run dev                               # http://localhost:5173
```

前端开发服务器把 `/api/*` 转发到后端（见 `src/frontend/vite.config.ts`）。两边都支持热重载。

### Docker（接近生产）

每个组件都有 Dockerfile：

- `src/backend/Dockerfile` — Python 3.12 + uv，启动 `fastapi run --workers 4 app/main.py`。
- `src/frontend/Dockerfile` — 多阶段：bun 构建 → nginx 提供。静态资源（含 `docs/` 树，见 Dockerfile 第 11 行）在构建时打包进镜像。
- `docker/code-server/` — 可选浏览器版 VS Code。

可以用你自己的 `docker-compose.yml` 编排（仓库根目录可放一份模板），核心结构：

```yaml
services:
  backend:
    build:
      context: .
      dockerfile: src/backend/Dockerfile
    environment:
      - LLM4AD_DATABASE_URL=sqlite:////data/llm4ad.db
      - LLM4AD_RUNS_DIR=/data/runs
    volumes:
      - llm4ad-data:/data

  frontend:
    build:
      context: .
      dockerfile: src/frontend/Dockerfile
      args:
        - VITE_API_URL=https://app.example.com/api
        - VITE_CODE_SERVER_URL=https://app.example.com/code-server
    ports:
      - "80:80"
    volumes:
      - ./src/frontend/extra-conf.d:/etc/nginx/extra-conf.d:ro
```

前端镜像接受两个构建参数：

| 构建参数 | 用途 |
|---|---|
| `VITE_API_URL` | 后端地址，烘焙进 JS bundle |
| `VITE_CODE_SERVER_URL` | code-server 地址（可选） |

镜像内 nginx 配置在 `src/frontend/nginx.conf`；可以把额外片段挂到 `/etc/nginx/extra-conf.d/` 加 SSL、鉴权等。

## 环境变量（后端）

后端配置走环境变量（事实源见 `src/backend/app/config.py`）。常用项：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `LLM4AD_DATABASE_URL` | `sqlite:///./llm4ad.db` | SQLAlchemy URL，存项目/任务/报告 |
| `LLM4AD_RUNS_DIR` | `./runs` | 流水线运行目录的 `base_dir` |
| `LLM4AD_BUILDS_DIR` | `./builds` | `llm4ad chat` 按用户输出的目录 |
| `LLM4AD_CODE_SERVER_URL` | _未设置_ | 设了之后前端会显示"在 IDE 中打开"链接 |
| `LLM4AD_DEFAULT_MODEL` | _未设置_ | 用户未指定时的默认 LLM provider |

每个用户的 provider 凭据加密保存在数据库中，由 Web UI 的设置页管理；从不以明文写盘。

## 应用内使用手册

Web UI 内建的**使用手册**就在你眼前。它在前端构建时直接从 `docs/` 目录加载 markdown：

```
src/frontend/Dockerfile          : COPY ./docs /docs
src/frontend/vite.config.ts      : alias @docs → ../../docs
src/frontend/src/components/Guide/UserManualContent.tsx
                                 : import.meta.glob("@docs/**/*.md") → /{lang}/{key}.md
src/frontend/src/components/Guide/guide.config.ts
                                 : 导航层次
```

也就是说：改 `docs/{en,zh}/...` 之后，下次前端构建即可生效，不需要任何上传或调用。要加一页，把 markdown 放到 `docs/{en,zh}/<key>.md`，再在 `guide.config.ts` 里加一条对应的 `key:` 即可。集成模式见[前端集成](frontend-integration.md)。

## 延伸阅读

- [前端集成](frontend-integration.md) — 把 LLM4AD 流水线嵌入到多租户 web 平台
- [自动构建（chat）](../guides/auto-builder.md) — Web UI 自动生成新项目时使用的工作流
- `src/backend/app/api/llm4ad/` — 提供给前端的 REST 接口
- `src/frontend/src/components/Guide/` — 使用手册前端源码
