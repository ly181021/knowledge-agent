import { Injectable, Logger } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { ChatQueryMode } from '@/common/enums/chat-query-mode'
import { PrismaService } from '@/prisma/prisma.service'
import type { PlanContext } from './plan-context'
import { isShortQuery, resolveScopeRoute, type ScopeCatalog, type ScopeRouteDecision } from './scope-routing'
import { NoopProgressEmitter, type ProgressEmitter } from '../progress-emitter'

/** 第三步仅为自动问答选择候选文档，手选范围和工具查询由各自的执行器处理。 */
@Injectable()
export class ScopeShrinkStep {
  private readonly logger = new Logger(ScopeShrinkStep.name)

  constructor(private readonly prisma: PrismaService) {}

  async execute(
    ctx: PlanContext,
    emitter: ProgressEmitter = new NoopProgressEmitter(),
  ): Promise<void> {
    const startedAt = Date.now()
    if (ctx.chatMode !== ChatQueryMode.AUTO_DOCUMENT) {
      delete ctx.scopeRoute
      const skipReasons = {
        [ChatQueryMode.DOCUMENT]: 'USER_SELECTED',
        [ChatQueryMode.OPEN_CHAT]: 'TOOL_MODE',
      }
      this.emitSafe(emitter, {
        skipped: true, applied: false, reason: ctx.chatMode ? skipReasons[ctx.chatMode] : 'LEGACY_MODE', confidence: 0,
        matchedScopes: [], matchedKeywords: [], durationMs: Date.now() - startedAt,
      })
      return
    }

    let catalog: ScopeCatalog | undefined
    let result: Omit<ScopeRouteDecision, 'durationMs'>
    try {
      if (!isShortQuery(ctx.question)) catalog = await this.loadCatalog()
      result = resolveScopeRoute(catalog ?? { scopes: [], documents: [] }, ctx)
    } catch (error) {
      this.logger.warn(`知识域评估失败，沿用全库检索：${error instanceof Error ? error.message : String(error)}`)
      result = { applied: false, reason: 'ROUTE_ERROR', confidence: 0, scopeScores: [], matchedKeywords: [] }
      if (catalog) {
        result.totalDocuments = catalog.documents.length
        result.candidateDocuments = catalog.documents.length
      }
    }
    ctx.scopeRoute = { ...result, durationMs: Date.now() - startedAt }

    // 事件也会写入可观测阶段。文档 ID 和逐域评分只在服务端流转。
    const { scopeScores, documentIds: _documentIds, ...summary } = ctx.scopeRoute
    this.emitSafe(emitter, {
      ...summary,
      skipped: false,
      matchedScopes: scopeScores.filter((scope) => scope.score > 0).map((scope) => scope.scopeName),
      ...(summary.reason === 'ROUTE_ERROR' && { error: true }),
    })
  }

  private async loadCatalog(): Promise<ScopeCatalog> {
    const [scopes, documents] = await this.prisma.$transaction([
      this.prisma.knowledgeScope.findMany({
        select: { id: true, name: true, topics: { select: { id: true, name: true } } },
      }),
      this.prisma.document.findMany({
        where: { status: 'INDEXED' },
        select: {
          id: true, title: true, scopeId: true, topicId: true, tags: true,
          profile: { select: { topics: true } },
        },
      }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
    return { scopes, documents }
  }

  /** emit 包装：任何异常都不应中断主链路 */
  private emitSafe(emitter: ProgressEmitter, payload: Record<string, unknown>): void {
    try {
      emitter.emit({ step: 'scopeShrink', ts: Date.now(), payload })
    } catch (e) {
      this.logger.warn(`知识域进度事件发送失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }
}
