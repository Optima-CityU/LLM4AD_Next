"""
API 路由聚合器。

将所有子模块的路由注册到统一的 api_router 上，
由 FastAPI 应用主入口引用。
"""

from fastapi import APIRouter

from app.api.base_routes import (
    code_server,
    feedback,
    live_codes,
    live_qr,
    login,
    news,
    permission,
    privacy_policy,
    testing,
    users,
    utils,
)
from app.api.llm4ad import agent_bridge as llm4ad_agent_bridge
from app.api.llm4ad import arl_ws as llm4ad_arl_ws
from app.api.llm4ad import autodesign as llm4ad_autodesign
from app.api.llm4ad import case_library as llm4ad_case_library
from app.api.llm4ad import chat_tune as llm4ad_chat_tune
from app.api.llm4ad import embedding_providers as llm4ad_embedding_providers
from app.api.llm4ad import evaluation_gateways, evaluations
from app.api.llm4ad import evolution_archives as llm4ad_evolution_archives
from app.api.llm4ad import knowledge as llm4ad_knowledge
from app.api.llm4ad import llm_proxy as llm4ad_llm_proxy
from app.api.llm4ad import memory as llm4ad_memory
from app.api.llm4ad import paper_finalization as llm4ad_paper_finalization
from app.api.llm4ad import paper_history as llm4ad_paper_history
from app.api.llm4ad import paper_layout as llm4ad_paper_layout
from app.api.llm4ad import paper_regions as llm4ad_paper_regions
from app.api.llm4ad import paper_rendering as llm4ad_paper_rendering
from app.api.llm4ad import paper_runtime as llm4ad_paper_runtime
from app.api.llm4ad import papers as llm4ad_papers
from app.api.llm4ad import projects as llm4ad_projects
from app.api.llm4ad import providers as llm4ad_providers
from app.api.llm4ad import reports as llm4ad_reports
from app.api.llm4ad import research as llm4ad_research
from app.api.llm4ad import tasks as llm4ad_tasks
from app.api.llm4ad import user_default_models as llm4ad_user_default_models

api_router = APIRouter()

# ---- 基础路由 ----
api_router.include_router(login.router)
api_router.include_router(users.router)
api_router.include_router(utils.router)
api_router.include_router(code_server.router)
api_router.include_router(testing.router)
api_router.include_router(permission.router)
api_router.include_router(privacy_policy.router)
api_router.include_router(feedback.router)
api_router.include_router(live_codes.router)
api_router.include_router(live_qr.router)
api_router.include_router(news.router)

# ---- LLM4AD 业务路由 ----
api_router.include_router(llm4ad_projects.router, prefix="/llm4ad")
api_router.include_router(llm4ad_tasks.router, prefix="/llm4ad")
api_router.include_router(llm4ad_evolution_archives.router, prefix="/llm4ad")
api_router.include_router(llm4ad_case_library.router, prefix="/llm4ad")
api_router.include_router(llm4ad_providers.router, prefix="/llm4ad")
api_router.include_router(llm4ad_embedding_providers.router, prefix="/llm4ad")
api_router.include_router(llm4ad_reports.router, prefix="/llm4ad")
api_router.include_router(llm4ad_user_default_models.router, prefix="/llm4ad")
api_router.include_router(llm4ad_chat_tune.router, prefix="/llm4ad")
api_router.include_router(llm4ad_llm_proxy.router, prefix="/llm4ad")
api_router.include_router(llm4ad_knowledge.router, prefix="/llm4ad")
api_router.include_router(llm4ad_memory.router, prefix="/llm4ad")
api_router.include_router(llm4ad_papers.router, prefix="/llm4ad")
api_router.include_router(llm4ad_paper_history.router, prefix="/llm4ad")
api_router.include_router(llm4ad_paper_finalization.router, prefix="/llm4ad")
api_router.include_router(llm4ad_paper_regions.router, prefix="/llm4ad")
api_router.include_router(llm4ad_paper_rendering.router, prefix="/llm4ad")
api_router.include_router(llm4ad_paper_layout.router, prefix="/llm4ad")
api_router.include_router(llm4ad_paper_runtime.router, prefix="/llm4ad")
api_router.include_router(llm4ad_agent_bridge.router, prefix="/llm4ad")
api_router.include_router(llm4ad_research.router, prefix="/llm4ad")
api_router.include_router(llm4ad_arl_ws.router, prefix="/llm4ad")
api_router.include_router(llm4ad_autodesign.router, prefix="/llm4ad")
api_router.include_router(evaluation_gateways.router, prefix="/llm4ad")

api_router.include_router(evaluations.router, prefix="/llm4ad")
