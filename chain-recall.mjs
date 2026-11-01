#!/usr/bin/env node
/**
 * chain-recall.mjs — 链式召回（Chain of Recall）原型
 *
 * 对应《Super-agent 设计探索》3.3 节：
 *   1. 为每个对象（这里是记忆条目）赋予唯一 ID
 *   2. 注入时只内联「紧密关联对象的 ID + 一句话摘要」
 *   3. 对象之间构成引用图，模型顺着引用一跳一跳按需召回全文
 *
 * 与现有 memory_search 的区别：
 *   memory_search = 一次 BM25，命不中就没了（单跳、平表）
 *   本原型      = 命中种子后沿图展开，每跳只给摘要，全文按需读（多跳、有图）
 *
 * 用法：
 *   node demo/make-demo-db.mjs                  # 先造一份演示记忆库
 *   node chain-recall.mjs "<query>" --db demo/demo-memory.db [--hops 2] [--seeds 2] [--breadth 4] [--compare]
 *   node chain-recall.mjs --db demo/demo-memory.db --orphans        # 查孤岛节点
 *   node chain-recall.mjs --db demo/demo-memory.db --neighbors <id前缀>
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'

// ─────────────────────────────── 参数 ───────────────────────────────
const argv = process.argv.slice(2)
const query = argv.find((a) => !a.startsWith('--')) ?? ''
const opt = {
  db: process.env.CHAIN_RECALL_DB ?? 'demo/demo-memory.db',
  hops: 2,
  seeds: 2,
  breadth: 4,
  json: argv.includes('--json'),
  compare: argv.includes('--compare'),
  neighbors: argv.includes('--neighbors') ? argv[argv.indexOf('--neighbors') + 1] : null,
  orphans: argv.includes('--orphans'),
}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  const next = argv[i + 1]
  if (a === '--db') opt.db = next
  if (a === '--hops') opt.hops = Number(next)
  if (a === '--seeds') opt.seeds = Number(next)
  if (a === '--breadth') opt.breadth = Number(next)
}

const LEVELS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules']

// ─────────────────────────────── 载入 ───────────────────────────────
function loadNodes(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const nodes = []
  for (const lv of LEVELS) {
    for (const r of db.prepare(`select * from "${lv}" where status = 'active'`).all()) {
      let kw = []
      try {
        kw = JSON.parse(r.keywords || '[]')
      } catch {
        /* keywords 坏了就跳过 */
      }
      nodes.push({
        id: r.id,
        shortId: r.id.slice(0, 12),
        level: lv,
        project: r.project ?? null,
        subcategory: r.subcategory ?? null,
        goal: r.goal ?? null,
        content: r.content,
        keywords: kw,
        importance: r.importance,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })
    }
  }
  return nodes
}

// ─────────────────────────── 文本特征 ───────────────────────────
const STOP = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '和', '与', '就', '都', '也', '把', '被',
  '要', '会', '能', '这', '那', '有', '没', '不', '一个', '一下', '可以', '什么', '怎么', '因为',
  '所以', '但是', '而且', '还是', '就是', '如果', '然后', '现在', '已经', '时候', '东西',
])

function bigrams(text) {
  const s = text.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()
  const out = new Set()
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
  return out
}

function tokenize(text) {
  const out = new Set()
  // 英文/数字实体整词保留
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_.\-/]{1,}/g)) {
    const w = m[0].toLowerCase()
    if (w.length >= 2) out.add(w)
  }
  // 中文 2-gram
  for (const g of bigrams(text)) if (!STOP.has(g)) out.add(g)
  return out
}

function entities(text) {
  const out = new Set()
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_.\-/]{2,}/g)) {
    const w = m[0].toLowerCase()
    // 环境类名词不进「连接依据」：ffmpeg / python / rtx 这类词到处都有，
    // 拿它们连边会把「同一台机器上做过的事」全焊在一起，语义上没意义。
    if (ENV_WORDS.has(w)) continue
    out.add(w)
  }
  return out
}

const ENV_WORDS = new Set([
  'ffmpeg', 'python', 'pip', 'venv', 'numpy', 'pil', 'torch', 'pandas',
  'windows', 'powershell', 'node', 'npm', 'pnpm', 'git', 'github', 'bilibili',
  'gpu', 'cpu', 'rtx', 'gb', 'mb', 'kb', 'the', 'and', 'for', 'with',
])

function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

function overlap(a, b) {
  let n = 0
  for (const x of a) if (b.has(x)) n++
  return n
}

