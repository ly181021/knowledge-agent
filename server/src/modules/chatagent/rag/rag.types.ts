/**
 * Citation —— 引用来源
 * citations 回传前端（帧 2）
 */
export interface Citation {
  chunkId: string
  documentId: string
  content: string
  score: number
  rank: number
}

/** 单通道执行统计（写入 ChannelExecution 表） */
export interface ChannelStat {
  channel: string        // vector / keyword
  recalled: number       // 召回数
  accepted: number       // 融合后入选数
  durationMs?: number
}

/** 单条 chunk 检索结果（写入 RetrievalResult 表） */
export interface ChunkScore {
  chunkId: string
  documentId: string
  vectorScore?: number
  keywordScore?: number
  rrfScore: number
  rerankScore?: number
  accepted: boolean
  rank: number
}

/** 仅自动收缩产生的非空范围可显式开启补查。旧调用和手选文档默认固定范围。 */
export interface RetrievalOptions {
  documentIds?: string[]
  allowScopeFallback?: boolean
}

/**
 * RAG 检索结果（含 channels + results 供 trace 记录）
 */
export interface RagResult {
  evidence: string
  citations: Citation[]
  channels: ChannelStat[]
  results: ChunkScore[]
  fallback: boolean
  /** 实际放宽检索范围的子题下标，从 0 开始。补查仍为空时也记录。 */
  fallbackQuestionIndexes: number[]
  /** 包含补查、融合和父块提升的检索总耗时。 */
  durationMs: number
}
