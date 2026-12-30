/**
 * RetrievalChannel —— 双通道检索接口
 * RAG 引擎
 */

/** 单条检索结果 */
export interface RetrievalResult {
  id: string
  chunkId: string
  documentId: string
  content: string
  score: number
  rank: number
}

/** 检索通道接口 */
export interface RetrievalChannel {
  /**
   * @param question 检索问题
   * @param topK 返回条数上限
   * @param filterDocIds 手选文档或自动收缩的范围，非空时过滤，空数组和 undefined 沿用全库行为
   */
  retrieve(question: string, topK?: number, filterDocIds?: string[]): Promise<RetrievalResult[]>
}
