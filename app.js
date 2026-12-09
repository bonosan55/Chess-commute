import { Chess } from './chess.js';

const $ = id => document.getElementById(id);
const GLYPH = { p:'♟', n:'♞', b:'♝', r:'♜', q:'♛', k:'♚' };
const store = {
  get(k, d){ try{ const v = localStorage.getItem(k); return v===null? d : JSON.parse(v);}catch{return d;} },
  set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch{} }
};

let game = new Chess();
let myColor = 'w';          // 自分の色
let flipped = false;
let selected = null;
let lastMove = null;
let thinking = false;
let over = false;
let engineReady = false;
let worker;
let waiter = null;          // 'bestmove' 待ち
let eloMin = 1320, eloMax = 3190;
let rv = null, rvHist = [], rvFens = [];   // 検討モード（null=通常）
let dismissible = false;

const S = {
  elo: store.get('elo', 1500),
  auto: store.get('auto', false),
  rate: store.get('rate', 1400),   // 自分の推定レート
  games: store.get('games', 0),
  hint: store.get('hint', true),
  mt: store.get('mt', 800),
  hist: store.get('hist', []),
};

/* ---------- Engine ---------- */
function startEngine(){
  worker = new Worker('sf.js');
  worker.onmessage = ev => {
    const line = typeof ev.data === 'string' ? ev.data : '';
    if (line.startsWith('option name UCI_Elo')) {
      const mn = line.match(/min (\d+)/), mx = line.match(/max (\d+)/);
      if (mn && mx) { eloMin = +mn[1]; eloMax = +mx[1]; }
    } else if (line === 'uciok') {
      applyEloRange();
      send('isready');
    } else if (line === 'readyok' && !engineReady) {
      engineReady = true;
      $('status').textContent = 'オフライン対応 ✓';
      restoreOrNew();
    } else if (line.startsWith('bestmove') && waiter) {
      const m = line.split(' ')[1];
      const w = waiter; waiter = null; w(m);
    }
  };
  worker.onerror = () => { $('status').textContent = 'エンジン起動に失敗しました'; };
  send('uci');
}
const send = c => worker.postMessage(c);

function applyEloRange(){
  const el = $('elo');
  el.min = eloMin; el.max = eloMax;
  S.elo = Math.min(eloMax, Math.max(eloMin, S.elo));
  el.value = S.elo;
  $('elomin').textContent = eloMin; $('elomax').textContent = eloMax;
  showElo();
}

function engineMove(){
  return new Promise(resolve => {
    waiter = resolve;
    send('setoption name UCI_LimitStrength value true');
    send('setoption name UCI_Elo value ' + S.elo);
    send('position fen ' + game.fen());
    send('go movetime ' + S.mt);
  });
}

/* ---------- Rendering ---------- */
function sqName(file, rank){ return 'abcdefgh'[file] + (rank + 1); }

