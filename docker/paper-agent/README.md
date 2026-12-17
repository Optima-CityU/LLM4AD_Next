# Native agent bridge

The platform's research and task assistants share this isolated Python service.
It runs the official Claude Agent SDK; the platform frontend sends HTTP commands
and subscribes to SSE. AutoResearch keeps its independent orchestration backend.

| File | Responsibility |
| --- | --- |
| `agent_bridge_server.py` | HTTP/SSE, execution ownership, questions, cancellation and lifecycle delivery |
| `agent_bridge_store.py` | Transactional messages, monotonically ordered events and terminal-event outbox |
| `agent_bridge_sdk.py` | Official SDK execution, tools, Skills, subagents and filesystem boundaries |
| `agent_bridge_history.py` | Independent legacy history import and safe withdrawal of unanswered native turns |
| `stage_bridge.py` | Research workflow, review and approved regional-edit MCP operations |
| `autodesign_bridge.py` | Task configuration, validation, execution and memory MCP operations |
| `protocol_adapter.py` | Workspace-local cc-switch protocol adapter |

The backend builds each workspace profile from its current model binding,
conversation preferences and domain Skills. Claude Code sends Anthropic requests
to cc-switch, then the authenticated platform model proxy forwards them to the
selected provider. Upstream secrets stay in the credential broker. Built-in web
search and tool discovery remain disabled; configured platform MCP tools provide
research search.

OpenAI-format routes omit Claude-specific adaptive thinking parameters; the
upstream model can still return its own reasoning. Native Anthropic routes keep
the SDK's normal thinking behavior.

Conversation data is kept in `/workspace/.agent-bridge/state.sqlite3`. The source
mount and native Claude session directory persist across container replacement.
The historical `.cloudcli/auth.db` is a read-only migration input; the existing
`.cloudcli/.claude` directory remains the native SDK session location. No
CloudCLI executable, browser application or Node runtime is required.

A send is acknowledged only after its message and stable turn ID are committed.
SSE stays subscribed while idle and resumes from a journal cursor across turns.
Closing the browser stream does not cancel the SDK. Cancellation targets one
turn; only a confirmed unanswered native turn is withdrawn. Partial output,
tool activity and file changes remain visible. After a runtime restart,
interrupted turns settle with a retained-history notice. Terminal notifications
are retried from an outbox, independently of browser connections.

The private service is reachable only on the container network. Public APIs
check workspace ownership, model access and task edit permissions. The SDK owns
its subprocess; no second process supervisor or custom agent loop is used.

Run the focused checks from the repository root:

```sh
uv run --python 3.12 pytest tests/unit/backend/test_paper_agent_sdk.py tests/unit/docker/test_agent_bridge_history.py
uv run --python 3.12 pytest docker/paper-agent/tests
uv run --python 3.12 ruff check src/
```
