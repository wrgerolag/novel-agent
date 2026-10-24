/**
 * 批次 1 施工用样例作品（dev 库）。
 *
 * 目的：给 UI 开发、线索板/素材接通、以及后续视觉基线提供一份「像真书」的数据，
 * 避免每次都在空库上开发（空态看不出信息密度问题）。
 *
 * 用法：`pnpm fixtures:demo`（默认 dev 库）／`pnpm fixtures:demo -- --reset` 先清同名作品。
 *
 * 纪律：
 * - 只允许 dev 库（novel_agent），跑前脚本会后退 Confirm。
 * - 正文以 human 血统写入，不污染 AI 生成/一致性/成本的统计口径。
 * - 重复执行默认幂等：已存在同名作品则复用并跳过建章（除非 --reset）。
 */
'use strict';

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig } from '@novel/server';
import { createPgPool } from '@novel/storage';
import { createRepositories } from '@novel/storage';

import { parseTarget, resolveTargetUrl, targetDatabaseName } from './lib/db-target';

const WORK_TITLE = '灯塔守夜人';

interface ChapterSeed {
  readonly no: number;
  readonly volume: number;
  readonly title: string;
  readonly body: string;
}

const CHAPTERS: readonly ChapterSeed[] = [
  {
    no: 1,
    volume: 1,
    title: '涨潮之前',
    body: `海雾在凌晨三点漫上礁石，灯塔的光束每十二秒扫过一次海面。

沈砚把最后一箱仪器搬进塔底时，腰上的旧伤又响了。他停下来，把手撑在膝盖上喘了一会儿。这动作他做了二十年，从在远洋船上做水手起，到后来守这座塔，姿势一直没变过。

塔里的石阶很窄，只容一个人侧身。他一级一级往上挪，听见自己的脚步在螺旋里打着转，像水滴落在铁皮桶底。

顶层的值班室还是他上次离开时的样子。桌上摊着一本日志，最后一页停在三天前，字迹是他父亲的：「西南风五级，一切正常。」

一切正常。沈砚笑了一下，把这四个字看了很久。他父亲写下它的时候，离失踪还有四十一个小时。`,
  },
  {
    no: 2,
    volume: 1,
    title: '父亲的日志',
    body: `日志一共十七本，从一九九四年到今年，摞起来比他的小臂还厚。

沈砚把最上面那本抽出来，坐进藤椅里翻。他的父亲写字极慢，每一笔都压得很实，像是怕纸会跑。前十年几乎没有闲话，全是风级、云状、能见度、过往船名。

变化出现在第十二本。那里开始出现无关的记录：

「六月三日。今天有艘不明船只靠近礁区，没有编号。我打了灯，它没有回应。」

往后这样的句子越来越多，字迹却越来越轻，像是写的时候手已经不太稳了。到最后几页，纸张上有被水浸过的痕迹，一圈一圈，很淡。

沈砚用指腹摩挲那些水痕。这座塔离海面四十二米，雨水是打不进来的。`,
  },
  {
    no: 3,
    volume: 1,
    title: '补给船',
    body: `每个月的九号，补给船会来。

老周把缆绳甩上码头的时候天刚亮。他跳上岸，从驾驶舱里拖出两个泡沫箱，一边喘一边骂这鬼地方的浪。

「你爹要是还在，准得说今天不该靠。」他把箱子推给沈砚，「五级风他敢靠，六级他也敢靠，就是这个月份不行。」

沈砚蹲下来清点：淡水、罐头、柴油滤芯、两包菜种。码得整整齐齐，和他父亲在时一模一样。

「老周，」他抬头，「我爹最后一次要补给，是什么时候？」

老周点烟的手停了一下。「三月。他要的东西不多，就两样：一副新的望远镜镜片，还有——」

他想了很久，把手在裤子上蹭了蹭。

「还有一箱记号浮标。就是那种，沉下去会自动弹起来、亮一晚上的。他没说要干什么。」`,
  },
  {
    no: 4,
    volume: 1,
    title: '第四十二米',
    body: `夜里十一点，风向由东南转西北。

沈砚背着风速仪上了观测台，数值跳到每秒十四米。他记下读数，回身时看见光束边缘有一点橘色的东西，一闪即灭。

他起初以为是自己的眼睛。三十年海上生涯教会他一件事：海上最不可靠的就是眼睛。他把望远镜举起来，等下一个十二秒。

第二趟，光束再次掠过那片海面。什么都没有。

第三趟，也没有。

第四趟——他看清了。那是一截很短的桅尖，随着涌浪起伏，橘色是它顶端缠着的一圈塑料布。它离礁区不足两百米，正朝着最险的那片暗礁去。

问题是，那片海域三天前就已经封航了。`,
  },
  {
    no: 5,
    volume: 2,
    title: '打捞',
    body: `救援队第二天中午才到，风太大，直升机起不来。

沈砚在塔顶守了一整夜，每隔十二秒把光束对准那个方向。天亮时那截桅尖不见了，海面上漂着一层柴油的虹彩。

打捞持续了四天。第五天下午，潜水员从水下二十三米处捞上来一块船牌，号码被藤壶糊住了一半。

海岸警备队的年轻警官把证物袋递给沈砚看。他只看了一眼就转开了脸。

「认识？」警官问。

「不认识。」他说。

他认识。那串数字他上个月在父亲的日志里见过一次，写在第十三本的夹页里，用的是铅笔，很淡，几乎擦掉了。旁边还有一行小字：

「他们答应过会改航线。」`,
  },
  {
    no: 6,
    volume: 2,
    title: '铅笔字',
    body: `回到塔里，沈砚把十三本日志全摊在地板上。

他一瓶水一瓶水地喝，一层一层地擦那些铅笔印。铅笔字有一半被后来的圆珠笔覆盖过——是他父亲自己写的，像是刻意想把底下的东西压住。

擦到第六本时他发现了规律。那些被覆盖的记载全都指向同一件事：某家航运公司为了省六个小时航程，长期贴着礁区内侧走。而这盏灯，在这段航程里是唯一的警示。

有一段文字只剩了尾巴：

「……如果这盏灯不亮，他们就得绕。」

沈砚坐在地板上，把这句话读了很多遍。窗外，光束照常每十二秒扫一次，规律的、可靠的、从未缺席的光。

他忽然明白父亲为什么开始每晚手动记录熄灯时间了。`,
  },
  {
    no: 7,
    volume: 2,
    title: '来访者',
    body: `来访者穿一身深灰色西装，皮鞋上却沾着海泥。

他自称姓方，名片上印着一家航运咨询公司。沈砚没接那张名片，他也没坚持，只是把它放在桌角。

「沈师傅，我们了解到令尊失踪前，曾向海事部门提交过一份报告。」

「没有。」

「或许您不清楚。」

「我就是他。」沈砚说，「他写过的东西我都见过。」

方先生笑了一下，没有反驳。「那您一定也注意到，最近一次设备检修是在三年前。灯塔的备用电源，老化得厉害。」

沈砚没有说话。

「我们只是担心，」方先生站起身，走到窗前，看着那束光扫过海面，「万一哪天它不亮了，责任算谁的。」`,
  },
  {
    no: 8,
    volume: 2,
    title: '熄灯',
    body: `故障发生在夜里两点十七分。

不是突发，是缓慢的——先是一次闪烁，接着整栋塔里的照明暗了一档，最后光束彻底停住，海面沉进黑暗。

沈砚冲进机房时，柴油机组在空转，输出端子冒出一股焦味。他拆开外壳，看见老鼠咬断的两根线头，切口很整齐。

备用件有两副，放在第三个抽屉里，用油纸包着。他记得它们的位置，闭着眼都能摸到。

他把线接好，回到顶楼。两点四十一分，光束重新扫过海面。中间断了二十四分钟。

第二天他翻开父亲的日志，倒着往前找。第二十一天前的一页写着：

「今日停电十九分钟。已上报。」

上一条，第四十三天前：「停电七分钟。」

再往前：三分钟、两分钟、十一秒。

沈砚把本子合上，手指压在封面上，很久没有松开。`,
  },
  {
    no: 9,
    volume: 3,
    title: '老周的第二句话',
    body: `九号又到了。

老周这次是一个人来的，没带实习生。他把箱子搬上来后没急着走，坐在码头的水泥墩上抽烟。

「那天我说了一半。」他说。

「你的意思是？」

「你爹最后要的东西，不止那些。」老周把烟灰弹进海里，「他还问我，能不能搞到一台旧的陀螺仪。就是那种，二十年前船上拆下来的。」

「他没说用途。」

沈砚想起自己见过那东西——在塔底的储藏间里，一个盖着油布的方箱子，他从小被告知不许碰。

「他们说已经有固定航线了，」老周忽然说，声音很低，「新的航道四年前就批下来的。贴着内侧走，每趟省六个小时。」

他顿了顿。

「批航线的时候，有人在这张纸上签了字。你爹找的那条记录就是这个。代号:夜航。」`,
  },
  {
    no: 10,
    volume: 3,
    title: '夜航',
    body: `储藏间的锁是铜的，早年间就锈死了，沈砚用锤子敲了三下就开了。

油布下是一台老式陀螺仪，外壳的气密漆完好，指针却被人为固定住了——用一小截木楔卡死在一个偏角上，偏了大约七度。

旁边是父亲的手电，还有一本不属于十七本之列的工作手册，塑料封皮，边角磨白。扉页上印着内部编号：「夜航-014 航标配布测算说明」。

沈砚翻到测算表那一页。表里列着三处灯塔的位置与光程，其中两处在南线，陌生得很。而穿过它们之间的那道狭窄水道，正是被批复的新航线所横穿的区域。

他忽然明白父亲最后两年在算什么。

不是这座塔能不能撑住。

是如果这座塔熄了，东西方向上，夜里会有多少双眼睛失去参照。`,
  },
  {
    no: 11,
    volume: 3,
    title: '举报',
    body: `海事受理窗口的工作人员把材料翻了两遍，抬起头。

「沈先生，这些是复印件的复印件。」

「原件在县档案馆的库房里，我查过。」

「那我们需要档案馆出具证明。」

沈砚跑了一趟县里。库房管理员是个五十来岁的女人，听他说完，从抽屉里拿出一把钥匙，什么也没问。

她在两排铁架之间停住，抽出一个牛皮纸袋，吹掉上面的灰。

「九十年代的航道批复件，」她说，「按规定保存三十年。今年是第二十九年。」

她把袋子推过来的时候轻声补了一句：

「上个月已经有人调阅过。登记簿上有名字，你要不要看？」`,
  },
  {
    no: 12,
    volume: 3,
    title: '光束之外',
    body: `登记簿上的名字是「方」。

不是姓方的那个来访者——是另一个名字，笔画更少，写在三月十六日那一栏。那一天，正是他父亲最后一次申请补给的前两天。

沈砚把这一页拍了下来，连同档案馆的调阅流水一起，交到了海事信访窗口。这一次对方收下了，给了他一张受理单，编号 2026-0731。

走出办公楼的时候天在下雨。他没有打伞，穿过广场，一直走到能看到海的地方。

雨里的灯塔只剩一个模糊的轮廓，但光束还是准时的。十二秒一次，一次不落。

他在码头上站了很久。父亲大概从未想过要当什么英雄。他只是不肯承认，一盏亮了三十年的灯，可以因为从来没有人投诉过，就被当作本来就可以不存在。

沈砚把受理单折好，放进上衣口袋。

海雾又开始涨了。`,
  },
];

