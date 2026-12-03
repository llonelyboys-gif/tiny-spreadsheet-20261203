// Tiny spreadsheet formula evaluator. Implements generator/subject/SPEC.md (v1).
// Usage: MAKEFUN_INPUT_DIR=<dir> MAKEFUN_OUTPUT_DIR=<dir> node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- values: number | string | boolean | null (blank) | {e: code} (error) ----
const isErr = (v) => v !== null && typeof v === 'object';
const err = (c) => ({ e: c });

function toNum(v) {
  if (isErr(v)) return v;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null) return 0;
  let s = v.trim();
  let pct = false;
  if (s.endsWith('%')) { pct = true; s = s.slice(0, -1); }
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) return err('#VALUE!');
  const n = Number(s);
  return pct ? n / 100 : n;
}
function toText(v) {
  if (isErr(v)) return v;
  if (v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return String(Number(v.toPrecision(15)));
}
function toBool(v) {
  if (isErr(v)) return v;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (v === null) return false;
  const s = v.toLowerCase();
  if (s === 'true') return true;
  if (s === 'false') return false;
  return err('#VALUE!');
}
const toInt = (v) => {
  const n = toNum(v);
  return isErr(n) ? n : Math.trunc(n);
};
// -1 / 0 / 1 for same-type values (blank already resolved by caller).
function cmpVal(a, b) {
  if (typeof a === 'number') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'string') {
    const x = a.toLowerCase(), y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return a === b ? 0 : a ? 1 : -1; // booleans: FALSE < TRUE
}
const rank = (v) => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2);
function compare(a, b) {
  if (isErr(a)) return a;
  if (isErr(b)) return b;
  if (a === null && b === null) return 0;
  if (a === null) a = typeof b === 'number' ? 0 : typeof b === 'string' ? '' : false;
  if (b === null) b = typeof a === 'number' ? 0 : typeof a === 'string' ? '' : false;
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  return cmpVal(a, b);
}

// ---- cell refs ----
const colOf = (ref) => ref.charCodeAt(0) - 65;
const rowOf = (ref) => parseInt(ref.slice(1), 10) - 1;
const refOf = (c, r) => String.fromCharCode(65 + c) + (r + 1);

// ---- tokenizer ----
function tokenize(s) {
  const toks = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === ' ') { i++; continue; }
    if (ch >= '0' && ch <= '9' || ch === '.' && s[i + 1] >= '0' && s[i + 1] <= '9') {
      let j = i;
      while (j < s.length && s[j] >= '0' && s[j] <= '9') j++;
      if (s[j] === '.') { j++; while (j < s.length && s[j] >= '0' && s[j] <= '9') j++; }
      toks.push({ t: 'n', v: Number(s.slice(i, j)) });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1, out = '';
      while (j < s.length) {
        if (s[j] === '"') {
          if (s[j + 1] === '"') { out += '"'; j += 2; }
          else { j++; break; }
        } else { out += s[j]; j++; }
      }
      toks.push({ t: 's', v: out });
      i = j;
      continue;
    }
    if (ch === '$' || ch >= 'A' && ch <= 'Z' || ch >= 'a' && ch <= 'z') {
      let j = i;
      while (j < s.length && (s[j] === '$' || s[j] >= 'A' && s[j] <= 'Z' || s[j] >= 'a' && s[j] <= 'z' || s[j] >= '0' && s[j] <= '9')) j++;
      toks.push({ t: 'w', v: s.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '<') {
      if (s[i + 1] === '=') { toks.push({ t: 'o', v: '<=' }); i += 2; continue; }
      if (s[i + 1] === '>') { toks.push({ t: 'o', v: '<>' }); i += 2; continue; }
      toks.push({ t: 'o', v: '<' }); i++; continue;
    }
    if (ch === '>') {
      if (s[i + 1] === '=') { toks.push({ t: 'o', v: '>=' }); i += 2; continue; }
      toks.push({ t: 'o', v: '>' }); i++; continue;
    }
    if ('()=,+-*/^%&:'.includes(ch)) { toks.push({ t: 'o', v: ch }); i++; continue; }
    throw new Error('bad char ' + ch);
  }
  toks.push({ t: 'e' });
  return toks;
}

