"""
数据模型包。

统一导出所有模型类型，保持 ``from app.models import X`` 的向后兼容性。
使用方无需关心内部模块划分。

注意：导入顺序很重要（base → rbac → user → item → llm4ad），
确保 SQLModel Relationship 的字符串前向引用能正确解析。
"""

from sqlmodel import SQLModel  # noqa: F401

from app.models.autodesign import AutoDesignSession  # noqa: F401

# 基础模型
from app.models.base import Message, NewPassword, TimeMixin, Token  # noqa: F401
from app.models.case_library import (  # noqa: F401
    AssetRole,
    CaseEventAction,
    CaseKind,
    CaseLibraryAsset,
    CaseLibraryEntry,
    CaseLibraryEvent,
    CaseLibraryImport,
    CaseLibraryTag,
    CaseLibraryVersion,
    CaseLibraryVersionAsset,
    CaseLibraryVersionContent,
    CaseLibraryVersionTag,
    CaseStatus,
    VersionStatus,
)

# Chat 调参模型
from app.models.chat_tune import (  # noqa: F401
    ChatTuneActiveStage,
    ChatTuneGenerationKind,
    ChatTuneMessage,
    ChatTuneMessageRole,
    ChatTuneSession,
    ChatTuneStageStatus,
    ChatTuneTurnStatus,
)

# 意见反馈模型
from app.models.feedback import (  # noqa: F401
    Feedback,
    FeedbackAdmin,
    FeedbackBase,
    FeedbackCreate,
    FeedbackPriority,
    FeedbackPublic,
    FeedbacksPublic,
    FeedbackStatistics,
    FeedbackStatus,
    FeedbackType,
    FeedbackUpdate,
)

# 条目模型
from app.models.item import (  # noqa: F401
    Item,
    ItemBase,
    ItemCreate,
    ItemPublic,
    ItemsPublic,
    ItemUpdate,
)

# 文档知识库元数据模型（正文存储在 RustFS）
from app.models.knowledge import (  # noqa: F401
    DEFAULT_KNOWLEDGE_CONTEXT_WINDOW_TOKENS,
    DEFAULT_KNOWLEDGE_MAX_OUTPUT_TOKENS,
    KnowledgeCleanupJob,
    KnowledgeDocument,
    KnowledgeDocumentType,
    KnowledgeParsePlan,
    KnowledgeParserBinding,
    KnowledgeParseRun,
    KnowledgeParseStatus,
    KnowledgeSource,
    KnowledgeSourceFile,
)

# 微信群活码模型
from app.models.live_code import (  # noqa: F401
    ContactDisplay,
    LiveCode,
    LiveCodeBase,
    LiveCodeStrategy,
    LiveCodeTarget,
    LiveCodeTargetBase,
)

# LLM4AD 业务模型
from app.models.llm4ad import (  # noqa: F401
    EmbeddingMode,
    EmbeddingProvider,
    EmbeddingProviderBase,
    EmbeddingProviderType,
    EvolutionImportReceipt,
    LLMProvider,
    LLMProviderBase,
    MemoryConfigBase,
    Project,
    ProjectBase,
    ProjectMemoryConfig,
    ProviderType,
    Task,
    TaskBase,
    TaskLog,
    TaskStatus,
    UserDefaultModel,
    UserDefaultModelBase,
    UserMemoryConfig,
)

# Paper optimization metadata; source bodies and artifacts live in RustFS.
from app.models.paper import (  # noqa: F401
    PaperAgentRun,
    PaperAgentRunKind,
    PaperAgentRunStatus,
    PaperAlgorithmProposal,
    PaperBoundarySnapshot,
    PaperCleanupJob,
    PaperEvaluationMetric,
    PaperJudgeResult,
    PaperOptimizationTarget,
    PaperReview,
    PaperRevisionCandidate,
    PaperSourceKind,
    PaperSourceVersion,
    PaperTaskLink,
    PaperWorkspace,
    ResearchWorkspaceMode,
)

# RBAC 权限模型（定义关联表，需在 User 之前导入）
from app.models.rbac import (  # noqa: F401
    Permission,
    PermissionBase,
    Role,
    RoleBase,
    RolePermissionLink,
    UserRoleLink,
)
from app.models.remote_evaluation import EvaluationGateway, RemoteEvaluationJob  # noqa: F401

# 自动科研（Research）模型
from app.models.research import (  # noqa: F401
    ResearchFolder,
    ResearchMessage,
    ResearchMessageRole,
    ResearchMode,
    ResearchSession,
    ResearchSessionStatus,
    ResearchTurn,
    ResearchTurnStatus,
)

# 用户模型
from app.models.user import (  # noqa: F401
    UpdatePassword,
    User,
    UserBase,
    UserCreate,
    UserPublic,
    UserRegister,
    UsersPublic,
    UserUpdate,
    UserUpdateMe,
)
