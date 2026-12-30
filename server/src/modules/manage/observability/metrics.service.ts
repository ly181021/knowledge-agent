/**
 * MetricsService —— ECharts 数据源
 * 5 个方法：tokenTrend / peakStat / topHitDocuments / modeDistribution / sessionTrace
 * 时间口径：库里存 UTC，看的人用东八区；日聚合和统计窗口都按东八区自然日算（东八区无夏令时，固定加 8 小时）
 */
import { Injectable, Logger } from '@nestjs/common'
import type { Prisma } from '@prisma/client'
import { PrismaService } from '@/prisma/prisma.service'

const DAY_MS = 86_400_000
/** 东八区相对 UTC 的偏移 */
const CST_OFFSET_MS = 8 * 3_600_000
/** 峰值 QPS 按分钟分桶 */
const PEAK_BUCKET_SECONDS = 60

/** 某一天的 Token 与问答次数 */
export interface TokenTrendPoint {
  date: string
  tokens: number
  requests: number
}

/** 峰值统计：所选范围内最忙的一分钟 */
export interface PeakStat {
  /** 那一分钟的问答数 ÷ 60 */
  qps: number
  requests: number
  /** 那一分钟问答的平均耗时；都没记耗时时为 null */
  avgDurationMs: number | null
  /** 那一分钟的开始时间 */
  at: string
}

/** 统计窗口 [since, until)，以及东八区的"今天" */
interface StatWindow {
  since: Date
  until: Date
  today: string
}

/** 把一个 UTC 时刻换成东八区日期（YYYY-MM-DD） */
function cstDate(time: number): string {
  return new Date(time + CST_OFFSET_MS).toISOString().slice(0, 10)
}

/**
 * 统计窗口按东八区自然日对齐：until 是明天 0 点，since 是 until 往前推 days 天
 * days 为 null 表示"全部"，下界取 1970 年，等价于不限
 */
function statWindow(days: number | null, now = new Date()): StatWindow {
  const until = Date.parse(`${cstDate(now.getTime() + DAY_MS)}T00:00:00Z`) - CST_OFFSET_MS
  const since = days === null ? new Date(0) : new Date(until - days * DAY_MS)
  return { since, until: new Date(until), today: cstDate(now.getTime()) }
}

/** 从起始日（含）逐日列到结束日（含） */
function eachDay(first: string, last: string): string[] {
  const days: string[] = []
  for (let t = Date.parse(`${first}T00:00:00Z`); t <= Date.parse(`${last}T00:00:00Z`); t += DAY_MS) {
    days.push(new Date(t).toISOString().slice(0, 10))
  }
  return days
}

@Injectable()
export class MetricsService {
  private readonly logger = new Logger(MetricsService.name)

  constructor(private prisma: PrismaService) {}

  /**
   * 每日 Token 与问答次数折线（东八区自然日，缺日补零）
   * requests 按问答次数数（ChatExchange 一行一次）；tokens 仍是模型调用消耗（含推荐追问），
   * 变的只是日期归属：从会话创建日改为问答发生日
   */
  async tokenTrend(days: number | null = 7): Promise<TokenTrendPoint[]> {
    const { since, until, today } = statWindow(days)
    // COUNT 返回 BigInt、SUM 返回 Decimal，取值时再转 Number
    const rows = await this.prisma.$queryRaw<{ date: string; requests: bigint | number; tokens: unknown }[]>`
      SELECT DATE_FORMAT(DATE_ADD(e.createdAt, INTERVAL 8 HOUR), '%Y-%m-%d') AS date,
             COUNT(DISTINCT e.id) AS requests,
             COALESCE(SUM(t.promptTokens + t.completionTokens), 0) AS tokens
      FROM ChatExchange e
      LEFT JOIN chat_model_usage_trace t ON t.exchangeId = e.id
      WHERE e.createdAt >= ${since} AND e.createdAt < ${until}
      GROUP BY DATE_FORMAT(DATE_ADD(e.createdAt, INTERVAL 8 HOUR), '%Y-%m-%d')
      ORDER BY date
    `
    // 范围内没有问答时不补零，留给前端显示空态
    if (rows.length === 0) return []

    const byDate = new Map(rows.map((r) => [r.date, { tokens: Number(r.tokens), requests: Number(r.requests) }]))
    // 近 N 天从窗口第一天补起；"全部"从最早有数据的一天补起
    const first = days === null ? rows[0].date : cstDate(since.getTime())
    return eachDay(first, today).map((date) => {
      const point = byDate.get(date)
      return { date, tokens: point?.tokens ?? 0, requests: point?.requests ?? 0 }
    })
  }