// ─────────────────────────── 建图 ───────────────────────────
function buildGraph(nodes) {
  const feat = new Map()
  for (const n of nodes) {
    const text = `${n.content} ${n.keywords.join(' ')}`
    feat.set(n.id, {
      kw: new Set(n.keywords.map((k) => k.toLowerCase())),
      bi: bigrams(text),
      ent: entities(text),
    })
  }

  // ── IDF：把「到处都有的词」压下去，「只有一两条记忆才有的词」抬上来 ──
  // 没有这一步，一个到处都出现的领域词会让同领域记忆两两相连，图就糊了；
  // 有了它，"segment_size"、"assets/weights" 这种细节词才能把真正相关的两条拴在一起。
  const df = new Map()
  for (const n of nodes) {
    const terms = new Set([
      ...n.keywords.map((k) => k.toLowerCase()),
      ...entities(`${n.content} ${n.keywords.join(' ')}`),
    ])
    for (const t of terms) df.set(t, (df.get(t) ?? 0) + 1)
  }
  const N = nodes.length
  const idf = (t) => Math.log(1 + N / (df.get(t) ?? 1))

  const edges = []
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i]
      const b = nodes[j]
      const fa = feat.get(a.id)
      const fb = feat.get(b.id)

      // 共享词按 IDF 计分，而不是数个数
      let kwScore = 0
      const kwShared = []
      for (const t of fa.kw) {
        if (fb.kw.has(t)) {
          kwScore += idf(t)
          kwShared.push(t)
        }
      }
      let entScore = 0
      let entHit = 0
      for (const t of fa.ent) {
        if (fb.ent.has(t)) {
          entScore += idf(t)
          entHit++
        }
      }
      const biSim = jaccard(fa.bi, fb.bi)
      const kwHit = kwShared.length

      const sameProject = a.project && b.project && a.project === b.project
      const dt = Math.abs(a.createdAt - b.createdAt) / 3600000 // 小时
      const timeNear = dt < 48 ? 1 - dt / 48 : 0

      // 「同项目」「时间邻近」只做加成，不能单独成边。
      const hasSemantic = kwScore >= 1.2 || entScore >= 1.6 || biSim > 0.3
      if (!hasSemantic) continue

      let weight = kwScore * 1.0 + entScore * 0.5 + biSim * 9
      if (sameProject) weight += 0.2
      weight += timeNear * 0.1

      // 跨项目的边视为弱桥，权重略降，避免它吸走所有路径
      if (a.project && b.project && a.project !== b.project) weight *= 0.9

      if (weight < 2.0) continue

      const reasons = []
      if (kwShared.length) {
        const top = kwShared.sort((x, y) => idf(y) - idf(x)).slice(0, 2)
        reasons.push(`关键词 ${top.join(' / ')}`)
      }
      if (entScore >= 1.6) reasons.push(`实体 x${entHit}`)
      if (biSim > 0.3) reasons.push(`文本相近 ${(biSim * 100).toFixed(0)}%`)
      if (sameProject) reasons.push('同项目加成')

      edges.push({ a: a.id, b: b.id, weight, reason: reasons.join(' · ') || '弱关联' })
    }
  }

  // 只保留每个节点最相关的若干条边，避免图变得又稠又糊
  const DEGREE_CAP = 6
  const byNode = new Map()
  for (const e of edges) {
    for (const [self, other] of [
      [e.a, e.b],
      [e.b, e.a],
    ]) {
      if (!byNode.has(self)) byNode.set(self, [])
      byNode.get(self).push({ other, weight: e.weight, reason: e.reason })
    }
  }
  const adj = new Map()
  for (const [id, list] of byNode) {
    list.sort((x, y) => y.weight - x.weight)
    adj.set(id, list.slice(0, DEGREE_CAP))
  }
  return { edges, adj }
}

// ─────────────────────────── 打分 ───────────────────────────
function scoreNode(node, qFeat, qRaw) {
  let score = 0
  const qLower = qRaw.toLowerCase()

  // 关键词精确命中，权重最高
  for (const k of node.keywords) {
    const kl = k.toLowerCase()
    if (qLower.includes(kl)) score += 3.0
    else if (kl.length >= 3 && qLower.split(/[\s,，、]+/).some((t) => t && kl.includes(t) && t.length >= 2)) score += 1.2
  }

  // 内容子串
  if (node.content.toLowerCase().includes(qLower)) score += 2.0

  // bigram 相似度
  score += jaccard(bigrams(node.content + ' ' + node.keywords.join(' ')), qFeat) * 6

  // 重要性微调
  score += node.importance * 0.3

  return score
}

function summarize(node, maxLen = 76) {
  const s = node.content.replace(/\s+/g, ' ')
  return s.length <= maxLen ? s : s.slice(0, maxLen) + '…'
}