// ---- parser: comparison > & > + - > * / > ^ (left) > % > sign > primary ----
function parse(formula) {
  const toks = tokenize(formula);
  let p = 0;
  const peek = () => toks[p];
  const next = () => toks[p++];
  const expect = (v) => { const tk = next(); if (tk.t !== 'o' || tk.v !== v) throw new Error('expected ' + v); };
  function parseExpr() { return parseCmp(); }
  function parseCmp() {
    let l = parseConcat();
    while (peek().t === 'o' && ['=', '<>', '<', '>', '<=', '>='].includes(peek().v)) {
      const op = next().v, r = parseConcat();
      l = { k: 'cmp', op, l, r };
    }
    return l;
  }
  function parseConcat() {
    let l = parseAdd();
    while (peek().t === 'o' && peek().v === '&') { next(); const r = parseAdd(); l = { k: 'cat', l, r }; }
    return l;
  }
  function parseAdd() {
    let l = parseMul();
    while (peek().t === 'o' && (peek().v === '+' || peek().v === '-')) {
      const op = next().v, r = parseMul();
      l = { k: 'bin', op, l, r };
    }
    return l;
  }
  function parseMul() {
    let l = parsePow();
    while (peek().t === 'o' && (peek().v === '*' || peek().v === '/')) {
      const op = next().v, r = parsePow();
      l = { k: 'bin', op, l, r };
    }
    return l;
  }
  function parsePow() {
    let l = parseUnary();
    while (peek().t === 'o' && peek().v === '^') { next(); const r = parseUnary(); l = { k: 'bin', op: '^', l, r }; }
    return l;
  }
  function parseUnary() {
    let neg = false;
    while (peek().t === 'o' && (peek().v === '-' || peek().v === '+')) { if (next().v === '-') neg = !neg; }
    let n = parsePostfix();
    if (neg) n = { k: 'neg', a: n };
    return n;
  }
  function parsePostfix() {
    let n = parsePrimary();
    while (peek().t === 'o' && peek().v === '%') { next(); n = { k: 'pct', a: n }; }
    return n;
  }
  function parsePrimary() {
    const tk = next();
    if (tk.t === 'n') return { k: 'n', v: tk.v };
    if (tk.t === 's') return { k: 's', v: tk.v };
    if (tk.t === 'o' && tk.v === '(') { const e = parseExpr(); expect(')'); return e; }
    if (tk.t === 'w') {
      const m = /^\$?([A-Za-z])\$?(\d+)$/.exec(tk.v);
      if (m) {
        const ref = m[1].toUpperCase() + m[2];
        if (peek().t === 'o' && peek().v === ':') {
          next();
          const tk2 = next();
          const m2 = /^\$?([A-Za-z])\$?(\d+)$/.exec(tk2.v);
          if (!m2) throw new Error('bad range end');
          return { k: 'range', a: ref, b: m2[1].toUpperCase() + m2[2] };
        }
        return { k: 'ref', ref };
      }
      const w = tk.v.toUpperCase();
      if (w === 'TRUE') return { k: 'b', v: true };
      if (w === 'FALSE') return { k: 'b', v: false };
      if (peek().t === 'o' && peek().v === '(') {
        next();
        const args = [];
        if (!(peek().t === 'o' && peek().v === ')')) {
          args.push(parseExpr());
          while (peek().t === 'o' && peek().v === ',') { next(); args.push(parseExpr()); }
        }
        expect(')');
        return { k: 'call', name: w, args };
      }
      return { k: 'name' };
    }
    throw new Error('unexpected token');
  }
  const ast = parseExpr();
  if (peek().t !== 'e') throw new Error('trailing tokens');
  return ast;
}

// Collect every cell ref named by an AST (refs and ranges, any argument).
function collectRefs(node, out) {
  if (!node) return;
  if (node.k === 'ref') { out.push(node.ref); return; }
  if (node.k === 'range') {
    const c1 = Math.min(colOf(node.a), colOf(node.b)), c2 = Math.max(colOf(node.a), colOf(node.b));
    const r1 = Math.min(rowOf(node.a), rowOf(node.b)), r2 = Math.max(rowOf(node.a), rowOf(node.b));
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) out.push(refOf(c, r));
    return;
  }
  for (const key of ['l', 'r', 'a']) if (node[key]) collectRefs(node[key], out);
  if (node.args) for (const a of node.args) collectRefs(a, out);
}

// ---- workbook ----
function parseWorkbook(text) {
  const cells = new Map(); // ref -> {lit, v} | {f, ast}
  const order = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const ref = line.slice(0, tab);
    const content = line.slice(tab + 1).replace(/\r$/, '');
    order.push(ref);
    if (content.startsWith('=')) {
      let ast;
      try { ast = parse(content.slice(1)); } catch { ast = { k: 'name' }; }
      cells.set(ref, { f: true, ast });
    } else if (content.startsWith("'")) {
      cells.set(ref, { lit: true, v: content.slice(1) });
    } else if (content === 'TRUE') {
      cells.set(ref, { lit: true, v: true });
    } else if (content === 'FALSE') {
      cells.set(ref, { lit: true, v: false });
    } else if (/^-?\d+(\.\d+)?$/.test(content)) {
      cells.set(ref, { lit: true, v: Number(content) });
    } else {
      cells.set(ref, { lit: true, v: content });
    }
  }
  return { cells, order };
}

