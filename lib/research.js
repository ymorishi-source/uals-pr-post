// 詳細調査: 検知した告知 1 件ごとに、詳細ページ・関連ページ（PDF 含む）を読み込み、
// AI で日時・会場などを根拠（原文の引用）つきで抽出 → 別の AI 呼び出しで検証 → プログラムで引用・曜日を照合する。
const { db, save } = require('./db');
const fetcher = require('./fetcher');
const ai = require('./ai');
const { normalizeUrl, normalizeTitle, todayISO } = require('./text');
const { FACT_FIELDS, FIELD_LABEL, DATE_FIELDS, WEEK, parseISO, jpDate, composeEventDate } = require('./facts');

const CONCURRENCY = 3;
const MAX_TEXT_PER_SOURCE = 40000;
const MAX_TOTAL_TEXT = 140000;
const MAX_EXTRA_LINKS = 4;
const MAX_PDFS = 3;

// ---------------------------------------------------------------- 資料の収集
function sourceBlock(src) {
  const head = `【資料${src.index}】${src.label}${src.url ? ` ${src.url}` : ''}`;
  return src.kind === 'pdf' ? `${head}\n（PDF。この直後に添付）` : `${head}\n${src.text}`;
}
// Chat Completions の content 配列（PDF は file パートで添付）
function sourcesContent(sources, intro) {
  const parts = [{ type: 'text', text: intro }];
  let total = 0;
  for (const s of sources) {
    let block = sourceBlock(s);
    if (s.kind !== 'pdf') {
      const room = Math.max(2000, MAX_TOTAL_TEXT - total);
      if (block.length > room) block = block.slice(0, room) + '\n（以下省略）';
      total += block.length;
    }
    parts.push({ type: 'text', text: '\n\n' + block });
    if (s.kind === 'pdf') parts.push({ type: 'file', file: { filename: (s.title || `資料${s.index}.pdf`).replace(/[^\w.\-]/g, '_').slice(-80) || 'document.pdf', file_data: 'data:application/pdf;base64,' + s.buf.toString('base64') } });
  }
  return parts;
}

async function fetchSource(url, label, sources) {
  const nu = normalizeUrl(url);
  if (sources.some(s => s.url && normalizeUrl(s.url) === nu)) return null;
  const rec = { index: sources.length + 1, url, label };
  try {
    const doc = await fetcher.getDocument(url);
    const fu = normalizeUrl(doc.finalUrl || url);
    if (fu !== nu && sources.some(s => s.url && normalizeUrl(s.url) === fu)) return null; // 転送先が既読のページ
    if (doc.kind === 'pdf') {
      if (sources.filter(s => s.kind === 'pdf').length >= MAX_PDFS) return null;
      Object.assign(rec, { kind: 'pdf', buf: doc.buf, title: doc.title, url: doc.finalUrl || url });
    } else {
      Object.assign(rec, { kind: 'html', title: doc.title, url: doc.finalUrl || url, text: (doc.title ? `ページタイトル: ${doc.title}\n` : '') + doc.text.slice(0, MAX_TEXT_PER_SOURCE) });
    }
    sources.push(rec);
    return rec;
  } catch (e) {
    rec.error = e.message;
    return rec; // 取得失敗の記録（資料としては使わない）
  }
}

// 本文中の [URL] 形式のリンクを列挙
function linksIn(text) {
  const out = []; const re = /([^\n\[\]]{0,60})\[(https?:\/\/[^\]\s]+)\]/g; let m;
  while ((m = re.exec(text || ''))) out.push({ text: m[1].trim(), url: m[2] });
  return out;
}

// ---------------------------------------------------------------- AI 呼び出し
const LINK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['links'],
  properties: { links: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['url', 'reason'], properties: { url: { type: 'string' }, reason: { type: 'string' } } } } },
};

