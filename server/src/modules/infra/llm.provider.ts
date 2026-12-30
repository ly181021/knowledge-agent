/**
 * LLM Provider —— OpenAI 兼容模型接入
 * 从 env 读 LLM_BASE_URL / LLM_KEY / LLM_MODEL / EMBEDDING_MODEL 构造 provider，换模型只需改环境变量
 * 嵌入模型可以单独配 EMBEDDING_BASE_URL / EMBEDDING_KEY（对话服务不提供嵌入模型，或嵌入指向本地 Ollama 时用），不配沿用对话模型的
 */
import { Injectable, OnModuleInit, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModel, EmbeddingModel } from 'ai'

/** 读可选的字符串配置：没配或只填了空白时取 fallback */
function optionalConfig(config: ConfigService, name: string, fallback: string): string {
  return config.get<string>(name)?.trim() || fallback
}

@Injectable()
export class LlmService implements OnModuleInit {
  private readonly logger = new Logger('LlmService')
  private chatModel!: LanguageModel
  private embeddingModel!: EmbeddingModel<string>

  constructor(private config: ConfigService) {}

  onModuleInit() {
    const baseURL = this.config.get<string>('LLM_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/')
    const apiKey = this.config.get<string>('LLM_KEY', '')
    const chatModelName = this.config.get<string>('LLM_MODEL', 'qwen-plus')
    const embeddingModelName = this.config.get<string>('EMBEDDING_MODEL', 'text-embedding-v4')

    if (!apiKey) {
      this.logger.warn('LLM_KEY 未配置，LLM 调用会失败！请在 server/.env 填入你的 API Key')
    }

    // 部分 OpenAI 兼容模型默认开启思考模式，流式返回 reasoning_content 会导致 @ai-sdk/openai
    // 解析 SSE 时报 Failed to parse stream string 错误。
    // 这里注入 enable_thinking:false 关闭思考模式；若目标服务不识别该参数（如 OpenAI 官方），
    // 设 LLM_DISABLE_THINKING=false 跳过注入。
    const disableThinking = this.config.get<string>('LLM_DISABLE_THINKING', 'true') !== 'false'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const customFetch = async (url: any, init?: any) => {
      if (disableThinking && init?.body && typeof init.body === 'string') {
        try {
          const parsed = JSON.parse(init.body)
          parsed.enable_thinking = false
          init.body = JSON.stringify(parsed)
        } catch {
          // 非 JSON body 不处理
        }
      }
      return fetch(url, init)
    }

    const openai = createOpenAI({ baseURL, apiKey, fetch: customFetch })
    this.chatModel = openai.chat(chatModelName)

    // 嵌入模型单独建一个客户端：地址可以与对话模型不同，不配则沿用对话模型的地址
    const embeddingBaseURL = optionalConfig(this.config, 'EMBEDDING_BASE_URL', baseURL)
    // 密钥优先用 EMBEDDING_KEY：同一个服务也可能给对话和嵌入发不同的密钥，权限不一样
    let embeddingApiKey = optionalConfig(this.config, 'EMBEDDING_KEY', '')
    if (!embeddingApiKey) {
      if (embeddingBaseURL === baseURL) {
        // 没配嵌入密钥、地址又相同，才沿用对话模型的密钥
        embeddingApiKey = apiKey
      } else {
        // 地址不同时不沿用 LLM_KEY：那是对话服务的密钥，不能发给另一个服务商
        this.logger.warn(
          'EMBEDDING_BASE_URL 已单独配置但 EMBEDDING_KEY 为空：嵌入请求不带密钥，多数服务商会拒绝；' +
            'Ollama 这类不校验密钥的服务可填任意值'
        )
      }
    }
    // 不套上面的 customFetch：enable_thinking 是给对话模型的，嵌入服务未必认这个参数
    this.embeddingModel = createOpenAI({ baseURL: embeddingBaseURL, apiKey: embeddingApiKey }).embedding(
      embeddingModelName
    )

    this.logger.log(
      `LLM provider ready: baseURL=${baseURL} chat=${chatModelName} embedding=${embeddingModelName}@${embeddingBaseURL}`
    )
  }

  getModelName(): string {
    return this.config.get<string>('LLM_MODEL', 'qwen-plus')
  }

  getChatModel(): LanguageModel {
    return this.chatModel
  }

  getEmbeddingModel(): EmbeddingModel<string> {
    return this.embeddingModel
  }
}
