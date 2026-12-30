import { resolveScopeRoute, type ScopeCatalog } from './scope-routing'

function makeDocument(id: string, scopeId: string | null, title: string): ScopeCatalog['documents'][number] {
  return { id, scopeId, title, topicId: null, tags: null, profile: null }
}

const catalog: ScopeCatalog = {
  scopes: [
    { id: 'a', name: '财务', topics: [{ id: 'a1', name: '发票' }] },
    { id: 'b', name: '仓库', topics: [{ id: 'b1', name: '盘点' }] },
    { id: 'c', name: '客服', topics: [] },
    { id: 'd', name: '培训', topics: [] },
    { id: 'e', name: '空域', topics: [] },
  ],
  documents: [
    { ...makeDocument('1', 'a', '收款 退款 流程'), topicId: 'a1', tags: ['T9', '退款', null, 0, ' '] },
    makeDocument('2', 'a', '退款 退款'),
    { ...makeDocument('3', 'b', '库存 流程'), profile: { topics: ['W8', ' ', false, 123] } },
    { ...makeDocument('4', 'c', '保修 退款 流程'), tags: '忽略', profile: { topics: { '错误': true } } },
    makeDocument('5', 'd', '课程 1234 ! X'),
    makeDocument('6', null, '未分类'),
    makeDocument('7', 'missing', '孤立'),
    { ...makeDocument('8', 'c', '冲突'), topicId: 'b1' },
  ],
}

function route(question: string, rewritten = question, subQuestions: string[] = [rewritten]) {
  return resolveScopeRoute(catalog, { question, rewritten, subQuestions })
}

describe('知识域路由', () => {
  it.each(['财务 怎么办', '发票 怎么办', '收款 怎么办', 't9 怎么办'])('从域、专题、标题或标签命中「%s」，保留整域与归属不确定的文档', (question) => {
    expect(route(question)).toMatchObject({
      applied: true, reason: 'APPLIED', confidence: 1, totalDocuments: 8, candidateDocuments: 5,
      documentIds: ['1', '2', '6', '7', '8'],
    })
  })

  it('画像型号忽略大小写，同一文档与查询词只计一次，空域不评分', () => {
    const result = resolveScopeRoute({ ...catalog, documents: [...catalog.documents, catalog.documents[2]] }, {
      question: 'W8 w8 W8', rewritten: 'w8', subQuestions: [],
    })
    expect(result).toMatchObject({ confidence: 1, totalDocuments: 8, matchedKeywords: ['w8'], documentIds: ['3', '6', '7', '8'] })
    expect(result.scopeScores.map((scope) => scope.scopeId)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('同域多次出现的词只计一个域，两域并列恰好达到 0.5', () => {
    const result = route('退款 退款 退款')
    expect(result).toMatchObject({ applied: true, confidence: 0.5, documentIds: ['1', '2', '4', '6', '7', '8'] })
    expect(result.scopeScores.map((scope) => scope.score)).toEqual([0.5, 0, 0.5, 0])
  })

  it('原题仅命中三域通用词时，改写的强命中不能启动过滤', () => {
    const result = route('流程 怎么办', '盘点')
    expect(result).toMatchObject({
      applied: false, reason: 'WEAK_MATCH', confidence: 1 / 3, matchedKeywords: ['流程'], candidateDocuments: 8,
    })
    expect(result.documentIds).toBeUndefined()
  })

  it.each(['1234 !!', 'X ! !!!', '忽略 错误 冲突 孤立', '空域 怎么办'])('排除无依据的原词「%s」', (question) => {
    expect(route(question)).toMatchObject({ applied: false, reason: 'WEAK_MATCH', confidence: 0 })
  })

  it('原题过短，扩写和拆题都不能触发收缩', () => {
    expect(route('  保修  ', '保修 流程', ['保修', '退款'])).toEqual({
      applied: false, reason: 'SHORT_QUERY', confidence: 0, scopeScores: [], matchedKeywords: [],
    })
  })

  it('多域单题保留低分域，忽略单元素拆题数组', () => {
    const result = route('库存 退款 怎么办', '', ['课程'])
    expect(result.documentIds).toEqual(['1', '2', '3', '4', '6', '7', '8'])
    expect(result.scopeScores.map((scope) => scope.score)).toEqual([0.5, 1, 0.5, 0])
  })

  it('合并原题、改写和各子题命中域，摘要只含原词', () => {
    const result = route('库存 怎么办', '发票', ['盘点', '保修'])
    expect(result).toMatchObject({ matchedKeywords: ['库存'], documentIds: ['1', '2', '3', '4', '6', '7', '8'] })
  })

  it('任一有效子题无匹配时放弃过滤', () => {
    const result = route('库存 怎么办', '盘点', ['盘点', '天气'])
    expect(result).toMatchObject({ reason: 'UNCOVERED_SUBQUERY', applied: false, candidateDocuments: 8 })
    expect(result.documentIds).toBeUndefined()
  })

  it('没有可评分文档时走全库，不生成空列表', () => {
    const result = resolveScopeRoute({ ...catalog, documents: catalog.documents.slice(5) }, {
      question: '冲突 怎么办', rewritten: '', subQuestions: [],
    })
    expect(result).toMatchObject({ reason: 'NO_CATALOG', applied: false, totalDocuments: 3, candidateDocuments: 3 })
    expect(result.documentIds).toBeUndefined()
  })

  it('候选覆盖全部已索引文档时不下推过滤', () => {
    const result = route('课程 流程 怎么办')
    expect(result).toMatchObject({ reason: 'NO_REDUCTION', applied: false, totalDocuments: 8, candidateDocuments: 8 })
    expect(result.documentIds).toBeUndefined()
  })
})