async function pickLinks({ item, society, sources }) {
  const candidates = [];
  const seen = new Set(sources.map(s => normalizeUrl(s.url)));
  for (const s of sources) for (const l of linksIn(s.text)) {
    const nu = normalizeUrl(l.url);
    if (seen.has(nu) || /\.(jpe?g|png|gif|svg|zip|docx?|xlsx?|pptx?|mp4|mp3)(\?|$)/i.test(l.url)) continue;
    seen.add(nu); candidates.push(l);
  }
  if (!candidates.length) return [];
  const sys = `あなたは学会の告知を調べる調査員です。ある告知について、日時・会場・締切・プログラムなどの詳細が書かれていそうなリンクを、候補の中から最大 ${MAX_EXTRA_LINKS} 件選びます。
選ぶもの: その告知そのものの開催案内・募集要項・プログラム・案内 PDF・申込ページなど。
選ばないもの: 別の行事、過去の回、トップページ、会員ログイン、SNS、一般的な学会紹介、地図サービス。
候補にない URL は書かない。該当がなければ空配列。`;
  const user = `今日の日付: ${todayISO()}
学会: ${society.name}
告知の件名: ${item.title}
現在の概要: ${item.summary || '（なし）'}

これまでに読んだ資料の冒頭:
${sources.map(s => `【資料${s.index}】${s.url || ''}\n${(s.text || '').slice(0, 3000)}`).join('\n\n')}

リンク候補（リンク文字 → URL）:
${candidates.slice(0, 150).map(c => `- ${c.text || '（文字なし）'} → ${c.url}`).join('\n')}`;
  const out = await ai.chat({ messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], schema: LINK_SCHEMA, schemaName: 'links', maxTokens: 8000, modelName: ai.researchModel(), effort: 'low' });
  const allowed = new Set(candidates.map(c => c.url));
  return (out.links || []).filter(l => allowed.has(l.url)).slice(0, MAX_EXTRA_LINKS);
}

const factProp = (desc) => ({
  type: 'object', additionalProperties: false, required: ['value', 'quote', 'source'],
  properties: {
    value: { type: ['string', 'null'], description: desc },
    quote: { type: ['string', 'null'], description: 'value の根拠となる資料中の原文をそのまま抜き出したもの（言い換え・要約禁止、40字程度まで）。value が null なら null' },
    source: { type: ['integer', 'null'], description: '引用元の資料番号' },
  },
});
const FACT_DESC = {
  eventStart: '開催日（複数日なら初日）を YYYY-MM-DD で。締切や掲載日ではなく行事そのものの日付。不明なら null',
  eventEnd: '複数日開催の最終日を YYYY-MM-DD で。1 日だけなら null',
  timeText: '開始・終了時刻（例: 13:30〜16:45）。資料の表記どおり',
  venue: '会場名（大学名・建物・教室など）。オンラインのみなら null',
  format: '開催形式（対面／オンライン（Zoom 等）／ハイブリッド）',
  deadline: '発表申込・投稿・参加申込などの締切日を YYYY-MM-DD で。複数あれば広報上もっとも重要なもの',
  deadlineText: '締切の対象（例: 発表申込、原稿提出、参加申込）',
  theme: '大会テーマ・講演題目・募集テーマなど',
  speakers: '講師・基調講演者などの氏名（所属）',
  fee: '参加費（会員・非会員の区別など）',
  registration: '申込方法・申込先（事前申込の要否など）',
};
const DETAIL_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['isAnnouncement', 'title', 'category', 'timing', 'facts', 'detailUrl', 'summary', 'importance', 'uncertainties'],
  properties: {
    isAnnouncement: { type: 'boolean', description: '連合として広報する価値のある告知か（開催報告・会員限定の事務連絡・お礼などは false）' },
    title: { type: 'string', description: '告知の見出し（学会名は含めない、40字以内）' },
    category: { type: 'string', enum: ai.CATEGORIES },
    timing: { type: 'string', enum: ['upcoming', 'ongoing', 'past', 'unknown'], description: '今日の日付から見て、開催・締切が今後か（upcoming）、募集中など進行中か（ongoing）、すでに終わったか（past）' },
    facts: { type: 'object', additionalProperties: false, required: FACT_FIELDS.map(f => f[0]), properties: Object.fromEntries(FACT_FIELDS.map(([k]) => [k, factProp(FACT_DESC[k])])) },
    detailUrl: { type: ['string', 'null'], description: 'この告知の詳細ページとしてもっともふさわしい URL（資料の URL か本文中の [URL]）' },
    summary: { type: 'string', description: '日本語 2〜3 文。日時・会場（オンライン含む）・テーマ・締切など、資料で確認できた事実だけで書く' },
    importance: { type: 'integer', description: '広報価値 1(低)〜3(高)。大会・公開講演・CFP は 3' },
    uncertainties: { type: 'array', items: { type: 'string' }, description: '資料の記述が曖昧・矛盾している点、年が書かれていない日付、複数の候補がある点など' },
  },
};

