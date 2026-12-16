# Web UI Overview

LLM4AD ships an optional Web UI built on a FastAPI backend and a React + Vite frontend. It exposes the same pipeline as the CLI but adds project management, configuration forms, run monitoring, the "rapid analysis" trajectory viewer, and the in-app User Manual you're currently reading.

This page covers the architecture, deployment options, environment variables, and where to dig deeper.

## Architecture

```mermaid
flowchart LR
  Browser[Browser] -->|HTTPS| Nginx
  Nginx --> Frontend[Static React build<br/>src/frontend/]
  Nginx -->|/api| Backend[FastAPI<br/>src/backend/]
  Nginx -->|/code-server| CodeServer[code-server<br/>docker/code-server/]
  Backend --> SQLite[(SQLite / Postgres)]
  Backend --> LLM4AD[(llm4ad library)]
  LLM4AD --> Runs[runs/ directory]
```

The three containers can run on a single host or split across machines.

| Component | Path | Purpose |
|---|---|---|
| Frontend | `src/frontend/` | React + Vite + TypeScript; served as static assets via nginx in production |
| Backend | `src/backend/` | FastAPI service that exposes project / task / report / provider APIs |
| code-server | `docker/code-server/` | Optional in-browser VS Code for editing generated code |

## Transfer evolution experiments with a ZIP

1. **Choose versions.** In the task version tree, select **Export**. The open version is selected by default. Pick a different version or **All versions of this task**. The **Export project** action on a project card or list row offers a single version or **All tasks and versions**.
2. **Choose contents.** Each version includes saved inputs, parameters and system configuration. Leave out results and reports or evolution history to reduce the download size. Logs and offline Git history are opt-in. Pending and running tasks contribute only saved inputs and settings.
3. **Preview the ZIP.** Use **New project → Import ZIP**, or import from the new task dialog in an existing project. Select **Preview ZIP** to review versions, sizes and model bindings. Previewing creates no project and runs no code. Legacy packages with one top-level task folder containing `config.yaml` are also supported.
4. **Confirm the import.** Importing all versions preserves branches, tags and the active version of each task. A child imported alone becomes an independent root. Open **Imported results** or **Imported inputs** to see its original number and status. Versions with usable results or evolution records remain available for inspection. Further experiments branch from them. Other versions open as editable drafts.

Keep **Evolution history** selected to transfer the full graph. Diagnostic logs are optional. Best solutions and node attachments can include UTF-8 source files with custom extensions or no extension. If a file is excluded, the export retains the node, score and parent links and flags the omission. Open **Imported results** to check the node count.

Importing never starts a job. Check the code, data, dependencies and remote evaluator before running it. Models are matched to the receiving account by provider type and model name, with a notice when the default model is needed. Platform credentials, private service endpoints and chat sessions are excluded. Review user-authored files, logs and commit messages for sensitive information before sharing. The separate **Raw IDE workspace** download retains original files for manual inspection.

### Archive format and deployment

The `llm4ad-evolution-project` v1 format stores version relationships in `manifest.json` and project details in `project.json`. Each `versions/<key>/` includes `config.yaml`, `environment.json`, `metadata.json` and available inputs and history. Large identical files can share a physical member through `metadata.json` entries under `shared`. Imported versions get independent files. Offline Git history contains filtered commit summaries and references. The SHA-256 list in `checksums.json` detects corruption but cannot establish authorship.

Apply database migration `e77bc4dd6102` or later. API workers must share the `.evolution-archives/` staging directory on the project volume. Allow storage for the ZIP, extracted files and restored workspaces. Uploads use 8 MiB chunks. An account can have up to three staged transfers. Existing per-task input quotas still apply.

