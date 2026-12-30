/**
 * 将 RAG_TEST_PG_URL 指向已启用 vector 扩展的隔离测试库后运行：
 * pnpm --dir server test --runInBand scope-filter.integration.spec.ts
 * 每次建连在本会话创建同名临时表。查询由实际的 pg 驱动发送，断开时由数据库清理。
 */
import type { ConfigService } from '@nestjs/config'
import type { EmbeddingModel } from 'ai'
import { Client } from 'pg'
import { ChatQueryMode } from '@/common/enums/chat-query-mode'
import { ExecutionMode } from '@/common/enums/execution-mode'
import type { PrismaService } from '@/prisma/prisma.service'
import type { ConversationExecutionPlan } from '../../ai/execution-plan'
import { RetrievalExecutor } from '../../ai/executor/retrieval.executor'
import { ScopeShrinkStep } from '../../ai/preparation/scope-shrink.step'
import type { ProgressEvent } from '../../ai/progress-emitter'
import { NoneMemory } from '../../memory/none.memory'
import { RagService } from '../rag.service'
import { VectorChannel } from './vector.channel'
import { KeywordChannel } from './keyword.channel'

const testPgUrl = process.env.RAG_TEST_PG_URL
const describeIntegration = testPgUrl ? describe : describe.skip