const SYSTEM_DETAIL = `あなたは「言語系学会連合」（UALS）の広報編集委員を補助する、慎重な調査員です。
加盟学会の告知 1 件について、集めた資料（告知の元テキスト、詳細ページ、関連ページ・PDF）を精読し、X で告知するために必要な事実を正確に抽出します。

厳守事項:
- 資料に書かれていることだけを書く。推測・一般常識で補わない。見つからない項目は value も quote も null。
- すべての value に、その根拠となる原文を quote として資料からそのまま抜き出す（表記を変えない）。quote には日付なら月日や曜日が含まれる部分を選ぶ。
- 対象の告知を取り違えない。ページに複数の行事（前回の大会、別の研究会、過去の記事など）が並んでいる場合、件名の告知に該当する部分だけを使う。
- 開催日と締切日・掲載日・更新日を混同しない。
- 年が書かれていない日付は、今日の日付と資料の文脈（年度、曜日）から年を決め、uncertainties にその旨を書く。曜日が書かれていれば、その曜日と一致する年を選ぶ。
- 資料どうしで食い違う場合は、より詳しく新しい資料（詳細ページ・案内 PDF）を優先し、uncertainties に食い違いを書く。
- 日付は YYYY-MM-DD 形式。`;

const VERIFY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['checks', 'overall'],
  properties: {
    checks: {
      type: 'array', items: {
        type: 'object', additionalProperties: false, required: ['field', 'verdict', 'correctedValue', 'quote', 'source', 'comment'],
        properties: {
          field: { type: 'string', enum: FACT_FIELDS.map(f => f[0]) },
          verdict: { type: 'string', enum: ['ok', 'wrong', 'unsupported', 'missing'], description: 'ok=資料と一致、wrong=資料と食い違う（正しい値がある）、unsupported=資料に根拠が見当たらない、missing=抽出では null だが資料に書かれている' },
          correctedValue: { type: ['string', 'null'], description: 'wrong / missing のときの正しい値（日付は YYYY-MM-DD）' },
          quote: { type: ['string', 'null'], description: '判断の根拠となる資料の原文（そのまま）' },
          source: { type: ['integer', 'null'] },
          comment: { type: 'string' },
        },
      },
    },
    overall: { type: 'string', description: '全体の所見（1〜2 文）' },
  },
};
const SYSTEM_VERIFY = `あなたは学会告知の事実確認（ファクトチェック）担当です。別の担当者が資料から抽出した項目を、資料と 1 つずつ突き合わせて検証します。
- 値が null でない項目はすべて確認し、checks に入れる。値が null の項目は、資料に書かれている場合だけ missing として入れる。
- 特に、開催日と締切日の取り違え、別の行事（前回大会など）の日付・会場との取り違え、年の誤り（曜日と合うか）、時刻の誤りに注意する。
- 判断は資料の記述だけに基づく。根拠の原文を quote にそのまま書く。
- 日付は YYYY-MM-DD 形式。`;

function factsJson(facts) {
  return JSON.stringify(Object.fromEntries(FACT_FIELDS.map(([k]) => [k, { value: facts[k]?.value ?? null, quote: facts[k]?.quote ?? null, source: facts[k]?.source ?? null }])), null, 1);
}