// ─────────────────────────── 链式召回 ───────────────────────────
function chainRecall(nodes, graph, qRaw) {
  const qFeat = bigrams(qRaw)
  const byId = new Map(nodes.map((n) => [n.id, n]))

  const scored = nodes
    .map((n) => ({ n, score: scoreNode(n, qFeat, qRaw) }))
    .sort((a, b) => b.score - a.score)

  const seeds = scored.slice(0, opt.seeds).filter((s) => s.score > 0.5)
  const visited = new Set(seeds.map((s) => s.n.id))
  const hops = []

  let frontier = seeds.map((s) => s.n.id)
  hops.push({
    hop: 0,
    kind: 'seed',
    items: seeds.map((s) => ({ node: s.n, edge: null, score: s.score })),
  })

  for (let h = 1; h <= opt.hops; h++) {
    const candidates = []
    for (const fromId of frontier) {
      for (const e of graph.adj.get(fromId) ?? []) {
        if (visited.has(e.other)) continue
        const node = byId.get(e.other)
        if (!node) continue
        candidates.push({ node, from: fromId, edge: e })
      }
    }
    candidates.sort((a, b) => b.edge.weight - a.edge.weight)

    const picked = []
    const seenThisHop = new Set()
    for (const c of candidates) {
      if (seenThisHop.has(c.node.id)) continue
      seenThisHop.add(c.node.id)
      visited.add(c.node.id)
      picked.push(c)
      if (picked.length >= opt.breadth) break
    }

    hops.push({ hop: h, kind: 'expand', items: picked })
    frontier = picked.map((p) => p.node.id)
    if (!frontier.length) break
  }

  return hops
}

