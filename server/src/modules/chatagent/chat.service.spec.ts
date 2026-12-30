/**
 * ChatService 单测
 * 用 jest.mock('ai') 只拦截 streamText / generateText（不依赖真模型，StreamData 用真实现），
 * 依赖全部以最小 mock 直接 new ChatService：
 * 1. 会话上限预检命中：不存消息、不建问答记录、不跑责任链和检索，返回 429 加提示文本
 * 2. 会话上限预检未命中：预检先于存消息执行，流程照旧
 * 3. 熔断兜底（响应已开始）：补一帧 error 到响应并结束响应，收尾照常
 * 4. 熔断兜底（响应未开始）：直接返回 500 加提示文本
 * 5. 知识路由：验证并发问答的候选范围、进度摘要、明细关联和异常隔离
 */
jest.mock('ai', () => ({
  ...jest.requireActual('ai'),
  streamText: jest.fn(),
  generateText: jest.fn()
}))

import type { Response } from 'express'
import { streamText, type StreamData } from 'ai'
import { ChatQueryMode } from '@/common/enums/chat-query-mode'
import { ExecutionMode } from '@/common/enums/execution-mode'
import { RetrievalExecutor } from './ai/executor/retrieval.executor'
import { PreparationOrchestrator } from './ai/preparation/orchestrator'
import { ScopeShrinkStep } from './ai/preparation/scope-shrink.step'
import { SESSION_MODEL_LIMIT, SESSION_TOOL_LIMIT } from './ai/react-agent/react-agent.config'
import { ChatService } from './chat.service'
import type { ChatBody } from './dto/chat.dto'
import { TraceRecorder } from './service/trace/trace-recorder'

const streamTextMock = streamText as jest.Mock

const LIMIT_TIP = '本会话调用已达上限，请新建会话'
const BREAKER_TIP = '工具调用超限（单轮上限 6 次），已熔断'
const encoder = new TextEncoder()

function makeBody(chatMode = ChatQueryMode.AUTO_DOCUMENT): ChatBody {
  return { sessionId: 'sess-1', messages: [{ role: 'user', content: '测试问题' }], chatMode }
}

type FakeRes = {
  headersSent: boolean
  statusCode: number
  /** 已写出的响应体（write 与 send 的累积） */
  body: string
  status: jest.Mock
  type: jest.Mock
  send: jest.Mock
  write: jest.Mock
  end: jest.Mock
  setHeader: jest.Mock
}

/** 最小 Express response：write / send 之后 headersSent 置 true，与 Node 行为一致 */
function makeRes(): FakeRes {
  const res = {} as FakeRes
  Object.assign(res, {
    headersSent: false,
    statusCode: 200,
    body: '',
    status: jest.fn((code: number) => {
      res.statusCode = code
      return res
    }),
    type: jest.fn(() => res),
    send: jest.fn((text: string) => {
      res.headersSent = true
      res.body += text
    }),
    write: jest.fn((chunk: string) => {
      res.headersSent = true
      res.body += chunk
    }),
    end: jest.fn(),
    setHeader: jest.fn()
  })
  return res
}

function makeDeps() {
  const memory = { append: jest.fn().mockResolvedValue(undefined) }
  const trace = {
    startExchange: jest.fn().mockResolvedValue('ex-1'),
    countSessionUsage: jest.fn().mockResolvedValue({ modelCalls: 0, toolCalls: 0 }),
    recordStage: jest.fn(),
    recordScopeRoute: jest.fn(),
    recordRetrieval: jest.fn().mockResolvedValue(undefined),
    recordModelUsage: jest.fn().mockResolvedValue(undefined),
    finishExchange: jest.fn().mockResolvedValue(undefined)
  }
  const plan = {
    sessionId: 'sess-1',
    question: '测试问题',
    rewritten: '测试问题',
    subQuestions: ['测试问题'],
    mode: ExecutionMode.RETRIEVAL
  }
  const orchestrator = { prepare: jest.fn().mockResolvedValue(plan) }
  const ctx = { history: [], userContent: '测试问题', systemSuffix: '', citations: [] }
  const executor = { prepare: jest.fn().mockResolvedValue(ctx) }
  const executors = { of: jest.fn(() => executor) }
  // session 已存在且标题非"新对话"：ensureSession 不建行，autoTitle 不调模型
  const prisma = {
    session: { findUnique: jest.fn().mockResolvedValue({ id: 'sess-1', title: '已有标题' }) },
    chatExchange: { update: jest.fn() }
  }
  const llm = { getChatModel: jest.fn(() => ({})), getModelName: jest.fn(() => 'test-model') }
  const recommendation = { generate: jest.fn().mockResolvedValue({ questions: [] }) }
  const service = new ChatService(
    llm as never,
    prisma as never,
    orchestrator as never,
    executors as never,
    memory as never,
    trace as never,
    recommendation as never
  )
  return { service, memory, trace, orchestrator, plan, executors, recommendation }
}