// ---------------------------------------------------------------- プログラムによる照合
function norm(s) {
  return (s || '').normalize('NFKC').toLowerCase()
    .replace(/[〜～~]/g, '~').replace(/[‐‑–—―−]/g, '-')
    .replace(/[\s:：・,，、。.．()（）［］\[\]「」『』【】<>〈〉《》"'“”‘’]/g, '');
}
function quoteFound(quote, src) {
  if (!quote || !src) return false;
  if (src.kind === 'pdf') return null; // PDF は本文を持たないので AI の検証に任せる
  const t = src._norm || (src._norm = norm(src.text));
  // 「…」「...」で途中を省いた引用は、各部分がそれぞれ資料にあれば可とする
  const chunks = quote.split(/\.{3,}|…+|‥+|／/).map(norm).filter(c => c.length >= 2);
  if (chunks.length > 1) return chunks.every(c => t.includes(c) || (c.length >= 24 && (t.includes(c.slice(0, Math.ceil(c.length / 2))) || t.includes(c.slice(Math.floor(c.length / 2))))));
  const q = norm(quote);
  if (q.length < 2) return false;
  if (t.includes(q)) return true;
  // 長い引用は前半・後半のどちらかが一致すれば可とする（省略記号などによる揺れ）
  if (q.length >= 24) return t.includes(q.slice(0, Math.ceil(q.length / 2))) || t.includes(q.slice(Math.floor(q.length / 2)));
  return false;
}
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
function dateInText(iso, text, { dayOnly = false } = {}) {
  const p = parseISO(iso); if (!p || !text) return false;
  const t = (text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const mm = String(p.m).padStart(2, '0'), dd = String(p.d).padStart(2, '0');
  const pats = [`${p.m}月${p.d}日`, `${mm}月${dd}日`, `${p.m}/${p.d}`, `${mm}/${dd}`, `${p.y}-${mm}-${dd}`, `${p.y}.${p.m}.${p.d}`, `${p.y}.${mm}.${dd}`, `${p.y}/${p.m}/${p.d}`,
    `${MONTHS[p.m - 1]}${p.d}`, `${p.d}${MONTHS[p.m - 1]}`, `${MONTHS[p.m - 1].slice(0, 3)}${p.d}`, `${p.d}${MONTHS[p.m - 1].slice(0, 3)}`, `${MONTHS[p.m - 1].slice(0, 3)}.${p.d}`];
  if (pats.some(x => t.includes(x))) return true;
  if (dayOnly) return new RegExp(`(^|[^0-9])${p.d}日`).test(t);
  return false;
}
// 資料中の「M月D日（曜）」と、抽出した年での実際の曜日が合うか
function weekdayIssues(iso, text) {
  const p = parseISO(iso); if (!p || !text) return [];
  const issues = [];
  const t = text.normalize('NFKC');
  const re = /(?:(\d{4})\s*[年./]\s*)?(\d{1,2})\s*[月./]\s*(\d{1,2})\s*日?\s*[(（]\s*([日月火水木金土])(?:曜日?)?\s*[)）]?/g; let m;
  while ((m = re.exec(t))) {
    if (+m[2] !== p.m || +m[3] !== p.d) continue;
    if (m[1] && +m[1] !== p.y) continue;
    if (WEEK[p.w] !== m[4]) issues.push(`資料では「${m[0].trim()}」ですが、${p.y}年${p.m}月${p.d}日は${WEEK[p.w]}曜日です（年の推定違いか資料の誤記の可能性）`);
  }
  return issues;
}

function checkFacts(facts, sources, { timing, isAnnouncement }) {
  const warnings = [];
  const byIndex = Object.fromEntries(sources.map(s => [s.index, s]));
  const allText = sources.filter(s => s.kind !== 'pdf').map(s => s.text).join('\n');
  for (const [k, label, type] of FACT_FIELDS) {
    const f = facts[k];
    if (!f || !f.value) continue;
    const src = byIndex[f.source];
    const found = quoteFound(f.quote, src) ?? (f.quote ? null : false);
    // 引用が見つからなければ、ほかの資料も探す（資料番号の付け違い対策）
    let foundAny = found;
    if (found === false && f.quote) {
      const alt = sources.find(s => quoteFound(f.quote, s) === true);
      if (alt) { f.source = alt.index; foundAny = true; }
    }
    f.quoteFound = foundAny;
    if (type === 'date') {
      if (!parseISO(f.value)) { warnings.push({ field: k, level: 'warn', message: `${label}「${f.value}」は日付として解釈できません` }); f.status = 'warn'; continue; }
      const inQuote = dateInText(f.value, f.quote, { dayOnly: k === 'eventEnd' });
      const inSources = dateInText(f.value, allText, { dayOnly: k === 'eventEnd' });
      if (!inQuote && !inSources && !sources.some(s => s.kind === 'pdf')) warnings.push({ field: k, level: 'warn', message: `${label} ${jpDate(f.value)} に当たる日付が資料のどこにも見つかりません` });
      for (const msg of weekdayIssues(f.value, (f.quote || '') + '\n' + allText)) warnings.push({ field: k, level: 'warn', message: `${label}: ${msg}` });
    }
    if (foundAny === false) warnings.push({ field: k, level: 'warn', message: `${label}の根拠（引用）が資料中に見つかりません${f.quote ? `：「${f.quote.slice(0, 40)}」` : ''}` });
  }
  // 整合性
  const v = (k) => facts[k]?.value;
  if (parseISO(v('eventStart')) && parseISO(v('eventEnd')) && v('eventEnd') < v('eventStart')) warnings.push({ field: 'eventEnd', level: 'warn', message: '終了日が開始日より前になっています' });
  const today = todayISO();
  const lastDay = v('eventEnd') || v('eventStart');
  if (parseISO(lastDay) && lastDay < today) warnings.push({ field: null, level: 'warn', message: `開催日（${jpDate(lastDay)}）はすでに過ぎています` });
  else if (!lastDay && parseISO(v('deadline')) && v('deadline') < today) warnings.push({ field: null, level: 'warn', message: `締切（${jpDate(v('deadline'))}）はすでに過ぎています` });
  if (timing === 'past' && !warnings.some(w => /過ぎて/.test(w.message))) warnings.push({ field: null, level: 'warn', message: 'AI は終了済みの告知と判断しました' });
  if (isAnnouncement === false) warnings.push({ field: null, level: 'warn', message: 'AI は広報対象の告知ではない（開催報告・事務連絡など）可能性があると判断しました' });
  for (const [k] of FACT_FIELDS) {
    const f = facts[k]; if (!f || !f.value) continue;
    const bad = warnings.some(w => w.field === k && w.level === 'warn');
    f.status = bad ? 'warn' : (f.verdict === 'ok' && f.quoteFound !== false ? 'ok' : (f.quoteFound === true && f.verdict !== 'unsupported' ? 'ok' : 'warn'));
  }
  return warnings;
}

// ---------------------------------------------------------------- 1 件の調査
async function researchItem(item, society) {
  const log = [];
  const sources = [];
  // 資料 1: 検知時の元テキスト（差分とその前後・RSS 本文）
  // AI が作った件名・概要は根拠にしない（RSS の件名は原文なので含める）
  const seed = [item.source === 'rss' && item.title ? `記事タイトル: ${item.title}` : '', item.raw || ''].filter(Boolean).join('\n');
  if (seed.trim()) sources.push({ index: 1, kind: 'seed', label: item.source === 'rss' ? 'RSS の記事本文' : '検知時の元テキスト（＋が追加行）', url: null, text: seed.slice(0, MAX_TEXT_PER_SOURCE) });
  // 資料 2: 詳細ページ（URL があれば）
  const failed = [];
  if (item.url) {
    const r = await fetchSource(item.url, normalizeUrl(item.url) === normalizeUrl(society.url) ? '学会トップページ' : '詳細ページ', sources);
    if (r?.error) failed.push(r);
  } else {
    const r = await fetchSource(society.url, '学会トップページ', sources);
    if (r?.error) failed.push(r);
  }
  // 関連リンク（案内ページ・PDF）を AI が選んで追加取得
  let picked = [];
  try { picked = await pickLinks({ item, society, sources }); } catch (e) { log.push(`関連リンクの選定に失敗: ${e.message}`); }
  for (const l of picked) {
    const r = await fetchSource(l.url, `関連ページ（${l.reason.slice(0, 40)}）`, sources);
    if (r?.error) failed.push(r);
  }

  // 抽出
  const intro = `今日の日付: ${todayISO()}
学会名: ${society.name}${society.short ? `（${society.short}）` : ''}
学会サイト: ${society.url}
調査対象の告知の件名: ${item.title}
検知時の分類: ${item.category || '不明'}
検知時の URL: ${item.url || '（なし）'}

以下が集めた資料です。件名の告知について、指定の項目を抽出してください。`;
  let detail;
  const extractMsgs = (withPdf) => [{ role: 'system', content: SYSTEM_DETAIL }, { role: 'user', content: sourcesContent(withPdf ? sources : sources.filter(s => s.kind !== 'pdf'), intro) }];
  let pdfOk = true;
  try {
    detail = await ai.chat({ messages: extractMsgs(true), schema: DETAIL_SCHEMA, schemaName: 'announcement_detail', maxTokens: 24000, modelName: ai.researchModel(), effort: ai.researchEffort() });
  } catch (e) {
    if (!sources.some(s => s.kind === 'pdf')) throw e;
    // PDF 添付に対応しないモデルなどの場合は PDF を外して再試行
    pdfOk = false; log.push(`PDF を添付した抽出に失敗したため PDF なしで再実行: ${e.message.slice(0, 120)}`);
    detail = await ai.chat({ messages: extractMsgs(false), schema: DETAIL_SCHEMA, schemaName: 'announcement_detail', maxTokens: 24000, modelName: ai.researchModel(), effort: ai.researchEffort() });
  }
  const usedSources = pdfOk ? sources : sources.filter(s => s.kind !== 'pdf');
  const facts = {};
  for (const [k] of FACT_FIELDS) {
    const f = detail.facts?.[k] || {};
    facts[k] = { value: (f.value || '').trim() || null, quote: f.quote || null, source: f.source ?? null };
  }

  // 検証（別の呼び出しで突き合わせ）
  let verifyOverall = '';
  const corrections = [];
  const suggestions = [];
  try {
    const vIntro = `今日の日付: ${todayISO()}
学会名: ${society.name}
告知の件名: ${detail.title || item.title}

【抽出結果】
${factsJson(facts)}

以下の資料と突き合わせて、抽出結果を検証してください。`;
    const ver = await ai.chat({ messages: [{ role: 'system', content: SYSTEM_VERIFY }, { role: 'user', content: sourcesContent(usedSources, vIntro) }], schema: VERIFY_SCHEMA, schemaName: 'verification', maxTokens: 24000, modelName: ai.researchModel(), effort: ai.researchEffort() });
    verifyOverall = ver.overall || '';
    const byIndex = Object.fromEntries(usedSources.map(s => [s.index, s]));
    for (const c of ver.checks || []) {
      const f = facts[c.field]; if (!f) continue;
      f.verdict = c.verdict; f.verifyComment = c.comment || '';
      if (c.verdict === 'missing') {
        // 抽出で空だった項目を検証側が補う提案は項目の取り違えが起きやすいので、
        // 値が引用にそのまま含まれ、引用が資料に実在し、項目の性質にも合う場合だけ採用する。それ以外は補足に回す
        if (!c.correctedValue) continue;
        const src = byIndex[c.source];
        const isDate = DATE_FIELDS.includes(c.field);
        const fits = c.field === 'format' ? /オンライン|対面|ハイブリッド|現地|zoom|online|hybrid|in[- ]person/i.test(c.correctedValue)
          : c.field === 'eventEnd' ? false
          : isDate ? (parseISO(c.correctedValue) && dateInText(c.correctedValue, c.quote))
          : norm(c.quote).includes(norm(c.correctedValue));
        if (fits && quoteFound(c.quote, src) === true) {
          corrections.push({ field: c.field, from: null, to: c.correctedValue, comment: c.comment });
          Object.assign(f, { value: c.correctedValue, quote: c.quote, source: c.source, verdict: 'corrected' });
        } else suggestions.push({ field: c.field, value: c.correctedValue, quote: c.quote, comment: c.comment });
        continue;
      }
      if (c.verdict === 'wrong' && c.correctedValue) {
        // 修正は、根拠の引用が資料中に実在するとき（PDF は AI を信頼）だけ採用する
        const src = byIndex[c.source];
        const ok = quoteFound(c.quote, src);
        const dateOk = !DATE_FIELDS.includes(c.field) || parseISO(c.correctedValue);
        if (ok !== false && dateOk) {
          corrections.push({ field: c.field, from: f.value, to: c.correctedValue, comment: c.comment });
          Object.assign(f, { value: c.correctedValue, quote: c.quote, source: c.source, verdict: 'corrected' });
        } else {
          f.verdict = 'disputed';
        }
      }
    }
  } catch (e) { log.push(`検証に失敗: ${e.message.slice(0, 160)}`); }

  if (facts.eventEnd.value && facts.eventEnd.value === facts.eventStart.value) facts.eventEnd = { value: null, quote: null, source: null };
  const warnings = checkFacts(facts, usedSources, { timing: detail.timing, isAnnouncement: detail.isAnnouncement });
  for (const [k] of FACT_FIELDS) {
    const f = facts[k];
    if (f.verdict === 'unsupported') warnings.push({ field: k, level: 'warn', message: `検証担当の AI は「${FIELD_LABEL[k]}」の根拠を資料に見つけられませんでした${f.verifyComment ? `：${f.verifyComment}` : ''}` });
    if (f.verdict === 'disputed') warnings.push({ field: k, level: 'warn', message: `抽出と検証で「${FIELD_LABEL[k]}」の判断が分かれました${f.verifyComment ? `：${f.verifyComment}` : ''}` });
    if (f.value && (f.verdict === 'unsupported' || f.verdict === 'disputed')) f.status = 'warn';
  }
  for (const c of corrections) warnings.push({ field: c.field, level: 'info', message: `検証で「${FIELD_LABEL[c.field]}」を${c.from ? '修正' : '補完'}: ${c.from || '（なし）'} → ${c.to}${c.comment ? `（${c.comment}）` : ''}` });
  for (const g of suggestions) warnings.push({ field: null, level: 'info', message: `検証担当の指摘（未反映）: 「${FIELD_LABEL[g.field]}」は ${g.value} の可能性${g.quote ? `（根拠「${g.quote.slice(0, 60)}」）` : ''}` });
  for (const u of detail.uncertainties || []) warnings.push({ field: null, level: 'info', message: u });
  for (const f of failed) warnings.push({ field: null, level: 'info', message: `資料を取得できませんでした: ${f.url}（${f.error}）` });
  for (const l of log) warnings.push({ field: null, level: 'info', message: l });

  // detailUrl は資料の URL か本文中のリンクに限る
  const knownUrls = new Set([...usedSources.map(s => s.url).filter(Boolean), ...usedSources.flatMap(s => linksIn(s.text).map(l => l.url))]);
  const detailUrl = detail.detailUrl && knownUrls.has(detail.detailUrl) ? detail.detailUrl : null;

  return {
    detail: { ...detail, detailUrl },
    facts, warnings, verifyOverall,
    sources: sources.map(s => ({ index: s.index, label: s.label, url: s.url, kind: s.kind, chars: s.text?.length || s.buf?.length || 0 }))
      .concat(failed.map(f => ({ index: null, label: f.label, url: f.url, kind: 'error', error: f.error }))),
  };
}

// ---------------------------------------------------------------- 結果の反映
const STATUS_LABEL = { new: '新着', accepted: '採用', drafted: '投稿案あり', posted: '投稿済み', rejected: '見送り' };
// 同じ学会の、この項目より前からある同じ告知（詳細ページの URL か件名が一致、半年以内）
function findEarlierSame(item, society) {
  const nu = normalizeUrl(item.url), nt = normalizeTitle(item.title);
  const top = normalizeUrl(society.url);
  const cutoff = Date.now() - 180 * 86400000;
  return db.items.find(it => it.id !== item.id && it.societyId === item.societyId &&
    new Date(it.foundAt).getTime() > cutoff && it.foundAt <= item.foundAt &&
    ((nu && nu !== top && normalizeUrl(it.url) === nu) || (nt.length > 6 && normalizeTitle(it.title) === nt)));
}
function applyResult(item, society, r, { startedAt }) {
  const edited = item.updatedAt && startedAt && item.updatedAt > startedAt;
  const warnCount = r.warnings.filter(w => w.level === 'warn').length;
  item.details = {
    facts: r.facts, timing: r.detail.timing, isAnnouncement: r.detail.isAnnouncement,
    sources: r.sources, warnings: r.warnings, verifyOverall: r.verifyOverall,
    model: ai.researchModel(), at: new Date().toISOString(),
  };
  if (!edited) {
    const eventDate = composeEventDate(r.facts);
    if (eventDate) item.eventDate = eventDate;
    else if (item.eventDate && !r.facts.eventStart?.value) item.eventDate = null; // 根拠のない日付は残さない
    if (r.detail.summary) item.summary = r.detail.summary;
    if (r.detail.category) item.category = r.detail.category;
    if (r.detail.importance) item.importance = r.detail.importance;
    const wasRaw = /^ページ更新を検知/.test(item.title); // AI 抽出に失敗して差分をそのまま記録した項目
    if (r.detail.title && (wasRaw || item.source === 'manual')) item.title = r.detail.title.slice(0, 200);
    const isTop = !item.url || normalizeUrl(item.url) === normalizeUrl(society.url);
    if (r.detail.detailUrl && isTop) item.url = r.detail.detailUrl;
    // 調査で件名・URL が分かった結果、すでにある告知と同じものだったら見送りにする（ふつうの抽出なら登録前に除かれる重複）
    if (wasRaw && item.status === 'new') {
      const dup = findEarlierSame(item, society);
      if (dup) {
        item.status = 'rejected'; item.updatedAt = new Date().toISOString();
        const memo = `すでにある告知「${dup.title}」（${(dup.foundAt || '').slice(0, 10)} 検知、${STATUS_LABEL[dup.status] || dup.status}）と同じ内容のため、自動で見送りにしました`;
        item.notes = item.notes ? `${item.notes}\n${memo}` : memo;
      }
    }
  }
  item.research = {
    status: 'done', at: item.details.at, warnCount,
    note: edited ? '調査中に手動で編集されたため、件名・概要・日付情報は上書きしていません（調査結果は下に表示）' : '',
  };
}

// ---------------------------------------------------------------- キュー
const queue = [];
const waiters = new Map();
let active = 0;

function isBusy(it) { return it && it.research && (it.research.status === 'pending' || it.research.status === 'running'); }

function enqueue(itemId) {
  const it = db.items.find(x => x.id === itemId);
  if (!it || !ai.available()) return false;
  it.research = { ...(it.research || {}), status: 'pending', queuedAt: new Date().toISOString(), error: '' };
  save();
  if (!queue.includes(itemId)) queue.push(itemId);
  pump();
  return true;
}
function pump() {
  while (active < CONCURRENCY && queue.length) {
    const id = queue.shift();
    active++;
    runOne(id).finally(() => { active--; (waiters.get(id) || []).forEach(f => f()); waiters.delete(id); pump(); });
  }
}
async function runOne(id) {
  const it = db.items.find(x => x.id === id);
  if (!it) return;
  const society = db.societies.find(s => s.id === it.societyId);
  if (!society) { it.research = { status: 'error', error: '学会が見つかりません' }; save(); return; }
  const startedAt = new Date().toISOString();
  it.research = { ...(it.research || {}), status: 'running', startedAt };
  save();
  try {
    const r = await researchItem(it, society);
    const cur = db.items.find(x => x.id === id); // 調査中に削除された場合
    if (cur) applyResult(cur, society, r, { startedAt });
  } catch (e) {
    const cur = db.items.find(x => x.id === id);
    if (cur) cur.research = { status: 'error', error: e.message, at: new Date().toISOString() };
    console.error(`詳細調査に失敗 (${society.name} / ${it.title}):`, e.message);
  }
  save();
}
function waitFor(ids) {
  return Promise.all(ids.map(id => new Promise(resolve => {
    const it = db.items.find(x => x.id === id);
    if (!isBusy(it) && !queue.includes(id)) return resolve();
    if (!waiters.has(id)) waiters.set(id, []);
    waiters.get(id).push(resolve);
  })));
}
function stats() { return { queued: queue.length, active }; }

// 起動時: 前回の停止で中断された調査を再開
function resumePending() {
  for (const it of db.items) if (isBusy(it)) enqueue(it.id);
}

// 投稿文に、調査で確認できなかった日付が入っていないかを点検
function checkDraft(item, text) {
  const facts = item.details?.facts;
  if (!facts || !text) return [];
  const known = DATE_FIELDS.map(k => facts[k]?.value).filter(v => parseISO(v));
  const s = parseISO(facts.eventStart?.value), e = parseISO(facts.eventEnd?.value);
  const warnings = [];
  const re = /(\d{1,2})月(\d{1,2})日(?:\s*[（(]([日月火水木金土])[)）])?/g; let m;
  const t = text.normalize('NFKC');
  while ((m = re.exec(t))) {
    const mo = +m[1], d = +m[2];
    const hit = known.find(v => { const p = parseISO(v); return p.m === mo && p.d === d; });
    const inRange = s && e && (() => { const x = Date.UTC(s.y, mo - 1, d); return x >= Date.UTC(s.y, s.m - 1, s.d) && x <= Date.UTC(e.y, e.m - 1, e.d); })();
    if (!hit && !inRange) warnings.push(`投稿文の「${m[0]}」は詳細調査で確認した日付にありません`);
    else if (hit && m[3] && WEEK[parseISO(hit).w] !== m[3]) warnings.push(`投稿文の「${m[0]}」の曜日が違います（正しくは${WEEK[parseISO(hit).w]}曜日）`);
  }
  // 範囲内の 2 日目以降（「〜7日（日）」など）の表記は月が省略されるので、ここでは扱わない
  return [...new Set(warnings)];
}

module.exports = { enqueue, waitFor, stats, resumePending, isBusy, researchItem, checkDraft, _test: { quoteFound, dateInText, weekdayIssues, norm, applyResult } };
