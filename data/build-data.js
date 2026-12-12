// build-data.js
// 讀取 data/<季>/Q_lvr_land_A.csv（中古屋買賣）與 Q_lvr_land_B.csv（預售屋），
// 清理後輸出 public/used.json、public/presale.json、public/meta.json。
// 執行：node build-data.js
// 資料夾命名範例：data/113-1/、data/113-2/ ... 每個資料夾放該季下載的檔案。

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const OUT_DIR = path.join(__dirname, 'public');
const PING = 3.3058; // 1 坪 = 3.3058 平方公尺

// ---------- 讀 CSV（支援雙引號與欄位內逗號） ----------
function parseCSV(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // 去掉 BOM
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// 第 1 列是中文欄名，第 2 列是英文欄名（略過），其餘是資料
function readTable(file) {
  const rows = parseCSV(fs.readFileSync(file, 'utf8'));
  if (rows.length < 2) return [];
  const head = rows[0];
  return rows.slice(2).filter(r => r.length > 1).map(r => {
    const o = {};
    head.forEach((h, i) => { o[h] = (r[i] || '').trim(); });
    return o;
  });
}

// ---------- 小工具 ----------
const num = s => { const n = parseFloat(s); return Number.isFinite(n) ? n : 0; };
const median = a => {
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const rocYear = s => parseInt(s.slice(0, -4), 10);          // 1150804 -> 115
const rocMonth = s => parseInt(s.slice(-4, -2), 10);        // 1150804 -> 8
const quarterOf = s => `${rocYear(s)}Q${Math.floor((rocMonth(s) - 1) / 3) + 1}`;
const typeOf = s => s.replace(/\(.*\)/, '');                // 華廈(10層含以下有電梯) -> 華廈
const toDate = s => Date.UTC(rocYear(s) + 1911, rocMonth(s) - 1, parseInt(s.slice(-2), 10));
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);

// 備註含這些字樣，視為特殊交易，不納入價格統計
const BAD_USED = /親友|特殊關係|預售屋|分件登記|未登記|增建|頂樓加蓋|政府|急買急賣|畸零|公共設施|地清|繼承|瑕疵|毛胚|陽臺外推|整修|凶宅|裝潢|農業設施|雞舍|樓店|店面/;
const BAD_PRESALE = /親友|特殊關係|裝潢|傢俱|家電|設備費|店面/;

// ---------- 讀取所有季度，依編號去重（後面的季度覆蓋前面的） ----------
const quarters = fs.readdirSync(DATA_DIR).filter(d => /^\d{3}-\d$/.test(d)).sort();
const usedRaw = new Map(), presaleRaw = new Map();
for (const q of quarters) {
  for (const r of readTable(path.join(DATA_DIR, q, 'Q_lvr_land_A.csv'))) usedRaw.set(r['編號'], r);
  for (const r of readTable(path.join(DATA_DIR, q, 'Q_lvr_land_B.csv'))) presaleRaw.set(r['編號'], r);
}

// ---------- 中古屋 ----------
const funnelUsed = { 合併去重: usedRaw.size };
let used = [...usedRaw.values()].filter(r => /^房地/.test(r['交易標的']));
funnelUsed['房地交易'] = used.length;
used = used.filter(r => !BAD_USED.test(r['備註']));
funnelUsed['排除特殊備註'] = used.length;
used = used.map(r => {
  const t = typeOf(r['建物型態']);
  const year = rocYear(r['交易年月日']);
  const done = r['建築完成年月'].length >= 5 ? parseInt(r['建築完成年月'].slice(0, -4), 10) : NaN;
  const netPrice = num(r['總價元']) - num(r['車位總價元']);
  const netArea = num(r['建物移轉總面積平方公尺']) - num(r['車位移轉總面積平方公尺']);
  return { r, t, year, age: year - done, netPrice, netArea };
}).filter(x => ['住宅大樓', '華廈', '公寓', '透天厝'].includes(x.t)
  && Number.isFinite(x.age) && x.age >= 0 && x.netPrice > 0 && x.netArea > 5);
funnelUsed['住宅型態且資料完整'] = used.length;
used.forEach(x => { x.p = x.netPrice / (x.netArea / PING); });
// 去極端高值：超過該型態中位數 3 倍
const usedMed = {};
for (const t of new Set(used.map(x => x.t))) usedMed[t] = median(used.filter(x => x.t === t).map(x => x.p));
used = used.filter(x => x.p <= usedMed[x.t] * 3);
funnelUsed['去極端值後'] = used.length;

const usedOut = used.map(x => ({
  q: quarterOf(x.r['交易年月日']), y: x.year, d: x.r['鄉鎮市區'], t: x.t,
  a: x.age, p: Math.round(x.p / 100) * 100,
}));

// ---------- 預售屋 ----------
const funnelPre = { 合併去重: presaleRaw.size };
const preAll = [...presaleRaw.values()].map(r => {
  const t = typeOf(r['建物型態']);
  const cancelled = /解約/.test(r['解約情形']);
  const netPrice = num(r['總價元']) - num(r['車位總價元']);
  const netArea = num(r['建物移轉總面積平方公尺']) - num(r['車位移轉總面積平方公尺']);
  return { r, t, cancelled, netPrice, netArea };
});
funnelPre['已解約'] = preAll.filter(x => x.cancelled).length;
let pre = preAll.filter(x => !x.cancelled && !BAD_PRESALE.test(x.r['備註']) && x.t !== '店面');
funnelPre['排除解約與特殊備註後'] = pre.length;
pre = pre.filter(x => x.netArea > 10 && x.netPrice > 0);
pre.forEach(x => { x.p = x.netPrice / (x.netArea / PING); });
const preMed = {};
for (const t of new Set(pre.map(x => x.t))) preMed[t] = median(pre.filter(x => x.t === t).map(x => x.p));
pre = pre.filter(x => x.p <= preMed[x.t] * 2.5 && x.p >= preMed[x.t] / 2.5);
funnelPre['價格有效且去極端值後'] = pre.length;

const preOut = pre.map(x => ({
  q: quarterOf(x.r['交易年月日']), y: rocYear(x.r['交易年月日']), d: x.r['鄉鎮市區'], t: x.t,
  n: x.r['建案名稱'], p: Math.round(x.p / 100) * 100, c: 0,
}));
// c:2 = 未解約但因特殊備註、店面或資料不全而不進價格統計；只用來當解約率的分母
const inPrice = new Set(pre.map(x => x.r['編號']));
for (const x of preAll.filter(x => !x.cancelled && !inPrice.has(x.r['編號']))) {
  preOut.push({
    q: quarterOf(x.r['交易年月日']), y: rocYear(x.r['交易年月日']), d: x.r['鄉鎮市區'], t: x.t,
    n: x.r['建案名稱'], c: 2,
  });
}
// c:1 = 已解約：只用於解約指標，不進價格統計
for (const x of preAll.filter(x => x.cancelled)) {
  const sign = x.r['交易年月日'], cancelDate = x.r['解約情形'].slice(0, 7);
  preOut.push({
    q: quarterOf(sign), y: rocYear(sign), d: x.r['鄉鎮市區'], t: x.t,
    n: x.r['建案名稱'], c: 1, g: daysBetween(sign, cancelDate),
  });
}

// ---------- 輸出（一行一筆，方便閱讀與版本比對） ----------
const writeLines = (file, arr) =>
  fs.writeFileSync(path.join(OUT_DIR, file), '[\n' + arr.map(o => JSON.stringify(o)).join(',\n') + '\n]\n');
fs.mkdirSync(OUT_DIR, { recursive: true });
writeLines('used.json', usedOut);
writeLines('presale.json', preOut);
fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify({
  county: '嘉義縣', quarters, 中古屋: funnelUsed, 預售屋: funnelPre,
  note: '坪單價已扣除車位；中古屋與預售屋已排除特殊備註；預售屋已解約交易不進價格統計。',
}, null, 1));

// ---------- 驗證輸出 ----------
console.log('季度資料夾:', quarters.join(', '));
console.log('中古屋漏斗:', funnelUsed);
console.log('預售屋漏斗:', funnelPre);
console.log('輸出筆數 used:', usedOut.length, ' presale(含解約):', preOut.length);