function render(){
  const b = $('board'); b.innerHTML = '';
  const G = rv === null ? game : new Chess(rvFens[rv]);
  const LM = rv === null ? lastMove : (rv > 0 ? rvHist[rv-1] : null);
  const board = G.board();
  const targets = new Map();
  if (selected && rv === null) for (const m of game.moves({ square: selected, verbose: true })) targets.set(m.to, m);
  let kingSq = null;
  if (G.inCheck()) {
    for (let r=0;r<8;r++) for (let f=0;f<8;f++){ const p=board[r][f]; if (p && p.type==='k' && p.color===G.turn()) kingSq = p.square; }
  }
  for (let i=0;i<64;i++){
    const row = Math.floor(i/8), col = i%8;
    const f = flipped ? 7-col : col;
    const r = flipped ? row : 7-row;
    const name = sqName(f, r);
    const p = board[7-r][f];
    const d = document.createElement('div');
    d.className = 'sq ' + ((f + r) % 2 === 0 ? 'd' : 'l');
    d.dataset.sq = name;
    if ((S.hint || rv !== null) && LM && (LM.from===name || LM.to===name)) d.classList.add('last');
    if (selected === name) d.classList.add('sel');
    if (kingSq === name) d.classList.add('chk');
    if (targets.has(name)) { d.classList.add('tgt'); if (p) d.classList.add('cap'); }
    if (p) {
      const s = document.createElement('span');
      s.className = p.color; s.textContent = GLYPH[p.type];
      d.appendChild(s);
    }
    if (col===0){ const e=document.createElement('i'); e.className='co r'; e.textContent=r+1; d.appendChild(e); }
    if (row===7){ const e=document.createElement('i'); e.className='co f'; e.textContent='abcdefgh'[f]; d.appendChild(e); }
    b.appendChild(d);
  }
  $('oppname').textContent = `相手: Stockfish ${S.elo}  ／  あなた: ${myColor==='w'?'白':'黒'}`;
  if (rv !== null) {
    const n = rvHist.length;
    $('meta').textContent = rv === 0 ? `検討中：開始局面（全${n}手）` : `検討中：${rv}/${n}手目  ${Math.ceil(rv/2)}${rv%2?'.':'...'} ${rvHist[rv-1].san}${fullMarks[rv]||''}`;
  } else {
    $('meta').textContent = over ? ('対局終了：' + store.get('resulttext', '')) : (thinking ? '相手が考え中…' : (game.turn()===myColor ? 'あなたの番です' : ''));
  }
  $('reviewpanel').hidden = rv === null;
  updGraphCur();
  $('myrate').textContent = `推定レート ${Math.round(S.rate)}（${S.games}局）`;
}

function showElo(){
  $('eloval').textContent = S.elo;
  $('auto').textContent = '自動調整 ' + (S.auto ? 'ON' : 'OFF');
  $('auto').setAttribute('aria-pressed', S.auto);
}

/* ---------- Game flow ---------- */
function save(){ store.set('pgn', game.pgn()); store.set('myColor', myColor); store.set('over', over); }

function restoreOrNew(){
  const pgn = store.get('pgn', '');
  if (pgn) {
    try {
      game = new Chess(); game.loadPgn(pgn); myColor = store.get('myColor', 'w');
      const h = game.history({ verbose: true }); lastMove = h.length ? h[h.length-1] : null;
      flipped = myColor === 'b'; over = !!store.get('over', false);
      render(); if (!over) afterMove(); return;
    } catch {}
  }
  newGame();
}

function newGame(){
  game = new Chess(); over = false; thinking = false; selected = null; lastMove = null; rv = null;
  myColor = Math.random() < 0.5 ? 'w' : 'b';
  flipped = myColor === 'b';
  const me = 'Me', sf = `Stockfish (UCI_Elo ${S.elo})`;
  game.setHeader('Event', '通勤チェス');
  game.setHeader('Site', '?');
  game.setHeader('Date', new Date().toLocaleDateString('sv').replace(/-/g, '.'));
  game.setHeader('White', myColor === 'w' ? me : sf);
  game.setHeader('Black', myColor === 'w' ? sf : me);
  store.set('resulttext', '');
  render(); save(); afterMove();
}

async function afterMove(){
  render();
  if (checkEnd()) return;
  if (game.turn() !== myColor) {
    thinking = true; render();
    const startFen = game.fen();
    const mv = await engineMove();
    thinking = false;
    if (over || game.fen() !== startFen) return;   // 戻す・新規対局された場合は破棄
    if (mv && mv !== '(none)') {
      const m = game.move({ from: mv.slice(0,2), to: mv.slice(2,4), promotion: mv[4] });
      lastMove = m;
    }
    save(); render(); checkEnd();
  }
}