const FORESHADOWS: readonly {
  label: string;
  setChapterNo: number;
  plannedPayoffChapterNo: number | null;
  status: 'open' | 'settled' | 'abandoned';
  notes: string;
}[] = [
  { label: '父亲日志里的水痕', setChapterNo: 1, plannedPayoffChapterNo: 6, status: 'settled', notes: '雨水打不进四十二米高的值班室 → 水痕来自别处' },
  { label: '一箱记号浮标', setChapterNo: 3, plannedPayoffChapterNo: 10, status: 'open', notes: '父亲失踪前最后一次补给的可疑物品' },
  { label: '"他们答应过会改航线"', setChapterNo: 5, plannedPayoffChapterNo: 11, status: 'settled', notes: '铅笔字，回收于举报章' },
  { label: '储藏间的铜锁', setChapterNo: 5, plannedPayoffChapterNo: 10, status: 'settled', notes: '油布下的旧陀螺仪，从小不许碰' },
  { label: '陀螺仪指针被木楔卡死', setChapterNo: 10, plannedPayoffChapterNo: 12, status: 'settled', notes: '偏七度，人为' },
  { label: '登记簿上的"方"', setChapterNo: 11, plannedPayoffChapterNo: 13, status: 'open', notes: '逾期未回收：第 13 章尚未写' },
  { label: '早期设想：沈父曾在海事局任职', setChapterNo: 1, plannedPayoffChapterNo: 4, status: 'abandoned', notes: '早期设定已废弃，不要复用' },
];

