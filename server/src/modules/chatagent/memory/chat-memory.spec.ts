/**
 * trimToChars 单测
 * 覆盖：没超预算全保留 / 超预算丢最旧并截断边界 / 边界剩余为 0 不进结果 / 单条超预算截到预算长度
 */
import type { Message } from '@prisma/client'
import { trimToChars } from './chat-memory'

/** 构造最小消息（trimToChars 只读 id、role、content） */
function msg(id: string, role: 'user' | 'assistant', len: number): Message {
  return { id, role, content: id.padEnd(len, 'x') } as unknown as Message
}

/** 按 id 列出保留结果，便于断言顺序 */
const ids = (ms: Message[]) => ms.map((m) => m.id)

describe('trimToChars', () => {
  it('总量没超预算：全部保留，顺序不变', () => {
    const msgs = [msg('u1', 'user', 30), msg('a1', 'assistant', 100), msg('u2', 'user', 30)]

    const out = trimToChars(msgs, 200)

    expect(ids(out)).toEqual(['u1', 'a1', 'u2'])
  })

  it('总量超预算：最新的完整保留，最旧的被丢弃，边界那条截到剩余字符数', () => {
    // 共 3120 字符：u1 30 / a1 1000 / u2 30 / a2 1000 / u3 30 / a3 1000 / u4 30
    const msgs = [
      msg('u1', 'user', 30),
      msg('a1', 'assistant', 1000),
      msg('u2', 'user', 30),
      msg('a2', 'assistant', 1000),
      msg('u3', 'user', 30),
      msg('a3', 'assistant', 1000),
      msg('u4', 'user', 30)
    ]

    const out = trimToChars(msgs, 2200)

    // 从最新往前：30 + 1000 + 30 + 1000 + 30 = 2090，a1 只剩 110，u1 丢弃
    expect(ids(out)).toEqual(['a1', 'u2', 'a2', 'u3', 'a3', 'u4'])
    expect(out[0].content).toBe('a1'.padEnd(110, 'x'))
    expect(out.reduce((s, m) => s + m.content.length, 0)).toBe(2200)
  })

  it('边界那条剩余字符数为 0：这条不进结果', () => {
    // 最新 4 条 30 + 30 + 50 + 50 正好用满 160，再往前一条剩余 0
    const msgs = [
      msg('u1', 'user', 50),
      msg('a1', 'assistant', 50),
      msg('u2', 'user', 50),
      msg('a2', 'assistant', 50),
      msg('u3', 'user', 30),
      msg('a3', 'assistant', 30)
    ]

    const out = trimToChars(msgs, 160)

    expect(ids(out)).toEqual(['u2', 'a2', 'u3', 'a3'])
  })

  it('单条消息超过预算：截到预算长度', () => {
    const msgs = [msg('u1', 'user', 30), msg('a1', 'assistant', 3000)]

    const out = trimToChars(msgs, 2200)

    expect(ids(out)).toEqual(['a1'])
    expect(out[0].content.length).toBe(2200)
  })
})