| Backend setting | Default | Limit |
|---|---:|---|
| `EVOLUTION_ARCHIVE_MAX_MB` | 2048 | MiB limit applied separately to compressed and expanded contents, counting shared files on expansion |
| `EVOLUTION_ARCHIVE_MAX_FILES` | 50000 | Entries per archive, including shared input references |
| `EVOLUTION_ARCHIVE_MAX_VERSIONS` | 500 | Versions per archive |
| `EVOLUTION_ARCHIVE_TTL_MINUTES` | 60 | Staging lifetime in minutes for unfinished transfers |

## Run modes

### Development (no Docker)

```bash
# Backend
cd src/backend
uv sync
uv run fastapi dev app/main.py            # http://localhost:8000

# Frontend
cd src/frontend
bun install
bun run dev                               # http://localhost:5173
```

The frontend dev server proxies `/api/*` to the backend (see `src/frontend/vite.config.ts`). Hot reload works for both halves.

### Docker (production-like)

Each component has a Dockerfile:

- `src/backend/Dockerfile` — Python 3.12 + uv, runs `fastapi run --workers 4 app/main.py`.
- `src/frontend/Dockerfile` — multi-stage: bun build → nginx serve. Static assets are embedded at build time, including the `docs/` tree (line 11 of the Dockerfile).
- `docker/code-server/` — optional VS Code in browser.

Compose them with your own `docker-compose.yml` (an example sits in the repo root once you fill the env block); fundamentally:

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

The frontend Docker image accepts two build args:

| Build arg | Purpose |
|---|---|
| `VITE_API_URL` | Where the backend lives, baked into the JS bundle |
| `VITE_CODE_SERVER_URL` | Where code-server lives (optional) |

Nginx config inside the image lives at `src/frontend/nginx.conf`; you can mount additional snippets into `/etc/nginx/extra-conf.d/` for SSL, auth, etc.

## Environment variables (backend)

Backend config goes through env vars (see `src/backend/app/config.py` for the source of truth). The most relevant ones:

| Var | Default | Purpose |
|---|---|---|
| `LLM4AD_DATABASE_URL` | `sqlite:///./llm4ad.db` | SQLAlchemy URL for project/task/report storage |
| `LLM4AD_RUNS_DIR` | `./runs` | Where pipeline runs land (`base_dir` for run subdirectories) |
| `LLM4AD_BUILDS_DIR` | `./builds` | Where `llm4ad chat` outputs land per user |
| `LLM4AD_CODE_SERVER_URL` | _(unset)_ | If set, the frontend exposes a "Open in IDE" link |
| `LLM4AD_DEFAULT_MODEL` | _(unset)_ | Used as the default LLM provider when the user hasn't picked one |

Per-user provider credentials are stored encrypted in the DB and managed via the Web UI's Settings page; they're never written to disk in clear text.

## In-app User Manual

The Web UI ships an in-app **User Manual** ("使用手册") that loads markdown directly from the `docs/` directory at build time:

```
src/frontend/Dockerfile  : COPY ./docs /docs
src/frontend/vite.config.ts : alias @docs → ../../docs
src/frontend/src/components/Guide/UserManualContent.tsx
                          : import.meta.glob("@docs/**/*.md") → /{lang}/{key}.md
src/frontend/src/components/Guide/guide.config.ts
                          : navigation hierarchy
```

That means edits to `docs/{en,zh}/...` ship to the Web UI on the next frontend build — nothing to upload, nothing to call. To add a page, drop a markdown file into `docs/{en,zh}/<key>.md` and add a matching `key:` entry to `guide.config.ts`. See [Frontend Integration](frontend-integration.md) for the deeper integration patterns.

## Where to learn more

- [Frontend Integration](frontend-integration.md) — embedding LLM4AD pipelines into multi-user web platforms
- [Auto Builder (chat)](../guides/auto-builder.md) — the workflow the Web UI uses to scaffold new projects
- `src/backend/app/api/llm4ad/` — REST endpoints exposed to the frontend
- `src/frontend/src/components/Guide/` — Web UI source for the User Manual
