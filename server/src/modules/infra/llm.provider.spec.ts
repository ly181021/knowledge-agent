/**
 * LlmService 契约用例 —— infra/
 * 重点：嵌入模型的地址与密钥可以与对话模型分开配；分开配时不把 LLM_KEY 发给另一个地址。
 * 起本机临时 HTTP 服务扮演对话与嵌入两个上游，用真实 SDK 发请求，断言落到的地址、密钥和请求体
 */
import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { embedMany, generateText } from 'ai'
import { LlmService } from './llm.provider'

/** 一次打到假上游的请求 */
interface Hit {
  url: string | undefined
  authorization: string | undefined
  body: Record<string, unknown>
}

interface FakeUpstream {
  server: Server
  baseUrl: string
  hits: Hit[]
}

const BASE_ENV = {
  LLM_BASE_URL: 'https://chat.example.com/v1',
  LLM_KEY: 'chat-key',
  LLM_MODEL: 'chat-model',
  EMBEDDING_MODEL: 'bge-m3'
}

/** 用对象代替 ConfigService：按 key 取值，取不到给默认值 */
function boot(env: Record<string, string>): LlmService {
  const config = {
    get: jest.fn((key: string, fallback?: string) => env[key] ?? fallback)
  } as unknown as ConfigService
  const service = new LlmService(config)
  service.onModuleInit()
  return service
}

/** 起一个 OpenAI 兼容的假上游：记录请求，按路径回一份最小的合法响应 */
function startUpstream(): Promise<FakeUpstream> {
  const hits: Hit[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8')
    })
    req.on('end', () => {
      const body: { input?: unknown[] } = raw ? (JSON.parse(raw) as { input?: unknown[] }) : {}
      hits.push({ url: req.url, authorization: req.headers.authorization, body })
      const isEmbeddings = req.url === '/v1/embeddings'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify(
          isEmbeddings
            ? {
                object: 'list',
                model: 'fake',
                data: (body.input ?? []).map((_, index) => ({
                  object: 'embedding',
                  index,
                  embedding: [0.1, 0.2, 0.3]
                }))
              }
            : {
                id: 'chatcmpl-fake',
                object: 'chat.completion',
                created: 0,
                model: 'fake',
                choices: [{ index: 0, message: { role: 'assistant', content: '好的' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
              }
        )
      )
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1`, hits })
    })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

describe('LlmService：嵌入模型的地址与密钥', () => {
  let chat: FakeUpstream
  let embedding: FakeUpstream
  let warn: jest.SpyInstance

  beforeEach(async () => {
    chat = await startUpstream()
    embedding = await startUpstream()
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  })

  afterEach(async () => {
    await close(chat.server)
    await close(embedding.server)
    jest.restoreAllMocks()
  })

  const embed = (service: LlmService) => embedMany({ model: service.getEmbeddingModel(), values: ['售后报修流程'] })

  it('未单独配置时，嵌入请求与对话请求打到同一个地址、用同一把密钥', async () => {
    const service = boot({ ...BASE_ENV, LLM_BASE_URL: chat.baseUrl })

    await embed(service)

    expect(chat.hits).toHaveLength(1)
    expect(chat.hits[0]).toMatchObject({ url: '/v1/embeddings', authorization: 'Bearer chat-key' })
    expect(embedding.hits).toHaveLength(0)
    expect(warn).not.toHaveBeenCalled()
  })

  it('单独配置后，嵌入请求打到 EMBEDDING_BASE_URL，用的是 EMBEDDING_KEY，对话请求不受影响', async () => {
    const service = boot({
      ...BASE_ENV,
      LLM_BASE_URL: chat.baseUrl,
      EMBEDDING_BASE_URL: embedding.baseUrl,
      EMBEDDING_KEY: 'embedding-key'
    })

    await embed(service)
    await generateText({ model: service.getChatModel(), prompt: '你好' })

    expect(embedding.hits).toHaveLength(1)
    expect(embedding.hits[0]).toMatchObject({
      url: '/v1/embeddings',
      authorization: 'Bearer embedding-key',
      body: { model: 'bge-m3', input: ['售后报修流程'] }
    })
    expect(chat.hits).toHaveLength(1)
    expect(chat.hits[0]).toMatchObject({ url: '/v1/chat/completions', authorization: 'Bearer chat-key' })
    expect(warn).not.toHaveBeenCalled()
  })

  it('EMBEDDING_BASE_URL 与对话地址相同时，没配 EMBEDDING_KEY 也沿用 LLM_KEY', async () => {
    const service = boot({ ...BASE_ENV, LLM_BASE_URL: chat.baseUrl, EMBEDDING_BASE_URL: chat.baseUrl })

    await embed(service)

    expect(chat.hits[0]).toMatchObject({ authorization: 'Bearer chat-key' })
    expect(warn).not.toHaveBeenCalled()
  })

  it('地址与对话地址相同、但配了 EMBEDDING_KEY 时，用的是 EMBEDDING_KEY', async () => {
    // 同一个服务给对话和嵌入发不同密钥、权限不同的情况
    const service = boot({
      ...BASE_ENV,
      LLM_BASE_URL: chat.baseUrl,
      EMBEDDING_BASE_URL: chat.baseUrl,
      EMBEDDING_KEY: 'embedding-key'
    })

    await embed(service)

    expect(chat.hits[0]).toMatchObject({ authorization: 'Bearer embedding-key' })
    expect(warn).not.toHaveBeenCalled()
  })

  it('只配了嵌入地址、没配密钥时，不把 LLM_KEY 发给另一个地址，并在启动时告警', async () => {
    const service = boot({ ...BASE_ENV, LLM_BASE_URL: chat.baseUrl, EMBEDDING_BASE_URL: embedding.baseUrl })

    await embed(service)

    expect(embedding.hits[0].authorization).not.toBe('Bearer chat-key')
    expect(chat.hits).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EMBEDDING_KEY 为空'))
  })

  it('EMBEDDING_BASE_URL 只填空白时视为未配置：嵌入地址沿用对话地址，配了的 EMBEDDING_KEY 照用', async () => {
    const service = boot({
      ...BASE_ENV,
      LLM_BASE_URL: chat.baseUrl,
      EMBEDDING_BASE_URL: '   ',
      EMBEDDING_KEY: 'embedding-key'
    })

    await embed(service)

    expect(chat.hits[0]).toMatchObject({ url: '/v1/embeddings', authorization: 'Bearer embedding-key' })
    expect(embedding.hits).toHaveLength(0)
  })

  it('对话请求带 enable_thinking:false，嵌入请求不带', async () => {
    const service = boot({
      ...BASE_ENV,
      LLM_BASE_URL: chat.baseUrl,
      EMBEDDING_BASE_URL: embedding.baseUrl,
      EMBEDDING_KEY: 'embedding-key'
    })

    await generateText({ model: service.getChatModel(), prompt: '你好' })
    await embed(service)

    expect(chat.hits[0].body).toHaveProperty('enable_thinking', false)
    expect(embedding.hits[0].body).not.toHaveProperty('enable_thinking')
  })
})