const MATERIALS: readonly {
  kind: 'snippet' | 'synopsis' | 'idea' | 'excerpt';
  title: string;
  content: string;
  tags: readonly string[];
}[] = [
  { kind: 'idea', title: '结尾的一句话', content: '雨里灯塔只剩轮廓，但光束还是准时的。十二秒一次，一次不落。', tags: ['结尾', '意象'] },
  { kind: 'snippet', title: '闪回素材：远洋船上的日子', content: '水手时代的一个细节：夜班交接前，老水手会用手背试灯罩的温度，判断罩有没有裂。', tags: ['职业细节', '沈砚'] },
  { kind: 'excerpt', title: '专业人士关于灯塔电力的说明', content: '陆岛灯塔多为柴油发电+蓄电池组，鼠患咬线是常见故障源；备用电源切换通常有人工确认环节。', tags: ['考据', '电力'] },
  { kind: 'synopsis', title: '卷三调整设想', content: '把举报从"结果"改成"过程"：让受理单迟迟不下来，改用档案馆三十年保管年限作为倒计时压力。', tags: ['结构', '卷三'] },
];

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const target = parseTarget(args, 'dev');
  if (target !== 'dev') throw new Error('fixtures:demo 只允许 --target=dev');
  const reset = args.includes('--reset');

  const db = targetDatabaseName(target);
  const config = loadConfig();
  const url = resolveTargetUrl(config, target);
  const pool = createPgPool(url, 4);
  const dataDir = mkdtempSync(join(tmpdir(), 'fixtures-demo-'));
  const repos = createRepositories(pool, { dataDir });

  try {
    console.log(`目标库：${db}`);

    const existing = await pool.query<{ id: string }>(
      'SELECT id FROM works WHERE title = $1 AND deleted_at IS NULL LIMIT 1',
      [WORK_TITLE],
    );
    let workId = existing.rows[0]?.id;

    if (workId !== undefined && reset) {
      await pool.query('DELETE FROM works WHERE id = $1', [workId]);
      console.log('已删除同名旧作品（--reset）');
      workId = undefined;
    }

    if (workId === undefined) {
      const work = await repos.works.create({ title: WORK_TITLE, genre: '悬疑/文学', status: 'writing' });
      workId = work.id;
      console.log(`建作品：${WORK_TITLE} (${workId})`);
    } else {
      console.log(`复用同名作品：${workId}`);
    }

    const task = await repos.tasks.create({
      workId,
      type: 'chapter_generate',
      totalUnits: CHAPTERS.length,
      status: 'running',
    });

    let chaptersCreated = 0;
    let wordsTotal = 0;

    for (const seed of CHAPTERS) {
      const existingChapters = await pool.query<{ id: string; row_version: number }>(
        'SELECT id, row_version FROM chapters WHERE work_id = $1 AND chapter_no = $2 AND deleted_at IS NULL',
        [workId, seed.no],
      );
      if (existingChapters.rows[0] !== undefined) continue;

      const chapter = await repos.chapters.create({
        workId,
        chapterNo: seed.no,
        title: seed.title,
        volumeNo: seed.volume,
        status: 'planned',
      });
      const unitKey = `ch-${String(seed.no)}`;
      const step = await repos.tasks.addStep({ taskId: task.id, unitKey });
      await repos.tasks.startStep(task.id, unitKey);

      await repos.uow.run((tx) =>
        repos.chapters.commitChapter(tx, {
          workId,
          chapterId: chapter.id,
          expectedChapterRowVersion: chapter.rowVersion,
          body: seed.body,
          origin: 'human',
          taskId: task.id,
          unitKey: step.unitKey,
          usage: { tokensIn: 0, tokensOut: 0, costMicro: 0n },
        }),
      );
      chaptersCreated += 1;
      wordsTotal += seed.body.length;
    }

    // 作品级缓存列在 UI 列表/统计里被读取，fixture 直接落库后需重算。
    await pool.query(
      `UPDATE works
          SET word_count_cached = COALESCE((SELECT SUM(word_count) FROM chapters WHERE work_id = $1 AND deleted_at IS NULL), 0),
              chapter_count_cached = (SELECT COUNT(*) FROM chapters WHERE work_id = $1 AND deleted_at IS NULL),
              updated_at = now()
        WHERE id = $1`,
      [workId],
    );

    // ── 设定圣经（含伏笔）───────────────────────────────────────────────
    const bible = await pool.query<{ id: string }>(
      'SELECT id FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
      [workId],
    );
    if (bible.rows[0] === undefined) {
      const inserted = await pool.query<{ id: string }>(
        'INSERT INTO story_bible (work_id, version) VALUES ($1, 1) RETURNING id',
        [workId],
      );
      const bibleId = inserted.rows[0]?.id ?? '';
      await pool.query(
        `INSERT INTO bible_characters (bible_id, name, role, appearance, identity, ability, traits, speech, first_chapter_no, status, notes)
         VALUES ($1, '沈砚', '主角', '四十出头，左眉一道旧疤，手上常年有柴油味', '守塔人，前远洋水手', '能凭风向判断船是否会偏航', '寡言、固执、讲究工序', '话短，少用形容词', 1, 'active', '腰上有旧伤，\
爬塔时会停'),
                ($1, '沈父', '失踪者', '字迹极慢，一笔一压', '守塔人（前任）', '手算航标配布', '把话说得很轻', '只写事实，不写情绪', 1, 'active', '失踪四十一个小时前写下「一切正常」'),
                ($1, '老周', '补给船主', '皮肤被海风吹得发红', '补给船船主', '掌握塔上二十年的补给流水', '嘴碎但分寸极准', '爱用反问句', 3, 'active', '关键信息总说一半'),
                ($1, '方先生', '对立面', '深灰西装，皮鞋沾海泥', '航运咨询公司代表', '熟悉设备检修周期', '从不正面反驳', '笑一下才说话', 7, 'active', null)`,
        [bibleId],
      );
      await pool.query(
        `INSERT INTO bible_world_rules (bible_id, name, rule, taboo)
         VALUES ($1, '灯塔运转', '光束每十二秒扫一圈；柴油机组 + 蓄电池，备用需人工确认切换', '不得写成全自动无人值守'),
                ($1, '航道政策', '新航线四年前批复，贴礁区内侧，每趟省六小时；同类批复件保存三十年', '不得出现虚构的海事部门层级')`,
        [bibleId],
      );
      await pool.query(
        `INSERT INTO bible_timeline (bible_id, label, story_time, chapter_no, event, characters_json)
         VALUES ($1, '沈父失踪', '今年三月十八日', 1, '写下「一切正常」后四十一个小时失踪', '["沈父"]'),
                ($1, '最后一次补给', '今年三月九日', 3, '索取望远镜镜片与一箱记号浮标、旧陀螺仪', '["沈父","老周"]'),
                ($1, '沉船', '五月', 5, '无编号船只触礁，仅捞回一块船牌', '["沈砚"]'),
                ($1, '熄灯二十四分钟', '七月某夜', 8, '鼠患咬断线头，备用电源人工修复', '["沈砚"]'),
                ($1, '举报受理', '七月末', 12, '受理单编号 2026-0731', '["沈砚"]')`,
        [bibleId],
      );
      for (const f of FORESHADOWS) {
        await pool.query(
          `INSERT INTO bible_foreshadows (bible_id, label, set_chapter_no, planned_payoff_chapter_no, status, notes)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [bibleId, f.label, f.setChapterNo, f.plannedPayoffChapterNo, f.status, f.notes],
        );
      }
      console.log(`建设定圣经 v1：4 人物 / 2 规则 / 5 时间线 / ${String(FORESHADOWS.length)} 伏笔`);
    } else {
      console.log('设定圣经已存在，跳过');
    }

    // ── 素材 ────────────────────────────────────────────────────────────
    let materialsCreated = 0;
    for (const m of MATERIALS) {
      const dup = await pool.query('SELECT id FROM materials WHERE work_id = $1 AND title = $2 LIMIT 1', [workId, m.title]);
      if (dup.rows[0] !== undefined) continue;
      await pool.query(
        `INSERT INTO materials (work_id, kind, title, content, tags_json) VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [workId, m.kind, m.title, m.content, JSON.stringify(m.tags)],
      );
      materialsCreated += 1;
    }

    await repos.tasks.complete(task.id).catch(() => undefined);

    const summary = await pool.query<{ word_count_cached: number; chapter_count_cached: number }>(
      'SELECT word_count_cached, chapter_count_cached FROM works WHERE id = $1',
      [workId],
    );
    console.log(
      `完成：新增 ${String(chaptersCreated)} 章 / 约 ${String(wordsTotal)} 字（本次写入）；作品现共 ${String(summary.rows[0]?.chapter_count_cached ?? 0)} 章 / ${String(summary.rows[0]?.word_count_cached ?? 0)} 字；新增素材 ${String(materialsCreated)} 条`,
    );
    console.log(`work_id=${workId}`);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