function checkEnd(){
  if (!game.isGameOver()) return false;
  let result, score;
  if (game.isCheckmate()) { const iWon = game.turn() !== myColor; result = iWon ? 'チェックメイト：あなたの勝ち' : 'チェックメイト：あなたの負け'; score = iWon ? 1 : 0; }
  else { result = game.isStalemate() ? 'ステイルメイト（引き分け）' : '引き分け'; score = 0.5; }
  finish(result, score); return true;
}

function finish(text, score){
  if (over) return;
  over = true;
  const pr = score === 0.5 ? '1/2-1/2' : ((score === 1) === (myColor === 'w') ? '1-0' : '0-1');
  game.setHeader('Result', pr);
  store.set('resulttext', text);
  save();
  const exp = 1 / (1 + Math.pow(10, (S.elo - S.rate) / 400));
  const K = S.games < 20 ? 40 : 24;
  const before = S.rate;
  S.rate = before + K * (score - exp);
  S.games++;
  S.hist.unshift({ t: new Date().toISOString().slice(0,10), opp: S.elo, s: score, r: Math.round(S.rate) });
  S.hist = S.hist.slice(0, 50);
  if (S.auto) { S.elo = clampElo(Math.round(S.rate)); $('elo').value = S.elo; }
  store.set('rate', S.rate); store.set('games', S.games); store.set('hist', S.hist); store.set('elo', S.elo);
  showElo(); renderLog(); render();
  const diff = Math.round(S.rate - before);
  dialog(text, `<p>推定レート ${Math.round(before)} → ${Math.round(S.rate)}（${diff>=0?'+':''}${diff}）${S.auto?`<br>次の相手: ${S.elo}`:''}</p>
    <button id="rvb" class="sm">盤面を検討</button><button id="pgnb" class="sm">棋譜・Lichess</button><button id="again" class="sm">次の対局</button>`, true);
  $('again').onclick = () => { closeDialog(); newGame(); };
  $('rvb').onclick = () => { closeDialog(); startReview(); };
  $('pgnb').onclick = () => { closeDialog(); showPgn(); };
}

const clampElo = v => Math.min(eloMax, Math.max(eloMin, v));

function renderLog(){
  $('log').innerHTML = S.hist.slice(0, 10).map(h =>
    `${h.t}　相手${h.opp}　${h.s===1?'○':h.s===0?'●':'△'}　→ ${h.r}`).join('<br>');
}

/* ---------- Input ---------- */
$('board').addEventListener('click', ev => {
  const sqEl = ev.target.closest('.sq'); if (!sqEl || over || thinking || !engineReady || rv !== null) return;
  if (game.turn() !== myColor) return;
  const name = sqEl.dataset.sq;
  const piece = game.get(name);
  if (selected) {
    const cand = game.moves({ square: selected, verbose: true }).filter(m => m.to === name);
    if (cand.length) {
      if (cand[0].promotion) { choosePromotion(cand[0].from, name); return; }
      doMove({ from: selected, to: name }); return;
    }
  }
  selected = (piece && piece.color === myColor && selected !== name) ? name : null;
  render();
});

function doMove(m){
  const r = game.move(m); lastMove = r; selected = null; save(); afterMove();
}

function choosePromotion(from, to){
  dialog('成る駒を選択', ['q','r','b','n'].map(p => `<button data-p="${p}">${GLYPH[p]}</button>`).join(''));
  $('dbody').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    closeDialog(); doMove({ from, to, promotion: b.dataset.p });
  };
}

function dialog(title, html, dis = false){ dismissible = dis; $('dtitle').textContent = title; $('dbody').innerHTML = html; $('dbody').onclick = null; $('dialog').hidden = false; }
$('dialog').addEventListener('click', e => { if (e.target === $('dialog') && dismissible) closeDialog(); });
function closeDialog(){ $('dialog').hidden = true; }