// ─────────────────────────── 平表对照 ───────────────────────────
// 模拟现在 memory_search 的行为：一次打分，取 top-k，命中什么算什么，没有下一跳。
function flatRecall(nodes, qRaw, k) {
  const qFeat = bigrams(qRaw)
  return nodes
    .map((n) => ({ n, score: scoreNode(n, qFeat, qRaw) }))
    .filter((x) => x.score > 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
}

// ─────────────────────────── 输出 ───────────────────────────
function render(hops) {
  const lines = []
  for (const h of hops) {
    if (!h.items.length) {
      lines.push(`\n【第 ${h.hop} 跳】没有更多可展开的邻居了`)
      continue
    }
    const head = h.hop === 0 ? '【注入 · 命中（全文给出）】' : `【第 ${h.hop} 跳 · 只给 ID + 摘要，全文按需读】`
    lines.push('\n' + head)
    for (const it of h.items) {
      const n = it.node
      const tag = `${n.level}/${n.project ?? '全局'}`
      if (h.hop === 0) {
        lines.push(`  ▸ ${n.shortId}  ${tag}  ${summarize(n, 110)}`)
      } else {
        const from = it.from.slice(0, 12)
        lines.push(`  ↳ ${n.shortId}  ${tag}  ${summarize(n, 76)}`)
        lines.push(`      ↰ ${from} · ${it.edge.reason}`)
      }
    }
  }
  return lines.join('\n')
}

function renderCompare(nodes, graph, hops, qRaw) {
  const chainIds = new Set(hops.flatMap((h) => h.items.map((i) => i.node.id)))
  const flat = flatRecall(nodes, qRaw, 5)
  const flatIds = new Set(flat.map((f) => f.n.id))

  const out = []
  out.push(`query: 「${qRaw}」`)
  out.push(`图规模: ${nodes.length} 个节点 / ${graph.edges.length} 条边（每个节点保留 top-6 邻居）`)

  out.push('\n══════ A · 平表关键词召回（≈ 现在的 memory_search）══════')
  if (!flat.length) out.push('  （没命中）')
  flat.forEach((f, i) => {
    out.push(`  ${i + 1}. ${f.n.shortId}  ${f.n.level}/${f.n.project ?? '全局'}  ${summarize(f.n, 70)}`)
  })

  out.push('\n══════ B · 链式召回 ══════')
  out.push(render(hops))

  const gain = hops
    .flatMap((h) => h.items.map((i) => ({ ...i, hop: h.hop })))
    .filter((i) => !flatIds.has(i.node.id) && i.hop > 0)

  out.push('\n══════ 增量：B 捞到了、A 完全没命中的 ══════')
  if (!gain.length) out.push('  （无。说明这次 query 的关键词本身够准，链式没多捞到东西）')
  for (const g of gain) {
    out.push(`  + 第${g.hop}跳 ${g.node.shortId}  ${g.node.level}/${g.node.project ?? '全局'}  ${summarize(g.node, 66)}`)
    out.push(`          ↰ ${g.from.slice(0, 12)} · ${g.edge.reason}`)
  }

  const lostInChain = flat.filter((f) => !chainIds.has(f.n.id))
  if (lostInChain.length) {
    out.push('\n  ⚠ 平表命中、链式反而没走到的：' + lostInChain.map((f) => f.n.shortId).join(', '))
  }

  out.push(
    `\n合计：平表 ${flat.length} 条 · 链式 ${chainIds.size} 条 · 净增 ${gain.length} 条（种子 ${hops[0].items.length}）`
  )
  return out.join('\n')
}

// ─────────────────────────── main ───────────────────────────
if (!query && !opt.neighbors && !opt.orphans) {
  console.error('用法: node chain-recall.mjs "<query>" [--hops 2] [--seeds 3] [--breadth 4] [--compare] [--json]')
  console.error('      node chain-recall.mjs --neighbors <id前缀>     # 看某条记忆的邻居和连接理由')
  console.error('      node chain-recall.mjs --orphans                # 查孤岛节点和关键词异常')
  process.exit(1)
}

const nodes = loadNodes(opt.db)
const graph = buildGraph(nodes)

if (opt.neighbors) {
  const target = nodes.find((n) => n.id.startsWith(opt.neighbors) || n.shortId === opt.neighbors)
  if (!target) {
    console.error('找不到这条记忆:', opt.neighbors)
    process.exit(1)
  }
  console.log(`=== ${target.shortId}  ${target.level}/${target.project ?? '全局'}`)
  console.log(`    ${summarize(target, 150)}`)
  console.log(`    kw: ${target.keywords.join(' / ')}`)
  console.log(`\n出边（${(graph.adj.get(target.id) ?? []).length} 条）:`)
  const raw = graph.edges.filter((e) => e.a === target.id || e.b === target.id)
  raw.sort((a, b) => b.weight - a.weight)
  for (const e of raw) {
    const otherId = e.a === target.id ? e.b : e.a
    const o = nodes.find((n) => n.id === otherId)
    console.log(`  → ${o.shortId}  w=${e.weight.toFixed(2)}  ${e.reason}`)
    console.log(`      ${summarize(o, 70)}`)
  }
  process.exit(0)
}

if (opt.orphans) {
  const deg = new Map(nodes.map((n) => [n.id, 0]))
  for (const e of graph.edges) {
    deg.set(e.a, (deg.get(e.a) ?? 0) + 1)
    deg.set(e.b, (deg.get(e.b) ?? 0) + 1)
  }
  const orphans = nodes.filter((n) => (deg.get(n.id) ?? 0) === 0)
  const isolatedKw = nodes.filter((n) => {
    const k = n.keywords.filter((x) => x.trim().length >= 2)
    return k.length < 5
  })
  const tooManyKw = nodes.filter((n) => n.keywords.length > 13)

  console.log(`节点 ${nodes.length} · 边 ${graph.edges.length}`)
  console.log(`\n【孤岛】没有任何边，链式召回永远走不到（${orphans.length} 条）`)
  for (const o of orphans) {
    console.log(`  ${o.shortId}  ${o.level}/${o.project ?? '全局'}  ${summarize(o, 64)}`)
    console.log(`      kw: ${o.keywords.join(' / ')}`)
  }
  console.log(`\n【关键词太少 <5】${isolatedKw.length} 条`)
  for (const o of isolatedKw) console.log(`  ${o.shortId}  ${o.level}  kw=${o.keywords.length}  ${summarize(o, 50)}`)
  console.log(`\n【关键词太多 >13】${tooManyKw.length} 条`)
  for (const o of tooManyKw) console.log(`  ${o.shortId}  ${o.level}  kw=${o.keywords.length}  ${summarize(o, 50)}`)
  process.exit(0)
}

const hops = chainRecall(nodes, graph, query)

if (opt.json) {
  const out = hops.map((h) => ({
    hop: h.hop,
    kind: h.kind,
    items: h.items.map((it) => ({
      id: it.node.id,
      level: it.node.level,
      project: it.node.project,
      summary: summarize(it.node, 160),
      via: it.edge ? { from: it.from, reason: it.edge.reason, weight: Number(it.edge.weight.toFixed(2)) } : null,
    })),
  }))
  console.log(JSON.stringify({ query, nodes: nodes.length, edges: graph.edges.length, hops: out }, null, 2))
} else if (opt.compare) {
  console.log(renderCompare(nodes, graph, hops, query))
} else {
  console.log(`query: 「${query}」`)
  console.log(`图规模: ${nodes.length} 个节点 / ${graph.edges.length} 条候选边（每点保留 top-6）`)
  console.log(render(hops))

  const all = new Set(hops.flatMap((h) => h.items.map((i) => i.node.id)))
  console.log(`\n共召回 ${all.size} 条，其中种子 ${hops[0].items.length} 条，图扩展 ${all.size - hops[0].items.length} 条`)
}
