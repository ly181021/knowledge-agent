/**
 * RetrievalExecutor —— = RagChatExecutor
 * RAG 知识问答：加载历史记忆 + RAG 双通道检索 + 组装证据/引用
 * 透传 subQuestions 给 RagService 做多子问题并行检索
 */
import { BadRequestException, Injectable, Inject, Logger } from '@nestjs/common'
import { RagService } from '@/modules/chatagent/rag/rag.service'
import type { RetrievalOptions } from '@/modules/chatagent/rag/rag.types'
import type { ChatMemory } from '@/modules/chatagent/memory/chat-memory'
import { ChatQueryMode } from '@/common/enums/chat-query-mode'
import type { ConversationExecutionPlan, ExecutorContext } from '../execution-plan'
import { NoopProgressEmitter, type ProgressEmitter, type PrepareStep } from '../progress-emitter'

@Injectable()
export class RetrievalExecutor {
  private readonly logger = new Logger(RetrievalExecutor.name)

  constructor(
    private rag: RagService,
    @Inject('CHAT_MEMORY') private memory: ChatMemory,
  ) {}

  async prepare(
    plan: ConversationExecutionPlan,
    emitter: ProgressEmitter = new NoopProgressEmitter(),
  ): Promise<ExecutorContext> {
    const options = this.selectRetrievalOptions(plan)
    // 1. 加载历史记忆（摘要 + 滑窗）
    const history = await this.memory.load(plan.sessionId)

    // 2. RAG 检索（双通道 + RRF，支持子问题并行）
    const ragResult = await this.rag.retrieve(plan.rewritten || plan.question, plan.subQuestions, options)
    const { evidence, citations, channels, results } = ragResult

    this.logger.log(
      `retrieval prepare: history=${history.length} citations=${citations.length}` +
        (options.documentIds ? ` 候选文档数=${options.documentIds.length}` : ''),
    )

    // 3. emit retrieval 事件：通道召回 + 融合结果 + topK
    this.emitSafe(emitter, 'retrieval', {
      channels: channels.map((c) => ({
        name: c.channel,
        recalled: c.recalled,
        accepted: c.accepted,
        durationMs: c.durationMs,
      })),
      fusedCount: results.length,
      topK: citations.length,
      fallback: ragResult.fallback,
      fallbackQuestionIndexes: ragResult.fallbackQuestionIndexes,
      durationMs: ragResult.durationMs,
    })

    // 4. 组装 systemSuffix
    const systemSuffix = evidence
      ? `\n请基于以下检索到的知识回答用户问题，并在回答中标注引用编号（如[1]）。如果检索结果不足以回答，请如实说明。\n\n${evidence}`
      : '\n未检索到相关知识。请基于自身能力回答，并告知用户可能不准确。'

    return {
      history,
      userContent: plan.rewritten,
      systemSuffix,
      tools: undefined,
      citations,
      ragChannels: channels,
      ragResults: results,
    }
  }

  private selectRetrievalOptions(plan: ConversationExecutionPlan): RetrievalOptions {
    if (plan.chatMode === ChatQueryMode.DOCUMENT) {
      if (!plan.selectedDocumentId) throw new BadRequestException('当前文档问答模式下必须指定 selectedDocumentId')
      return { documentIds: [plan.selectedDocumentId] }
    }
    const decision = plan.scopeRoute
    if (plan.chatMode === ChatQueryMode.AUTO_DOCUMENT && decision?.applied && decision.documentIds?.length) {
      return { documentIds: decision.documentIds, allowScopeFallback: true }
    }
    return { documentIds: undefined }
  }

  /**
   * 安全发射 progress 事件：发射失败不得中断检索/回答主流程。
   */
  private emitSafe(emitter: ProgressEmitter, step: PrepareStep, payload: Record<string, unknown>): void {
    try {
      emitter.emit({ step, ts: Date.now(), payload })
    } catch (e) {
      this.logger.warn(
        `progress emit failed step=${step}: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
  }
}