/* ---------- 検討・棋譜 ---------- */
function startReview(){
  rvHist = game.history({ verbose: true });
  const g = new Chess(); rvFens = [g.fen()];
  for (const m of rvHist) { g.move(m.san); rvFens.push(g.fen()); }
  rv = rvHist.length; selected = null;
  fullToken++; fullRunning = false; fullEv = []; fullMarks = [];
  $('graph').innerHTML = ''; $('blist').innerHTML = ''; $('fullbtn').textContent = '全手解析（評価グラフ・悪手チェック）';
  render(); evalCurrent();
}
function stepReview(to){ if (rv === null) return; rv = Math.max(0, Math.min(rvHist.length, to)); render(); evalCurrent(); }
$('rfirst').onclick = () => stepReview(0);
$('rprev').onclick = () => stepReview(rv - 1);
$('rnext').onclick = () => stepReview(rv + 1);
$('rlast').onclick = () => stepReview(rvHist.length);
$('rexit').onclick = () => { rv = null; evalToken++; fullToken++; fullRunning = false; if (aBusy) { aw.postMessage('stop'); aStopped = true; } render(); };

/* ---------- 評価値（別Workerで解析） ---------- */
let aw = null, aBusy = false, aCur = null, aStopped = false, aChain = Promise.resolve();
let evalToken = 0, fullToken = 0, fullRunning = false, fullEv = [], fullMarks = [];
const evalCache = new Map();   // fen -> {cp, mate, best, depth}  すべて白視点

function getAw(){
  if (aw) return aw;
  aw = new Worker('sf.js');
  aw.onmessage = ev => {
    const line = typeof ev.data === 'string' ? ev.data : '';
    if (!aCur) return;
    if (line.startsWith('info') && line.includes(' score ') && !/bound/.test(line)) {
      const m = line.match(/score (cp|mate) (-?\d+)/), d = line.match(/ depth (\d+)/), pv = line.match(/ pv (\S+)/);
      if (m) { aCur.score = { type: m[1], v: +m[2] }; if (d) aCur.depth = +d[1]; if (pv) aCur.best = pv[1]; }
    } else if (line.startsWith('bestmove')) {
      const c = aCur; aCur = null; aBusy = false;
      c.done(line.split(' ')[1]);
    }
  };
  aw.postMessage('uci');
  return aw;
}
function runEngine(fen, ms){
  return new Promise(resolve => {
    const w = getAw(), sign = fen.split(' ')[1] === 'w' ? 1 : -1;
    aBusy = true; aStopped = false;
    aCur = { score: null, depth: 0, best: null, done: bm => {
      const c = lastCur;
      resolve(c.score ? { cp: c.score.type === 'cp' ? sign * c.score.v : null, mate: c.score.type === 'mate' ? sign * c.score.v : null,
        best: c.best || (bm && bm !== '(none)' ? bm : null), depth: c.depth, partial: aStopped } : null);
    } };
    lastCur = aCur;
    w.postMessage('position fen ' + fen);
    w.postMessage('go movetime ' + ms);
  });
}
let lastCur = null;