// ---- evaluation ----
function makeWorkbook(wb) {
  const { cells } = wb;
  const formulas = [];
  for (const [ref, c] of cells) if (c.f) formulas.push(ref);
  // Circular: a formula cell is #CIRC! when it can reach itself through refs.
  const edges = new Map();
  for (const ref of formulas) {
    const refs = [];
    collectRefs(cells.get(ref).ast, refs);
    edges.set(ref, [...new Set(refs)].filter((r) => cells.has(r) && cells.get(r).f));
  }
  const circ = new Set();
  for (const start of formulas) {
    const seen = new Set([start]);
    const stack = [...edges.get(start)];
    let found = false;
    while (stack.length) {
      const cur = stack.pop();
      if (cur === start) { found = true; break; }
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const e of edges.get(cur) ?? []) stack.push(e);
    }
    if (found) circ.add(start);
  }
  const memo = new Map();
  const visiting = new Set();
  function cellValue(ref) {
    if (circ.has(ref)) return err('#CIRC!');
    if (memo.has(ref)) return memo.get(ref);
    const c = cells.get(ref);
    if (!c) return null;
    if (c.lit) return c.v;
    if (visiting.has(ref)) return err('#CIRC!');
    visiting.add(ref);
    const v = evaluate(c.ast);
    visiting.delete(ref);
    memo.set(ref, v);
    return v;
  }
  // Cells of a ref/range node, row-major. null when the node is not a reference.
  function refCells(node) {
    if (node.k === 'ref') return [cellValue(node.ref)];
    if (node.k === 'range') {
      const c1 = Math.min(colOf(node.a), colOf(node.b)), c2 = Math.max(colOf(node.a), colOf(node.b));
      const r1 = Math.min(rowOf(node.a), rowOf(node.b)), r2 = Math.max(rowOf(node.a), rowOf(node.b));
      const out = [];
      for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) out.push(cellValue(refOf(c, r)));
      return out;
    }
    return null;
  }
  function rangeDims(node) {
    if (node.k === 'ref') return { w: 1, h: 1, c1: colOf(node.ref), r1: rowOf(node.ref) };
    const c1 = Math.min(colOf(node.a), colOf(node.b)), c2 = Math.max(colOf(node.a), colOf(node.b));
    const r1 = Math.min(rowOf(node.a), rowOf(node.b)), r2 = Math.max(rowOf(node.a), rowOf(node.b));
    return { w: c2 - c1 + 1, h: r2 - r1 + 1, c1, r1 };
  }
  // Lookup of value v in cell list by type (0 exact, 1 approx, -1 reverse); 1-based pos or 0.
  function lookup(v, list, type) {
    let last = 0;
    for (let i = 0; i < list.length; i++) {
      const cv = list[i];
      if (cv === null || isErr(cv) || typeof cv !== typeof v) continue;
      const c = cmpVal(cv, v);
      if (type === 0) { if (c === 0) return i + 1; }
      else if (type === 1) { if (c > 0) break; last = i + 1; }
      else { if (c < 0) break; last = i + 1; }
    }
    return last;
  }
  function agg(args, mode) {
    const nums = [];
    for (const a of args) {
      const cellsList = refCells(a);
      if (cellsList !== null) {
        for (const cv of cellsList) {
          if (isErr(cv)) return cv;
          if (typeof cv === 'number') nums.push(cv);
        }
      } else {
        const v = evaluate(a);
        if (isErr(v)) return v;
        const n = toNum(v);
        if (isErr(n)) return n;
        nums.push(n);
      }
    }
    let sum = 0;
    for (const n of nums) sum += n;
    if (!Number.isFinite(sum)) return err('#NUM!');
    if (mode === 'sum') return sum === 0 ? 0 : sum;
    if (mode === 'avg') return nums.length === 0 ? err('#DIV/0!') : sum / nums.length;
    if (mode === 'min') return nums.length === 0 ? 0 : Math.min(...nums);
    return nums.length === 0 ? 0 : Math.max(...nums);
  }
  function countFn(args) {
    let n = 0;
    for (const a of args) {
      const cellsList = refCells(a);
      if (cellsList !== null) {
        for (const cv of cellsList) if (typeof cv === 'number') n++;
      } else {
        const v = evaluate(a);
        if (typeof v === 'number' || typeof v === 'boolean') n++;
        else if (typeof v === 'string' && !isErr(toNum(v))) n++;
      }
    }
    return n;
  }
  function evaluate(node) {
    switch (node.k) {
      case 'n': case 's': case 'b': return node.v;
      case 'name': return err('#NAME?');
      case 'ref': return cellValue(node.ref);
      case 'range': return err('#VALUE!');
      case 'pct': {
        const a = toNum(evaluate(node.a));
        return isErr(a) ? a : a / 100;
      }
      case 'neg': {
        const a = toNum(evaluate(node.a));
        if (isErr(a)) return a;
        const r = -a;
        return r === 0 ? 0 : r;
      }
      case 'cat': {
        const l = toText(evaluate(node.l));
        if (isErr(l)) return l;
        const r = toText(evaluate(node.r));
        if (isErr(r)) return r;
        return l + r;
      }
      case 'cmp': {
        const c = compare(evaluate(node.l), evaluate(node.r));
        if (isErr(c)) return c;
        if (node.op === '=') return c === 0;
        if (node.op === '<>') return c !== 0;
        if (node.op === '<') return c < 0;
        if (node.op === '>') return c > 0;
        if (node.op === '<=') return c <= 0;
        return c >= 0;
      }
      case 'bin': {
        const l = toNum(evaluate(node.l));
        if (isErr(l)) return l;
        const r = toNum(evaluate(node.r));
        if (isErr(r)) return r;
        if (node.op === '+') { const x = l + r; return Number.isFinite(x) ? (x === 0 ? 0 : x) : err('#NUM!'); }
        if (node.op === '-') { const x = l - r; return Number.isFinite(x) ? (x === 0 ? 0 : x) : err('#NUM!'); }
        if (node.op === '*') { const x = l * r; return Number.isFinite(x) ? (x === 0 ? 0 : x) : err('#NUM!'); }
        if (node.op === '/') {
          if (r === 0) return err('#DIV/0!');
          const x = l / r;
          return Number.isFinite(x) ? (x === 0 ? 0 : x) : err('#NUM!');
        }
        // ^
        if (l === 0 && r === 0) return err('#NUM!');
        if (l === 0 && r < 0) return err('#DIV/0!');
        const x = Math.pow(l, r);
        if (Number.isNaN(x)) return err('#NUM!');
        return Number.isFinite(x) ? (x === 0 ? 0 : x) : err('#NUM!');
      }
      case 'call': return callFn(node);
      default: return err('#NAME?');
    }
  }
  function callFn(node) {
    const { name, args } = node;
    const need = (n) => args.length === n;
    if (name === 'SUM' || name === 'AVERAGE' || name === 'MIN' || name === 'MAX') {
      if (args.length < 1) return err('#VALUE!');
      return agg(args, name === 'SUM' ? 'sum' : name === 'AVERAGE' ? 'avg' : name === 'MIN' ? 'min' : 'max');
    }
    if (name === 'COUNT') {
      if (args.length < 1) return err('#VALUE!');
      return countFn(args);
    }
    if (name === 'IF') {
      if (args.length < 2 || args.length > 3) return err('#VALUE!');
      const c = toBool(evaluate(args[0]));
      if (isErr(c)) return c;
      if (c) return evaluate(args[1]);
      return args.length === 3 ? evaluate(args[2]) : false;
    }
    if (name === 'VLOOKUP') {
      if (args.length < 3 || args.length > 4) return err('#VALUE!');
      const v = evaluate(args[0]);
      if (isErr(v)) return v;
      if (v === null) return err('#N/A');
      if (args[1].k !== 'ref' && args[1].k !== 'range') return err('#VALUE!');
      const col = toInt(evaluate(args[2]));
      if (isErr(col)) return col;
      let approx = true;
      if (args.length === 4) {
        const a = toBool(evaluate(args[3]));
        if (isErr(a)) return a;
        approx = a;
      }
      const d = rangeDims(args[1]);
      if (col < 1) return err('#VALUE!');
      if (col > d.w) return err('#REF!');
      const firstCol = [];
      for (let r = 0; r < d.h; r++) firstCol.push(cellValue(refOf(d.c1, d.r1 + r)));
      const pos = lookup(v, firstCol, approx ? 1 : 0);
      if (pos === 0) return err('#N/A');
      return cellValue(refOf(d.c1 + col - 1, d.r1 + pos - 1));
    }
    if (name === 'INDEX') {
      if (args.length < 2 || args.length > 3) return err('#VALUE!');
      if (args[0].k !== 'ref' && args[0].k !== 'range') return err('#VALUE!');
      const d = rangeDims(args[0]);
      let row, col;
      if (args.length === 3) {
        row = toInt(evaluate(args[1]));
        if (isErr(row)) return row;
        col = toInt(evaluate(args[2]));
        if (isErr(col)) return col;
      } else if (d.h === 1 && d.w > 1) {
        row = 1;
        col = toInt(evaluate(args[1]));
        if (isErr(col)) return col;
      } else {
        row = toInt(evaluate(args[1]));
        if (isErr(row)) return row;
        col = 1;
      }
      if (row < 1 || col < 1) return err('#VALUE!');
      if (row > d.h || col > d.w) return err('#REF!');
      return cellValue(refOf(d.c1 + col - 1, d.r1 + row - 1));
    }
    if (name === 'MATCH') {
      if (args.length < 2 || args.length > 3) return err('#VALUE!');
      const v = evaluate(args[0]);
      if (isErr(v)) return v;
      if (v === null) return err('#N/A');
      if (args[1].k !== 'ref' && args[1].k !== 'range') return err('#VALUE!');
      let type = 1;
      if (args.length === 3) {
        const t = toInt(evaluate(args[2]));
        if (isErr(t)) return t;
        type = t > 0 ? 1 : t < 0 ? -1 : 0;
      }
      const d = rangeDims(args[1]);
      if (d.h > 1 && d.w > 1) return err('#N/A');
      const pos = lookup(v, refCells(args[1]), type);
      return pos === 0 ? err('#N/A') : pos;
    }
    if (name === 'CONCAT') {
      if (args.length < 1) return err('#VALUE!');
      let out = '';
      for (const a of args) {
        const cellsList = refCells(a);
        if (cellsList !== null) {
          for (const cv of cellsList) {
            const t = toText(cv);
            if (isErr(t)) return t;
            out += t;
          }
        } else {
          const t = toText(evaluate(a));
          if (isErr(t)) return t;
          out += t;
        }
      }
      return out;
    }
    if (name === 'LEFT' || name === 'RIGHT') {
      if (args.length < 1 || args.length > 2) return err('#VALUE!');
      const t = toText(evaluate(args[0]));
      if (isErr(t)) return t;
      let n = 1;
      if (args.length === 2) {
        n = toInt(evaluate(args[1]));
        if (isErr(n)) return n;
      }
      if (n < 0) return err('#VALUE!');
      if (name === 'LEFT') return t.slice(0, n);
      return t.slice(Math.max(0, t.length - n));
    }
    if (name === 'LEN') {
      if (!need(1)) return err('#VALUE!');
      const t = toText(evaluate(args[0]));
      return isErr(t) ? t : t.length;
    }
    if (name === 'DATE') {
      if (!need(3)) return err('#VALUE!');
      const y = toInt(evaluate(args[0]));
      if (isErr(y)) return y;
      const m = toInt(evaluate(args[1]));
      if (isErr(m)) return m;
      const d0 = toInt(evaluate(args[2]));
      if (isErr(d0)) return d0;
      if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d0)) return err('#NUM!');
      if (y < 1900 || y > 9999) return err('#NUM!');
      const utc = Date.UTC(y, m - 1, d0);
      if (Number.isNaN(utc)) return err('#NUM!');
      const days = (utc - Date.UTC(1899, 11, 30)) / 86400000;
      const serial = days - (utc < Date.UTC(1900, 2, 1) ? 1 : 0);
      if (serial < 61 || serial > 2958465) return err('#NUM!');
      return serial;
    }
    if (name === 'YEAR' || name === 'MONTH' || name === 'DAY') {
      if (!need(1)) return err('#VALUE!');
      const s = Math.floor(toNum(evaluate(args[0])));
      if (isErr(s)) return s;
      if (s < 61 || s > 2958465) return err('#NUM!');
      const dt = new Date(Date.UTC(1899, 11, 30) + s * 86400000);
      if (name === 'YEAR') return dt.getUTCFullYear();
      if (name === 'MONTH') return dt.getUTCMonth() + 1;
      return dt.getUTCDate();
    }
    return err('#NAME?');
  }
  return { cellValue, formulas: wb.order.filter((r) => cells.get(r)?.f) };
}

function formatValue(v) {
  if (isErr(v)) return v.e;
  if (v === null) return '0';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return JSON.stringify(v);
}

for (const id of readdirSync(I).sort()) {
  const wb = parseWorkbook(readFileSync(join(I, id, 'workbook.txt'), 'utf8'));
  const book = makeWorkbook(wb);
  const lines = book.formulas.map((ref) => `${ref}\t${formatValue(book.cellValue(ref))}\n`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'values.txt'), lines.join(''));
}
