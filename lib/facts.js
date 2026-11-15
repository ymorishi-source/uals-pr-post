// 告知の「事実」（日時・会場など）の項目定義と表示用の整形。詳細調査（research.js）と投稿文生成（ai.js）で共用する。

const FACT_FIELDS = [
  ['eventStart', '開催日（開始）', 'date'],
  ['eventEnd', '開催日（終了）', 'date'],
  ['timeText', '時間', 'text'],
  ['venue', '会場', 'text'],
  ['format', '開催形式', 'text'],
  ['deadline', '締切日', 'date'],
  ['deadlineText', '締切の対象', 'text'],
  ['theme', 'テーマ・内容', 'text'],
  ['speakers', '講師・登壇者', 'text'],
  ['fee', '参加費', 'text'],
  ['registration', '申込方法', 'text'],
];
const FIELD_LABEL = Object.fromEntries(FACT_FIELDS.map(([k, l]) => [k, l]));
const DATE_FIELDS = FACT_FIELDS.filter(f => f[2] === 'date').map(f => f[0]);
const WEEK = '日月火水木金土';

function parseISO(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1) return null; // 2月30日など
  return { y: +m[1], m: +m[2], d: +m[3], w: d.getUTCDay() };
}
function jpDate(iso, { year = true } = {}) {
  const p = parseISO(iso);
  if (!p) return iso || '';
  return `${year ? p.y + '年' : ''}${p.m}月${p.d}日（${WEEK[p.w]}）`;
}

// 日付情報欄（eventDate）の文字列を事実から組み立てる
function composeEventDate(facts) {
  const v = (k) => facts?.[k]?.value || null;
  const parts = [];
  const s = parseISO(v('eventStart')), e = parseISO(v('eventEnd'));
  if (s) {
    let t = jpDate(v('eventStart'));
    if (e && v('eventEnd') !== v('eventStart')) {
      if (e.y !== s.y) t += '〜' + jpDate(v('eventEnd'));
      else if (e.m !== s.m) t += '〜' + jpDate(v('eventEnd'), { year: false });
      else t += `〜${e.d}日（${WEEK[e.w]}）`;
    }
    // 時間が長い（プログラム全体など）場合は日付情報欄には入れない（詳細調査の欄に表示される）
    if (v('timeText') && v('timeText').length <= 24 && !/\n/.test(v('timeText'))) t += ' ' + v('timeText');
    parts.push(t);
  }
  const dt = v('deadlineText');
  if (parseISO(v('deadline'))) parts.push(`締切 ${jpDate(v('deadline'))}${dt && dt.length <= 16 ? `（${dt}）` : ''}`);
  return parts.join('／') || null;
}

// AI に渡す「確認済みの事実」ブロック
function factsForPrompt(item) {
  const f = item.details?.facts;
  if (!f) return '';
  const lines = [];
  for (const [k, label, type] of FACT_FIELDS) {
    const x = f[k];
    if (!x || !x.value) continue;
    const val = type === 'date' ? `${jpDate(x.value)}（${x.value}）` : x.value;
    lines.push(`- ${label}: ${val}${x.status === 'ok' ? '' : '　※要確認'}`);
  }
  return lines.join('\n');
}

module.exports = { FACT_FIELDS, FIELD_LABEL, DATE_FIELDS, WEEK, parseISO, jpDate, composeEventDate, factsForPrompt };