function analyze(fen, ms){
  if (evalCache.has(fen)) return Promise.resolve(evalCache.get(fen));
  const t = aChain.then(async () => {
    if (evalCache.has(fen)) return evalCache.get(fen);
    const g = new Chess(fen);
    let r;
    if (g.isCheckmate()) r = { cp: g.turn() === 'w' ? -10000 : 10000, mate: 0, best: null, depth: 0 };
    else if (g.isGameOver()) r = { cp: 0, mate: null, best: null, depth: 0 };
    else { r = await runEngine(fen, ms); if (r && r.partial) return r; }
    if (r) evalCache.set(fen, r);
    return r;
  });
  aChain = t.catch(() => {});
  return t;
}
const val = r => !r ? 0 : (r.mate !== null ? (r.mate === 0 ? r.cp : Math.sign(r.mate) * (10000 - Math.abs(r.mate))) : r.cp);
function fmtEval(r){
  if (!r) return '…';
  if (r.mate !== null) return r.mate === 0 ? 'チェックメイト' : (r.mate > 0 ? '+' : '-') + '#' + Math.abs(r.mate);
  const p = r.cp / 100; return (p >= 0 ? '+' : '') + p.toFixed(2);
}
function sanOf(fen, uci){
  try { const g = new Chess(fen); return g.move({ from: uci.slice(0,2), to: uci.slice(2,4), promotion: uci[4] }).san; } catch { return uci; }
}
function showEval(r, fen){
  const v = Math.max(-1500, Math.min(1500, val(r)));
  $('evw').style.width = (100 / (1 + Math.exp(-v / 300))) + '%';
  $('evtxt').textContent = r ? `評価 ${fmtEval(r)}（+は白有利）　最善手 ${r.best ? sanOf(fen, r.best) : '-'}　深さ${r.depth}` : '解析中…';
}
function evalCurrent(){
  if (rv === null) return;
  const fen = rvFens[rv], tk = ++evalToken;
  if (evalCache.has(fen)) { showEval(evalCache.get(fen), fen); return; }
  showEval(null, fen);
  if (fullRunning) return;           // 全手解析中は結果が入り次第更新される
  if (aBusy) { aw.postMessage('stop'); aStopped = true; }
  analyze(fen, 700).then(r => { if (tk === evalToken && rv !== null && rvFens[rv] === fen) showEval(r, fen); });
}