  /**
   * 峰值 QPS：所选范围内最忙的一分钟的问答数 ÷ 60
   * 范围内没有问答返回 null
   */
  async peakStat(days: number | null = 7): Promise<PeakStat | null> {
    const { since, until } = statWindow(days)
    const [row] = await this.prisma.$queryRaw<
      { bucketStart: Date; requests: bigint | number; avgDurationMs: Prisma.Decimal | null }[]
    >`
      SELECT MIN(e.createdAt) AS bucketStart,
             COUNT(*) AS requests,
             AVG(e.durationMs) AS avgDurationMs
      FROM ChatExchange e
      WHERE e.createdAt >= ${since} AND e.createdAt < ${until}
      GROUP BY DATE_FORMAT(e.createdAt, '%Y-%m-%d %H:%i')
      ORDER BY requests DESC, bucketStart ASC
      LIMIT 1
    `
    if (!row) return null
    return {
      qps: Number(row.requests) / PEAK_BUCKET_SECONDS,
      requests: Number(row.requests),
      avgDurationMs: row.avgDurationMs === null ? null : Number(row.avgDurationMs),
      at: new Date(row.bucketStart).toISOString()
    }
  }

  /** 文档检索命中 Top10 柱状（RetrievalResult groupBy docId + join Document 取标题） */
  async topHitDocuments(): Promise<{ docId: string; docTitle: string; count: number }[]> {
    const rows = await this.prisma.retrievalResult.groupBy({
      by: ['docId'],
      _count: { docId: true },
      orderBy: { _count: { docId: 'desc' } },
      take: 10,
      where: { accepted: true },
    })
    // 批量查文档标题（避免 N+1）
    const docIds = rows.map((r) => r.docId).filter((id): id is string => id !== null)
    const docs = docIds.length > 0
      ? await this.prisma.document.findMany({ where: { id: { in: docIds } }, select: { id: true, title: true } })
      : []
    const titleMap = new Map(docs.map((d) => [d.id, d.title]))
    return rows.map((r) => ({
      docId: r.docId ?? 'unknown',
      docTitle: titleMap.get(r.docId ?? '') ?? '已删除文档',
      count: r._count.docId,
    }))
  }

  /** 检索 vs 工具调用占比饼图（ChatExchange groupBy executionMode） */
  async modeDistribution(): Promise<{ mode: string; count: number }[]> {
    const rows = await this.prisma.chatExchange.groupBy({
      by: ['executionMode'],
      _count: true,
    })
    return rows.map((r) => ({ mode: r.executionMode, count: r._count }))
  }

  /** 单会话 trace 时间线（级联查 ChatExchange → traceStages/retrievalResults/...） */
  async sessionTrace(sessionId: string): Promise<unknown[]> {
    const exchanges = await this.prisma.chatExchange.findMany({
      where: { sessionId },
      include: {
        traceStages: { orderBy: { startedAt: 'asc' } },
        retrievalResults: true,
        channelExecutions: true,
        modelUsageTraces: true,
        toolTraces: true,
      },
      orderBy: { id: 'asc' },
    })
    this.logger.log(`sessionTrace: ${sessionId} exchanges=${exchanges.length}`)
    return exchanges
  }
}
