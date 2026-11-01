#!/usr/bin/env node
/**
 * make-demo-db.mjs — 造一份演示用的记忆库
 *
 * 这是一个完全虚构的故事：一个人学手冲咖啡、养了一只叫「豆子」的橘猫、
 * 顺手记了些东西。数据里刻意安排了两条链、一个串味和一个孤岛：
 *
 *   咖啡链   C40 磨豆机 ──研磨度── 浅烘深烘 ──水温── 水温 92 度
 *            粉水比 ──粉水比── 通道效应
 *   猫  链   豆子 ──豆子/猫── 滤杯摔了 ──滤杯── 猫毛
 *   串味     「豆子」既是猫名也是咖啡豆，图会把两边连起来 —— 演示它确实会串
 *   孤岛     记账那条，关键词和谁都不重叠，--orphans 能扫出来
 *
 * 跑完会生成 demo/demo-memory.db。
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, rmSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const dbPath = join(here, 'demo-memory.db')

mkdirSync(here, { recursive: true })
if (existsSync(dbPath)) rmSync(dbPath)

const db = new DatabaseSync(dbPath)

// chain-recall 只读这七张表，字段按它实际取的来。
const LEVELS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules']
for (const lv of LEVELS) {
  db.exec(`
    CREATE TABLE "${lv}" (
      id TEXT PRIMARY KEY,
      title TEXT,
      content TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 1,
      keywords TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      hit_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      project TEXT,
      subcategory TEXT,
      goal TEXT
    )
  `)
}

const now = Date.UTC(2026, 0, 1) // 固定时间，保证每次生成结果一致
const DAY = 86400000
let seq = 0
const id = () => `demo${String(++seq).padStart(4, '0')}00000000000000000000`

const rows = [
  {
    level: 'user',
    content: '阿澈喜欢偏酸的豆子，讨厌焦苦味。喝到苦的会皱眉，但不说，只是默默加点水。',
    kw: ['偏酸', '讨厌焦苦', '口味偏好', '果酸', '浅烘', '加水稀释'],
    imp: 2,
    day: 0,
  },
  {
    level: 'user',
    content: '阿澈习惯早上六点起来冲一杯，说那是一天里唯一没人找他的二十分钟。',
    kw: ['早上六点', '习惯', '二十分钟', '手冲', '安静', '一个人'],
    imp: 2,
    day: 0,
  },
  {
    level: 'fact',
    content: '磨豆机是 C40，刻度 22 格配 V60 正好。22 格以下偏细，容易堵水。',
    kw: ['C40', '磨豆机', '刻度 22 格', 'V60', '研磨度', '堵水'],
    imp: 2,
    day: 1,
  },
  {
    level: 'lesson',
    content: '水温超过 92 度会明显发苦，88 到 90 之间最稳。烧开之后开盖晾一分半差不多。',
    kw: ['水温', '92 度', '发苦', '88-90', '温杯', '萃取温度'],
    imp: 3,
    day: 2,
  },
  {
    level: 'lesson',
    content: '浅烘的豆子要磨细一点，深烘磨粗。磨错的豆子怎么调水温都救不回来。',
    kw: ['浅烘', '深烘', '研磨度', '烘焙度', '磨细磨粗', '水温'],
    imp: 3,
    day: 3,
  },
  {
    level: 'fact',
    content: '常买的豆子是耶加雪菲，浅烘，水洗处理。一包 200 克，两周喝完。',
    kw: ['耶加雪菲', '浅烘', '水洗', '豆子', '200 克', '两周'],
    imp: 2,
    day: 4,
  },
  {
    level: 'lesson',
    content: '粉水比从 1:15 起步，觉得淡就往 1:13 调。别一上来就 1:12，浓得盖住果酸。',
    kw: ['粉水比', '1:15', '1:13', '太淡', '果酸被盖住', '浓淡调整'],
    imp: 3,
    day: 5,
  },
  {
    level: 'lesson',
    content: '注水太快会出通道效应，粉层被冲穿，喝起来又淡又涩。前段绕小圈慢慢来。',
    kw: ['通道效应', '注水太快', '冲穿粉层', '又淡又涩', '粉水比', '焖蒸'],
    imp: 3,
    day: 6,
  },
  {
    level: 'lesson',
    content: '手冲前先温杯。不温的话第一口凉得特别快，前几口的风味全丢了。',
    kw: ['温杯', '第一口', '凉得快', '水温', '预热'],
    imp: 2,
    day: 7,
  },
  {
    level: 'fact',
    content: '猫叫豆子，橘猫，三岁。最爱干的事是把桌上任何圆柱体推下去。',
    kw: ['豆子', '橘猫', '三岁', '推东西下去', '圆柱体', '猫'],
    imp: 2,
    day: 8,
  },
  {
    level: 'lesson',
    content: '豆子把滤杯从桌上推下去摔过一次，之后再没敢放在桌边。现在都收进柜子里。',
    kw: ['豆子', '滤杯', '摔了', '收进柜子', '猫闯祸', '桌边'],
    imp: 2,
    day: 9,
  },
  {
    level: 'lesson',
    content: '猫毛和咖啡器具是死对头。滤纸盒一定要盖，否则冲出来的东西上面漂一层毛。',
    kw: ['猫毛', '滤纸盒', '要盖', '漂一层毛', '滤杯', '器具保洁'],
    imp: 2,
    day: 10,
  },
  {
    level: 'project',
    content: '手冲这条线：装备齐了（C40 + V60 + 手冲壶），预算是每月两包豆子。当前卡在稳定复现同一杯味道。',
    kw: ['手冲项目', '装备齐了', '每月两包', '稳定复现', '预算', '同一种味道'],
    imp: 2,
    project: 'coffee',
    sub: 'overview',
    day: 11,
  },
  {
    level: 'topic',
    content:
      '从速溶到手冲的三个月：起因是店里的耶加雪菲太贵，去查怎么自己做；经过是买了磨豆机和滤杯，前两周冲出来全是苦的；结果是现在能稳定冲出一杯不输店里的，代价是每天早上多花二十分钟。',
    kw: ['速溶到手冲', '三个月', '耶加雪菲', '前两周全苦', '稳定出杯', '手冲'],
    imp: 3,
    project: 'coffee',
    goal: '把手冲练到能稳定复现',
    day: 12,
  },
  {
    // 孤岛：关键词和谁都不重叠
    level: 'fact',
    content: '每冲完一次就在 Notion 记一笔，包括豆子、刻度、水温和口感。',
    kw: ['Notion', '记账', '记录表', '每次冲完', '冲泡日志'],
    imp: 1,
    day: 13,
  },
]

for (const r of rows) {
  const t = now + r.day * DAY
  db.prepare(
    `INSERT INTO "${r.level}" (id, content, importance, keywords, status, created_at, updated_at, project, subcategory, goal)
     VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`
  ).run(id(), r.content, r.imp ?? 1, JSON.stringify(r.kw), t, t, r.project ?? null, r.sub ?? null, r.goal ?? null)
}

db.close()
console.log(`已生成 ${dbPath}`)
console.log(
  `共 ${rows.length} 条：` + LEVELS.filter((lv) => rows.some((r) => r.level === lv)).map((lv) => `${lv} ${rows.filter((r) => r.level === lv).length}`).join(' / ')
)