/** 伪 StreamTextResult：只实现 pipeToResponse 用到的 toDataStreamResponse */
function fakeResult(body: ReadableStream<Uint8Array>) {
  return { toDataStreamResponse: () => new Response(body) }
}

/** 单轮路径的完整数据流：吐一段正文后正常结束 */
function closedStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('0:"回答"\n\n'))
      controller.close()
    }
  })
}

/** ReAct 路径被熔断中断的数据流：先吐一段正文，随后报错（对应 onStepFinish 抛错） */
function brokenStream(message: string): ReadableStream<Uint8Array> {
  let pulled = false
  return new ReadableStream({
    async pull(controller) {
      if (pulled) return
      pulled = true
      controller.enqueue(encoder.encode('0:"片段"\n\n'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      controller.error(new Error(message))
    }
  })
}

/** 切到 ReAct 分流：plan.mode 为 REACT_AGENT，执行器带 stream 方法 */
function useReactExecutor(deps: ReturnType<typeof makeDeps>) {
  deps.plan.mode = ExecutionMode.REACT_AGENT
  const executor = { prepare: deps.executors.of().prepare, stream: jest.fn() }
  deps.executors.of.mockReturnValue(executor)
  return executor
}

describe('ChatService 会话上限预检', () => {
  beforeEach(() => {
    streamTextMock.mockReset()
    streamTextMock.mockReturnValue(fakeResult(closedStream()))
  })

  it.each<[string, { modelCalls: number; toolCalls: number }]>([
    ['模型调用达上限', { modelCalls: SESSION_MODEL_LIMIT, toolCalls: 0 }],
    ['工具调用达上限', { modelCalls: 0, toolCalls: SESSION_TOOL_LIMIT }]
  ])('预检命中（%s）：不存消息、不建问答记录、不跑责任链和检索，返回 429 加提示文本', async (_, usage) => {
    const { service, memory, trace, executors, recommendation } = makeDeps()
    trace.countSessionUsage.mockResolvedValue(usage)
    const executor = executors.of() as { prepare: jest.Mock }
    const res = makeRes()

    await service.stream(makeBody(), res as unknown as Response)

    expect(res.status).toHaveBeenCalledWith(429)
    expect(res.body).toContain(LIMIT_TIP)
    expect(memory.append).not.toHaveBeenCalled()
    expect(trace.startExchange).not.toHaveBeenCalled()
    expect(trace.recordRetrieval).not.toHaveBeenCalled()
    expect(recommendation.generate).not.toHaveBeenCalled()
    expect(executor.prepare).not.toHaveBeenCalled()
    expect(streamTextMock).not.toHaveBeenCalled()
    expect(res.write).not.toHaveBeenCalled()
  })

  it('预检未命中：预检先于存消息执行，流程照旧（存消息、建问答记录、调模型、正常结束响应）', async () => {
    const { service, memory, trace, orchestrator } = makeDeps()
    const res = makeRes()

    await service.stream(makeBody(), res as unknown as Response)

    expect(trace.countSessionUsage.mock.invocationCallOrder[0]).toBeLessThan(memory.append.mock.invocationCallOrder[0])
    expect(memory.append).toHaveBeenCalledWith('sess-1', { role: 'user', content: '测试问题' })
    expect(trace.startExchange).toHaveBeenCalledTimes(1)
    expect(orchestrator.prepare).toHaveBeenCalledTimes(1)
    expect(trace.recordScopeRoute).not.toHaveBeenCalled()
    expect(streamTextMock).toHaveBeenCalledTimes(1)
    expect(res.status).not.toHaveBeenCalled()
    expect(res.end).toHaveBeenCalledTimes(1)
  })
})

describe('ChatService 知识路由追踪', () => {
  // 复用实际编排、域收缩、执行器及追踪逻辑，固定目录、检索结果和模型输出。
  function makeRouteFixture() {
    const deps = makeDeps()
    const createRouteTrace = jest.fn().mockResolvedValue({})
    const createStage = jest.fn().mockResolvedValue({})
    const scopes = ['保修', '报销'].map((name) => ({ id: name, name, topics: [] }))
    const documents = scopes.map((scope) => ({
      id: `候选-${scope.id}`, title: scope.name, scopeId: scope.id, topicId: null, tags: null, profile: null,
    }))
    const prisma = {
      knowledgeScope: { findMany: jest.fn().mockResolvedValue(scopes) },
      document: { findMany: jest.fn().mockResolvedValue(documents) },
      $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
      knowledgeRouteTrace: { create: createRouteTrace },
      traceStage: { create: createStage },
    }
    const recorder = new TraceRecorder(prisma as never)
    deps.trace.recordStage.mockImplementation(recorder.recordStage.bind(recorder))
    deps.trace.recordScopeRoute.mockImplementation(recorder.recordScopeRoute.bind(recorder))
    deps.trace.startExchange.mockImplementation((_sessionId, question) => `问答-${question}`)
    const orchestrator = new PreparationOrchestrator(
      { execute: jest.fn() } as never,
      { execute: jest.fn() } as never,
      new ScopeShrinkStep(prisma as never),
    )
    deps.orchestrator.prepare.mockImplementation(orchestrator.prepare.bind(orchestrator))
    const retrieve = jest.fn(async (_question, _subQuestions, options) => ({
      evidence: '', citations: [], channels: [], results: [],
      fallback: !!options?.allowScopeFallback,
      fallbackQuestionIndexes: options?.allowScopeFallback ? [0] : [],
      durationMs: 12,
    }))
    const executor = new RetrievalExecutor({ retrieve } as never, { load: async () => [] } as never)
    deps.executors.of().prepare.mockImplementation(executor.prepare.bind(executor))
    streamTextMock.mockImplementation(({ onFinish }) => ({
      toDataStreamResponse({ data }: { data: StreamData }) {
        void onFinish({ text: '回答', usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 } })
        return new Response(data.stream)
      },
    }))
    async function ask(question: string, selectedDocumentId?: string) {
      const res = makeRes()
      const body = makeBody(selectedDocumentId ? ChatQueryMode.DOCUMENT : ChatQueryMode.AUTO_DOCUMENT)
      body.selectedDocumentId = selectedDocumentId
      body.messages[0].content = question
      await deps.service.stream(body, res as unknown as Response)
      return res
    }
    return { ask, createRouteTrace, createStage, retrieve, trace: deps.trace }
  }

  it('同一会话并发提问时，按问答隔离候选、首轮决策和补查摘要', async () => {
    const { ask, createRouteTrace, createStage, retrieve } = makeRouteFixture()
    const questions = ['保修 需要什么材料', '报销 需要什么材料']
    // 第一轮追踪写入始终未完成，两条回答都应按时收尾。
    createRouteTrace.mockReturnValueOnce(new Promise(() => {}))
    const responses = await Promise.all(questions.map((question) => ask(question)))
    expect(createRouteTrace).toHaveBeenCalledTimes(2)
    expect(retrieve).toHaveBeenCalledTimes(2)
    for (const [index, question] of questions.entries()) {
      const scopeName = question.split(' ')[0]
      const exchangeId = `问答-${question}`
      expect(retrieve).toHaveBeenCalledWith(question, [question], { documentIds: [`候选-${scopeName}`], allowScopeFallback: true })
      expect(createRouteTrace).toHaveBeenCalledWith({
        data: {
          sessionId: 'sess-1', traceId: exchangeId, type: 'primary', status: 'SUCCESS',
          question, rewriteQuestion: question, confidence: 1,
          scopeScores: expect.arrayContaining([{ scopeId: scopeName, scopeName, score: 1, matchedKeywords: [scopeName] }]),
        },
      })
      const stages = createStage.mock.calls.map(([args]) => args.data).filter((row) => row.exchangeId === exchangeId)
      const responseBody = responses[index].body
      expect(responseBody).not.toContain('候选-')
      expect(responseBody).not.toContain('scopeScores')
      const events = responseBody.trim().split('\n').flatMap((line) => JSON.parse(line.slice(2)))
      const progress = events.filter((frame) => frame.type === 'progress').map((frame) => frame.value)
      expect(progress.map((frame) => frame.step)).toEqual(['scopeShrink', 'route', 'retrieval'])
      expect(progress[0].payload).toMatchObject({ applied: true, matchedScopes: [scopeName], candidateDocuments: 1 })
      expect(progress[2].payload).toMatchObject({ fallback: true, fallbackQuestionIndexes: [0], durationMs: 12 })
      expect(stages.map((row) => row.output)).toEqual(progress.map((frame) => frame.payload))
    }
  })

  it('手选文档只留跳过阶段，跳过自动路由明细', async () => {
    const { ask, createRouteTrace } = makeRouteFixture()
    const res = await ask('报销需要什么材料', '候选-保修')
    expect(res.body).toContain('"reason":"USER_SELECTED"')
    expect(createRouteTrace).not.toHaveBeenCalled()
  })

  it('明细和阶段写入均失败时仍能回答、结束问答和回传引用', async () => {
    const { ask, createRouteTrace, createStage, trace } = makeRouteFixture()
    createRouteTrace.mockRejectedValue(new Error('明细写入失败'))
    createStage.mockRejectedValue(new Error('阶段写入失败'))
    const res = await ask('保修')
    expect(createRouteTrace).toHaveBeenCalledWith({ data: expect.objectContaining({ status: 'LOW_CONFIDENCE' }) })
    expect(trace.finishExchange).toHaveBeenCalledWith('问答-保修', '回答', expect.any(Number))
    expect(res.body).toContain('"reason":"SHORT_QUERY"')
    expect(res.body).toContain('2:[{"type":"citations","value":[]}]')
    expect(res.end).toHaveBeenCalledTimes(1)
  })
})

describe('ChatService 熔断兜底', () => {
  it('响应已开始时中断：补一帧 error 到响应并结束响应，收尾照常执行', async () => {
    const deps = makeDeps()
    const executor = useReactExecutor(deps)
    executor.stream.mockResolvedValue(fakeResult(brokenStream(BREAKER_TIP)))
    const res = makeRes()

    await deps.service.stream(makeBody(ChatQueryMode.OPEN_CHAT), res as unknown as Response)

    // 正文片段已经写出，状态码改不了，只能在流里补一帧 error（3: 错误帧，前端才会触发 onError）
    expect(res.body).toContain('0:"片段"')
    expect(res.body.endsWith(`3:${JSON.stringify(BREAKER_TIP)}\n\n`)).toBe(true)
    expect(res.end).toHaveBeenCalledTimes(1)
    expect(res.status).not.toHaveBeenCalled()
    // 收尾：跳过推荐生成，记忆与 exchange 照常收尾
    expect(deps.recommendation.generate).not.toHaveBeenCalled()
    expect(deps.memory.append).toHaveBeenCalledWith(
      'sess-1',
      { role: 'assistant', content: '' },
      expect.objectContaining({ tokenCount: 0 })
    )
    expect(deps.trace.finishExchange).toHaveBeenCalledWith('ex-1', '', expect.any(Number))
  })

  it('响应未开始时中断：直接返回 500 加提示文本，收尾照常执行', async () => {
    const deps = makeDeps()
    const executor = useReactExecutor(deps)
    executor.stream.mockRejectedValue(new Error(BREAKER_TIP))
    const res = makeRes()

    await deps.service.stream(makeBody(ChatQueryMode.OPEN_CHAT), res as unknown as Response)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.body).toBe(BREAKER_TIP)
    expect(res.write).not.toHaveBeenCalled()
    expect(deps.recommendation.generate).not.toHaveBeenCalled()
    expect(deps.trace.finishExchange).toHaveBeenCalledWith('ex-1', '', expect.any(Number))
  })
})