async function fullAnalyze(){
  if (rv === null || fullRunning) return;
  const tk = ++fullToken, fens = rvFens.slice(), hist = rvHist.slice(), n = fens.length;
  fullRunning = true; evalToken++;
  if (aBusy) { aw.postMessage('stop'); aStopped = true; }
  const ev = [];
  for (let i = 0; i < n; i++) {
    $('fullbtn').textContent = `解析中 ${i+1}/${n}`;
    const r = await analyze(fens[i], 400);
    if (tk !== fullToken) return;
    ev.push(r);
    if (rv !== null && rvFens[rv] === fens[i]) showEval(r, fens[i]);
  }
  fullRunning = false; fullEv = ev; fullMarks = [];
  $('fullbtn').textContent = '全手解析をやり直す';
  const cl = v => Math.max(-1500, Math.min(1500, v));
  const W = 360, H = 80, dn = Math.max(1, n - 1);
  const pts = ev.map((r, i) => `${(i / dn * W).toFixed(1)},${(H / 2 - Math.max(-600, Math.min(600, val(r))) / 600 * (H / 2 - 4)).toFixed(1)}`);
  let dots = '', list = '';
  for (let i = 1; i < n; i++) {
    const a = cl(val(ev[i-1])), b = cl(val(ev[i])), m = hist[i-1].color;
    const loss = Math.max(0, m === 'w' ? a - b : b - a);
    const mark = loss >= 300 ? '??' : loss >= 150 ? '?' : loss >= 70 ? '?!' : '';
    fullMarks[i] = mark;
    if (mark && m === myColor && loss >= 150) {
      const [x, y] = pts[i].split(',');
      dots += `<circle cx="${x}" cy="${y}" r="3.5" fill="#f55"/>`;
      const bm = ev[i-1] && ev[i-1].best ? sanOf(fens[i-1], ev[i-1].best) : '-';
      list += `<button data-i="${i}">${Math.ceil(i/2)}${i%2 ? '.' : '...'} ${hist[i-1].san}${mark}（-${(loss/100).toFixed(1)}）　最善: ${bm}</button>`;
    }
  }
  $('graph').innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" width="100%" height="80">
    <rect width="${W}" height="${H}" fill="#1b252f"/><line x1="0" y1="${H/2}" x2="${W}" y2="${H/2}" stroke="#46586a" stroke-width="1"/>
    <polyline points="${pts.join(' ')}" fill="none" stroke="#eee" stroke-width="1.5"/>${dots}
    <line id="gcur" x1="0" y1="0" x2="0" y2="${H}" stroke="#f6f669" stroke-width="1.5"/></svg>`;
  $('blist').innerHTML = list ? '<div class="bt">あなたの悪手（タップで移動）</div>' + list : '<div class="bt">あなたの大きな悪手はありませんでした 👍</div>';
  render();
}
function updGraphCur(){
  const l = document.getElementById('gcur');
  if (l && rv !== null && rvFens.length > 1) { const x = rv / (rvFens.length - 1) * 360; l.setAttribute('x1', x); l.setAttribute('x2', x); }
}
$('fullbtn').onclick = fullAnalyze;
$('graph').addEventListener('click', e => {
  if (!fullEv.length) return;
  const r = e.currentTarget.getBoundingClientRect();
  stepReview(Math.round((e.clientX - r.left) / r.width * (rvFens.length - 1)));
});
$('blist').addEventListener('click', e => { const b = e.target.closest('button'); if (b) stepReview(+b.dataset.i); });

function pgnText(){ return game.pgn(); }
async function copyPgn(){
  const ta = $('pgnta');
  try { await navigator.clipboard.writeText(pgnText()); return true; }
  catch { try { ta.focus(); ta.select(); return document.execCommand('copy'); } catch { return false; } }
}
function showPgn(){
  if (game.history().length === 0) { dialog('棋譜', '<p>まだ手がありません</p><button class="sm" id="cl">閉じる</button>', true); $('cl').onclick = closeDialog; return; }
  dialog('棋譜（PGN）', `<textarea id="pgnta" readonly></textarea>
    <a id="li" class="btn" href="https://lichess.org/paste" target="_blank" rel="noopener">コピーして Lichess を開く</a>
    <button id="cp" class="sm">コピーのみ</button><button id="rvb2" class="sm">盤面を検討</button><button id="cl" class="sm">閉じる</button>
    <p class="hint">Lichessの入力欄に貼り付け →「Request a computer analysis」にチェック →「Import game」</p>`, true);
  $('pgnta').value = pgnText();
  $('li').onclick = () => { copyPgn(); };   // 遷移は通常のリンク動作に任せる
  $('cp').onclick = async () => { const ok = await copyPgn(); $('cp').textContent = ok ? 'コピーしました ✓' : '長押しで選択してコピー'; };
  $('rvb2').onclick = () => { closeDialog(); startReview(); };
  $('cl').onclick = closeDialog;
}
$('kifu').onclick = showPgn;
$('review').onclick = () => { if (game.history().length) startReview(); };

/* ---------- Buttons ---------- */
$('elo').addEventListener('input', e => { S.elo = +e.target.value; store.set('elo', S.elo); showElo(); $('oppname').textContent = `相手: Stockfish ${S.elo}  ／  あなた: ${myColor==='w'?'白':'黒'}`; });
$('auto').onclick = () => { S.auto = !S.auto; store.set('auto', S.auto); showElo(); };
$('new').onclick = () => {
  if (!over && game.history().length > 0 && !confirm('現在の対局を破棄して新しく始めますか？')) return;
  waiter = null; newGame();
};
$('flip').onclick = () => { flipped = !flipped; render(); };
$('undo').onclick = () => {
  if (over || thinking) return;
  const n = game.turn() === myColor ? 2 : 1;
  for (let i=0;i<n;i++) game.undo();
  const h = game.history({ verbose: true }); lastMove = h.length ? h[h.length-1] : null;
  selected = null; save(); afterMove();
};
$('resign').onclick = () => { if (over || !confirm('投了しますか？')) return; waiter = null; thinking = false; finish('投了：あなたの負け', 0); };
$('hint').checked = S.hint;
$('hint').onchange = e => { S.hint = e.target.checked; store.set('hint', S.hint); render(); };
$('mt').value = String(S.mt);
$('mt').onchange = e => { S.mt = +e.target.value; store.set('mt', S.mt); };

/* ---------- Boot ---------- */
renderLog(); showElo();
startEngine();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(()=>{});
