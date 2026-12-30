import { tokenize } from '@/common/utils/tokenizer'

/** 同一份目录快照，文档仅包含已索引记录。 */
export interface ScopeCatalog {
  scopes: { id: string; name: string; topics: { id: string; name: string }[] }[]
  documents: {
    id: string
    title: string
    scopeId: string | null
    topicId: string | null
    tags: unknown
    profile: { topics: unknown } | null
  }[]
}

export type ScopeRouteReason =
  | 'APPLIED' | 'SHORT_QUERY' | 'NO_CATALOG' | 'WEAK_MATCH'
  | 'UNCOVERED_SUBQUERY' | 'NO_CANDIDATES' | 'NO_REDUCTION' | 'ROUTE_ERROR'

export type ScopeScore = {
  scopeId: string
  scopeName: string
  score: number
  matchedKeywords: string[]
}

export interface ScopeRouteDecision {
  applied: boolean
  reason: ScopeRouteReason
  confidence: number
  scopeScores: ScopeScore[]
  matchedKeywords: string[]
  totalDocuments?: number
  candidateDocuments?: number
  documentIds?: string[]
  durationMs: number
}

type ScopeRouteResult = Omit<ScopeRouteDecision, 'durationMs'>

export function isShortQuery(question: string): boolean {
  return question.trim().length < 5
}

function getTextList(field: unknown): string[] {
  if (!Array.isArray(field)) return []
  return field.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
}

function getJiebaTokens(text: string): Set<string> {
  return new Set(tokenize(text.toLowerCase()).split(' ').filter((token) => /\p{L}/u.test(token)))
}

/** 未分类、孤立或域与专题归属冲突的文档始终保留，且不为任何域提供关键词。 */
function buildScopeIndex(catalog: ScopeCatalog) {
  const scopesById = new Map<string, {
    scopeScore: ScopeScore
    topicIds: Set<string>
    keywordSources: string[]
    documentIds: string[]
  }>()
  for (const scope of catalog.scopes) {
    scopesById.set(scope.id, {
      scopeScore: { scopeId: scope.id, scopeName: scope.name, score: 0, matchedKeywords: [] },
      topicIds: new Set(scope.topics.map((topic) => topic.id)),
      keywordSources: [scope.name, ...scope.topics.map((topic) => topic.name)],
      documentIds: [],
    })
  }
  const documentsById = new Map(catalog.documents.map((doc) => [doc.id, doc]))
  const retainedDocumentIds: string[] = []
  for (const doc of documentsById.values()) {
    const scope = doc.scopeId && scopesById.get(doc.scopeId)
    if (!scope || (doc.topicId !== null && !scope.topicIds.has(doc.topicId))) {
      retainedDocumentIds.push(doc.id)
      continue
    }
    scope.documentIds.push(doc.id)
    scope.keywordSources.push(doc.title, ...getTextList(doc.tags), ...getTextList(doc.profile?.topics))
  }

  const scoresByToken = new Map<string, ScopeScore[]>()
  const activeScopes = [...scopesById.values()].filter((scope) => scope.documentIds.length > 0)
  for (const scope of activeScopes) {
    // 每个域的词已去重，同一词反复出现只计一个域。
    for (const token of getJiebaTokens(scope.keywordSources.join(' '))) {
      const matchingScores = scoresByToken.get(token) ?? []
      matchingScores.push(scope.scopeScore)
      scoresByToken.set(token, matchingScores)
    }
  }
  return { activeScopes, scoresByToken, retainedDocumentIds, totalDocuments: documentsById.size }
}

/** 线上与离线回放共用。只有原题决定收缩门槛，改写与子题可以扩大候选域。 */
export function resolveScopeRoute(
  catalog: ScopeCatalog,
  input: { question: string; rewritten: string; subQuestions: string[] },
): ScopeRouteResult {
  if (isShortQuery(input.question)) {
    return { applied: false, reason: 'SHORT_QUERY', confidence: 0, scopeScores: [], matchedKeywords: [] }
  }
  const { activeScopes, scoresByToken, retainedDocumentIds, totalDocuments } = buildScopeIndex(catalog)
  const fullSearch: Omit<ScopeRouteResult, 'reason'> = {
    applied: false, confidence: 0, scopeScores: activeScopes.map((scope) => scope.scopeScore), matchedKeywords: [],
    totalDocuments, candidateDocuments: totalDocuments,
  }
  if (!activeScopes.length) return { ...fullSearch, reason: 'NO_CATALOG' }

  const originalTokens = getJiebaTokens(input.question)
  const queryTokens = new Set([...originalTokens, ...getJiebaTokens(input.rewritten)])
  const subQuestionTokens = input.subQuestions.length > 1 ? input.subQuestions.map(getJiebaTokens) : []
  for (const tokens of subQuestionTokens) {
    for (const token of tokens) queryTokens.add(token)
  }
  for (const token of queryTokens) {
    const matchingScores = scoresByToken.get(token)
    if (!matchingScores) continue
    const specificity = 1 / matchingScores.length
    if (originalTokens.has(token)) {
      fullSearch.matchedKeywords.push(token)
      if (token.length >= 2) fullSearch.confidence = Math.max(fullSearch.confidence, specificity)
    }
    for (const scopeScore of matchingScores) {
      scopeScore.score = Math.max(scopeScore.score, specificity)
      scopeScore.matchedKeywords.push(token)
    }
  }
  if (fullSearch.confidence < 0.5) return { ...fullSearch, reason: 'WEAK_MATCH' }
  if (subQuestionTokens.some((tokens) => ![...tokens].some((token) => scoresByToken.has(token)))) {
    return { ...fullSearch, reason: 'UNCOVERED_SUBQUERY' }
  }

  const matchedDocumentIds = activeScopes.filter((scope) => scope.scopeScore.score > 0).flatMap((scope) => scope.documentIds)
  if (!matchedDocumentIds.length) return { ...fullSearch, reason: 'NO_CANDIDATES' }
  const documentIds = matchedDocumentIds.concat(retainedDocumentIds)
  if (documentIds.length === totalDocuments) return { ...fullSearch, reason: 'NO_REDUCTION' }
  return { ...fullSearch, applied: true, reason: 'APPLIED', documentIds, candidateDocuments: documentIds.length }
}
