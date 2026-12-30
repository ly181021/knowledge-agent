import { MetricsService } from './metrics.service'
import type { PrismaService } from '@/prisma/prisma.service'

describe('MetricsService.topHitDocuments', () => {
  it('返回 docTitle（join Document 表），未知 docId 用"已删除文档"', async () => {
    const groupBy = jest.fn().mockResolvedValue([
      { docId: 'd1', _count: { docId: 3 } },
      { docId: 'd2', _count: { docId: 1 } },
    ])
    const findMany = jest.fn().mockResolvedValue([
      { id: 'd1', title: '产品手册.pdf' },
    ])
    const prisma = {
      retrievalResult: { groupBy },
      document: { findMany },
      chatModelUsageTrace: { findMany: jest.fn().mockResolvedValue([]) },
      chatExchange: { groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService
    const svc = new MetricsService(prisma)
    const result = await svc.topHitDocuments()
    expect(result).toEqual([
      { docId: 'd1', docTitle: '产品手册.pdf', count: 3 },
      { docId: 'd2', docTitle: '已删除文档', count: 1 },
    ])
    expect(findMany).toHaveBeenCalledWith({ where: { id: { in: ['d1', 'd2'] } }, select: { id: true, title: true } })
  })

  it('空结果时返回空数组', async () => {
    const prisma = {
      retrievalResult: { groupBy: jest.fn().mockResolvedValue([]) },
      document: { findMany: jest.fn().mockResolvedValue([]) },
      chatModelUsageTrace: { findMany: jest.fn().mockResolvedValue([]) },
      chatExchange: { groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService
    const svc = new MetricsService(prisma)
    expect(await svc.topHitDocuments()).toEqual([])
  })
})

describe('MetricsService.tokenTrend / peakStat（固定系统时间，mock $queryRaw）', () => {
  // 东八区 2026-12-17 13:30
  const NOW = new Date('2026-12-17T05:30:00Z')

  /** 模拟 MySQL 聚合结果里的 DECIMAL（Prisma 返回 Decimal 对象，valueOf 给字符串） */
  const decimal = (v: string) => ({ valueOf: () => v })

  function makeService(rows: unknown[]) {
    const queryRaw = jest.fn().mockResolvedValue(rows)
    const svc = new MetricsService({ $queryRaw: queryRaw } as unknown as PrismaService)
    return { svc, queryRaw }
  }

  /** 传给 SQL 的统计窗口 [since, until) */
  function windowOf(queryRaw: jest.Mock): { since: Date; until: Date } {
    const [, since, until] = queryRaw.mock.calls[0]
    return { since, until }
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW })
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe('tokenTrend', () => {
    it('近 7 天返回正好 7 个点，日期连续，缺日补零；窗口按东八区自然日对齐', async () => {
      const { svc, queryRaw } = makeService([
        { date: '2026-12-15', requests: BigInt(2), tokens: decimal('905') },
        { date: '2026-12-17', requests: BigInt(1), tokens: decimal('300') }
      ])

      const result = await svc.tokenTrend(7)

      // 窗口：东八区 12-11 0 点（UTC 12-10 16:00）到 12-18 0 点
      expect(windowOf(queryRaw)).toEqual({
        since: new Date('2026-12-10T16:00:00Z'),
        until: new Date('2026-12-17T16:00:00Z')
      })
      expect(result).toHaveLength(7)
      expect(result.map((p) => p.date)).toEqual([
        '2026-12-11',
        '2026-12-12',
        '2026-12-13',
        '2026-12-14',
        '2026-12-15',
        '2026-12-16',
        '2026-12-17'
      ])
      expect(result[0]).toEqual({ date: '2026-12-11', tokens: 0, requests: 0 })
      expect(result[4]).toEqual({ date: '2026-12-15', tokens: 905, requests: 2 })
      expect(result[6]).toEqual({ date: '2026-12-17', tokens: 300, requests: 1 })
    })

    it('东八区凌晨 1 点（UTC 还是前一天 17 点）时，"今天"算东八区的新一天', async () => {
      jest.setSystemTime(new Date('2026-12-16T17:00:00Z'))
      const { svc, queryRaw } = makeService([{ date: '2026-12-17', requests: BigInt(1), tokens: decimal('10') }])

      const result = await svc.tokenTrend(7)

      expect(windowOf(queryRaw).until).toEqual(new Date('2026-12-17T16:00:00Z'))
      expect(result[result.length - 1].date).toBe('2026-12-17')
    })

    it('"全部"范围不限下界，从最早有数据的一天补零到今天', async () => {
      const { svc, queryRaw } = makeService([
        { date: '2026-12-15', requests: BigInt(2), tokens: decimal('905') },
        { date: '2026-12-17', requests: BigInt(1), tokens: decimal('300') }
      ])

      const result = await svc.tokenTrend(null)

      expect(windowOf(queryRaw).since).toEqual(new Date(0))
      expect(result[0]).toEqual({ date: '2026-12-15', tokens: 905, requests: 2 })
      expect(result).toHaveLength(3)
    })

    it('范围内没有问答时返回空数组，不补零', async () => {
      const { svc, queryRaw } = makeService([])
      expect(await svc.tokenTrend(7)).toEqual([])
      expect(queryRaw).toHaveBeenCalledTimes(1)
    })

    it('BigInt、Decimal 转成 Number，返回项不含 qps 键', async () => {
      const { svc } = makeService([{ date: '2026-12-17', requests: BigInt(3), tokens: decimal('1234') }])

      const result = await svc.tokenTrend(7)
      const point = result.find((p) => p.date === '2026-12-17')!

      expect(point).toEqual({ date: '2026-12-17', tokens: 1234, requests: 3 })
      expect(typeof point.tokens).toBe('number')
      expect(typeof point.requests).toBe('number')
      expect(point).not.toHaveProperty('qps')
    })
  })

  describe('peakStat', () => {
    it('qps 等于那一分钟的问答数 ÷ 60，带出开始时间和平均耗时', async () => {
      const { svc, queryRaw } = makeService([
        { bucketStart: new Date('2026-08-25T08:32:00Z'), requests: BigInt(4), avgDurationMs: decimal('8300.0000') }
      ])

      const result = await svc.peakStat(30)

      expect(windowOf(queryRaw)).toEqual({
        since: new Date('2026-11-17T16:00:00Z'),
        until: new Date('2026-12-17T16:00:00Z')
      })
      expect(result).toEqual({
        qps: 4 / 60,
        requests: 4,
        avgDurationMs: 8300,
        at: '2026-08-25T08:32:00.000Z'
      })
    })

    it('范围内没有问答时返回 null', async () => {
      const { svc } = makeService([])
      expect(await svc.peakStat(null)).toBeNull()
    })

    it('那一分钟的问答都没记耗时时，avgDurationMs 透传 null', async () => {
      const { svc } = makeService([
        { bucketStart: new Date('2026-08-25T08:32:00Z'), requests: BigInt(2), avgDurationMs: null }
      ])
      expect((await svc.peakStat(7))?.avgDurationMs).toBeNull()
    })
  })
})