describeIntegration.each(['uuid', 'varchar'])('文档列为 %s 时的双通道检索', (documentIdType) => {
  const makeDocumentId = (index: number) => documentIdType === 'uuid' ? `00000000-0000-0000-0000-00000000000${index}` : `doc-${index}`
  // 只连接显式指定的测试库，避免 ConfigService 读取运行环境的 PG_URL。
  const config = {
    getOrThrow: () => testPgUrl,
    get: (_key: string, defaultValue: number) => defaultValue,
  } as unknown as ConfigService
  const embedMock = jest.fn(async ({ values }: { values: string[] }) => ({
    embeddings: values.map((query) => query === '保修' ? [1, 0, 0] : [0, 1, 0]),
  }))
  const model: EmbeddingModel<string> = {
    specificationVersion: 'v1',
    provider: 'test',
    modelId: 'test',
    maxEmbeddingsPerCall: 1,
    supportsParallelCalls: true,
    doEmbed: embedMock,
  }
  const vectorChannel = new VectorChannel({ getEmbeddingModel: () => model } as never, config)
  const keywordChannel = new KeywordChannel(config)

  beforeEach(() => {
    embedMock.mockClear()
    const originalConnect: (this: Client) => Promise<Client> = Client.prototype.connect
    jest.spyOn(Client.prototype, 'connect').mockImplementation(async function (this: Client) {
      await originalConnect.call(this)
      try {
        await this.query(`
          CREATE TEMP TABLE document_chunks_vec (
            id uuid PRIMARY KEY, document_id ${documentIdType}, chunk_index int,
            content text, embedding vector(3), tsv_zh tsvector,
            tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED
          )
        `)
        // 文档 1 含一条仅中文索引可查的块和一条两种索引均命中的块。文档 2 仅走原文补足。
        // 文档 3、4 为范围外的高分干扰项，文档 5 仅在放宽后可提供报销证据。
        await this.query(`
          INSERT INTO pg_temp.document_chunks_vec (id, document_id, chunk_index, content, embedding, tsv_zh) VALUES
            ('10000000-0000-0000-0000-000000000001', $1, 0, '售后服务', '[0.9,0.1,0]', to_tsvector('simple', '保修')),
            ('10000000-0000-0000-0000-000000000002', $1, 1, '保修', '[0.8,0.2,0]', to_tsvector('simple', '保修')),
            ('10000000-0000-0000-0000-000000000003', $2, 0, '保修 申请', '[0.7,0.3,0]', NULL),
            ('10000000-0000-0000-0000-000000000004', $3, 0, '保修 保修 保修', '[1,0,0]', to_tsvector('simple', '保修 保修 保修')),
            ('10000000-0000-0000-0000-000000000005', $4, 0, '保修 保修 保修 保修', '[0,0,1]', NULL),
            ('10000000-0000-0000-0000-000000000006', $5, 0, '报销 材料', '[0,1,0]', to_tsvector('simple', '报销'))
        `, [makeDocumentId(1), makeDocumentId(2), makeDocumentId(3), makeDocumentId(4), makeDocumentId(5)])
      } catch (error) {
        await this.end()
        throw error
      }
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('单 ID 和多 ID 同时约束向量、中文索引和原文补足，已命中块只返回一次', async () => {
    const singleDocIds = [makeDocumentId(1)]
    const multiDocIds = [makeDocumentId(1), makeDocumentId(2)]
    const unfilteredHits = await vectorChannel.retrieve('保修', 1)
    expect(unfilteredHits[0].documentId).toBe(makeDocumentId(3))
    const singleDocVectorHits = await vectorChannel.retrieve('保修', 1, singleDocIds)
    const multiDocVectorHits = await vectorChannel.retrieve('保修', 3, multiDocIds)
    expect(singleDocVectorHits.map((chunk) => chunk.documentId)).toEqual([makeDocumentId(1)])
    expect(multiDocVectorHits.map((chunk) => chunk.documentId)).toEqual([makeDocumentId(1), makeDocumentId(1), makeDocumentId(2)])

    const singleDocKeywordHits = await keywordChannel.retrieve('保修', 8, singleDocIds)
    const multiDocKeywordHits = await keywordChannel.retrieve('保修', 8, multiDocIds)
    expect(singleDocKeywordHits.map((chunk) => chunk.content).sort()).toEqual(['保修', '售后服务'])
    expect(multiDocKeywordHits.map((chunk) => chunk.content).sort()).toEqual(['保修', '保修 申请', '售后服务'])
    expect(multiDocKeywordHits.map((chunk) => chunk.documentId)).toEqual([makeDocumentId(1), makeDocumentId(1), makeDocumentId(2)])
  })

  it('两题命中同一域，只有第二题缺证据，自动补查一次，手选时保持固定范围', async () => {
    // 目录为合成数据，文档 1 的标题包含两词，但实际只有文档 5 的切块能回答第二题。
    const findParentLinks = jest.fn().mockResolvedValue([])
    const prisma = {
      $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
      knowledgeScope: { findMany: async () => [
        { id: 'a', name: '服务', topics: [] }, { id: 'b', name: '其他', topics: [] },
      ] },
      document: { findMany: async () => [1, 2, 3, 4, 5].map((index) => ({
        id: makeDocumentId(index), scopeId: index === 1 ? 'a' : 'b', topicId: null,
        title: index === 1 ? '保修 报销' : '补充资料', tags: null, profile: null,
      })) },
      documentChunk: { findMany: findParentLinks },
    } as unknown as PrismaService
    const executor = new RetrievalExecutor(new RagService(vectorChannel, keywordChannel, prisma), new NoneMemory(prisma))
    const plan: ConversationExecutionPlan = {
      sessionId: 's1', question: '保修和报销', rewritten: '保修 报销', subQuestions: ['保修', '报销'],
      mode: ExecutionMode.RETRIEVAL, chatMode: ChatQueryMode.AUTO_DOCUMENT,
    }
    const events: ProgressEvent[] = []
    const emitter = { emit: (event: ProgressEvent) => events.push(event) }
    await new ScopeShrinkStep(prisma).execute(plan, emitter)
    expect(plan.scopeRoute).toMatchObject({ applied: true, documentIds: [makeDocumentId(1)] })
    const result = await executor.prepare(plan, emitter)

    expect(embedMock).toHaveBeenCalledTimes(2)
    expect(events.map((event) => event.step)).toEqual(['scopeShrink', 'retrieval'])
    expect(events[1].payload).toMatchObject({ fallback: true, fallbackQuestionIndexes: [1], topK: 3 })
    expect(result.citations).toHaveLength(3)
    expect(result.ragChannels).toMatchObject([
      { channel: 'vector', recalled: 3, accepted: 3 },
      { channel: 'keyword', recalled: 3, accepted: 3 },
    ])
    expect(new Set(result.citations.map((citation) => citation.documentId))).toEqual(new Set([makeDocumentId(1), makeDocumentId(5)]))
    expect(findParentLinks).toHaveBeenCalledTimes(1)

    const manualPlan = {
      ...plan, chatMode: ChatQueryMode.DOCUMENT, selectedDocumentId: makeDocumentId(1),
      question: '报销', rewritten: '报销', subQuestions: ['报销'],
    }
    await new ScopeShrinkStep(prisma).execute(manualPlan, emitter)
    const fixedScopeResult = await executor.prepare(manualPlan, emitter)
    expect(fixedScopeResult.citations).toEqual([])
    expect(events[2].payload).toMatchObject({ skipped: true, reason: 'USER_SELECTED' })
    expect(events[3].payload).toMatchObject({ fallback: false, fallbackQuestionIndexes: [], topK: 0 })
  })
})
