// Rubik's Cube solver for the make.fun rubiks-cube-solver-01 bounty.
//
// A two-phase solver in the spirit of Kociemba's algorithm, written from
// scratch for this entry: cubie model, coordinate move tables and pruning
// tables are all built at startup by breadth-first search, and the search
// itself is budgeted in visited nodes — never by the clock — so two runs on
// the same set produce byte-identical answers.
//
// On top of the plain two-phase search the solver tries the cube under the
// three choices of vertical axis (by relabelling the facelet string with a
// rotation of the cube) and, when the budget allows, the inverse cube, and
// keeps the shortest solution found. Every candidate is replayed on the
// original cube before it is accepted, so a mapping slip can never leak a
// wrong answer into the output.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- cubie model
// Corners: 0 URF, 1 UFL, 2 ULB, 3 UBR, 4 DFR, 5 DLF, 6 DBL, 7 DRB.
// Edges:   0 UR, 1 UF, 2 UL, 3 UB, 4 DR, 5 DF, 6 DL, 7 DB, 8 FR, 9 FL, 10 BL, 11 BR.
// The six clockwise quarter turns as cubie permutations and orientation deltas.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];
const FACE_NAME = 'URFDLB';

// The 18 moves: index = face * 3 + (power - 1); power 1 = quarter, 2 = half, 3 = counter.
const MOVES = [];
for (let face = 0; face < 6; face++) {
  let cur = null;
  for (let p = 0; p < 3; p++) {
    cur = cur === null ? BASIC[face] : multiplyCubie(cur, BASIC[face]);
    MOVES.push(cur);
  }
}
function multiplyCubie(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = a.cp[b.cp[i]]; co[i] = (a.co[b.cp[i]] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = a.ep[b.ep[i]]; eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2; }
  return { cp, co, ep, eo };
}
function moveName(m) {
  const face = FACE_NAME[(m / 3) | 0], p = m % 3;
  return p === 0 ? face : p === 1 ? face + '2' : face + "'";
}
function inverseMove(m) {
  const p = m % 3;
  return p === 1 ? m : m + (p === 0 ? 2 : -2);
}

// ------------------------------------------------------- facelets to cubies
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function fromFacelets(s) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    let o = 0;
    while (o < 3 && s[CORNER_FACELET[i][o]] !== 'U' && s[CORNER_FACELET[i][o]] !== 'D') o++;
    co[i] = o;
    const key = s[CORNER_FACELET[i][o]] + s[CORNER_FACELET[i][(o + 1) % 3]] + s[CORNER_FACELET[i][(o + 2) % 3]];
    cp[i] = CORNER_COLOR.indexOf(key);
  }
  for (let i = 0; i < 12; i++) {
    let o = -1;
    for (let k = 0; k < 2; k++) if (s[EDGE_FACELET[i][k]] === 'U' || s[EDGE_FACELET[i][k]] === 'D') { o = k; break; }
    if (o < 0) for (let k = 0; k < 2; k++) if (s[EDGE_FACELET[i][k]] === 'F' || s[EDGE_FACELET[i][k]] === 'B') { o = k; break; }
    eo[i] = o;
    ep[i] = EDGE_COLOR.indexOf(s[EDGE_FACELET[i][o]] + s[EDGE_FACELET[i][1 - o]]);
  }
  return { cp, co, ep, eo };
}
function applyMoves(cube, moves) {
  let c = cube;
  for (const m of moves) c = multiplyCubie(c, MOVES[m]);
  return c;
}
function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}
function invertCube(c) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[c.cp[i]] = i; co[c.cp[i]] = (3 - c.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[c.ep[i]] = i; eo[c.ep[i]] = c.eo[i]; }
  return { cp, co, ep, eo };
}

// ------------------------------------------------------------- coordinates
const CNK = [];
for (let n = 0; n <= 12; n++) { CNK.push([]); for (let k = 0; k <= 6; k++) CNK[n].push(k === 0 ? 1 : n < k ? 0 : CNK[n - 1][k - 1] + CNK[n - 1][k]); }
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function twistCoord(co) { let t = 0; for (let i = 0; i < 7; i++) t = t * 3 + co[i]; return t; }
function flipCoord(eo) { let f = 0; for (let i = 0; i < 11; i++) f = f * 2 + eo[i]; return f; }
function sliceCoord(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return CNK[pos[0]][1] + CNK[pos[1]][2] + CNK[pos[2]][3] + CNK[pos[3]][4];
}
function permCoord(p) {
  let v = 0;
  for (let i = 0; i < p.length - 1; i++) {
    let c = 0;
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) c++;
    v = v * (p.length - i) + c;
  }
  return v;
}
function coordPerm(v, n) {
  const code = new Array(n).fill(0);
  for (let i = n - 2; i >= 1; i--) { code[i] = v % (n - i); v = (v / (n - i)) | 0; }
  code[0] = v;
  const avail = Array.from({ length: n }, (_, i) => i);
  const p = new Array(n);
  for (let i = 0; i < n; i++) p[i] = avail.splice(code[i], 1)[0];
  return p;
}

// Move tables, indexed [coord * 18 + move].
function buildTwistMove() {
  const t = new Uint16Array(2187 * 18);
  const co = new Array(8);
  for (let coord = 0; coord < 2187; coord++) {
    let x = coord, sum = 0;
    for (let i = 6; i >= 0; i--) { co[i] = x % 3; x = (x / 3) | 0; sum += co[i]; }
    co[7] = (3 - (sum % 3)) % 3;
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m], nc = new Array(8);
      for (let i = 0; i < 8; i++) nc[i] = (co[mv.cp[i]] + mv.co[i]) % 3;
      t[coord * 18 + m] = twistCoord(nc);
    }
  }
  return t;
}
function buildFlipMove() {
  const t = new Uint16Array(2048 * 18);
  const eo = new Array(12);
  for (let coord = 0; coord < 2048; coord++) {
    let sum = 0;
    for (let i = 10; i >= 0; i--) { eo[i] = (coord >> (10 - i)) & 1; sum += eo[i]; }
    eo[11] = sum % 2;
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m], ne = new Array(12);
      for (let i = 0; i < 12; i++) ne[i] = (eo[mv.ep[i]] + mv.eo[i]) % 2;
      t[coord * 18 + m] = flipCoord(ne);
    }
  }
  return t;
}
function comboPositions(coord, n, k) {
  const pos = [];
  let rest = coord;
  for (let j = k; j >= 1; j--) {
    let p = n - 1;
    while (CNK[p][j] > rest) p--;
    pos.unshift(p);
    rest -= CNK[p][j];
  }
  return pos;
}
function slicePositions(coord) {
  return comboPositions(coord, 12, 4);
}
function buildSliceMove() {
  const t = new Uint16Array(495 * 18);
  for (let coord = 0; coord < 495; coord++) {
    const pos = slicePositions(coord), inSet = new Set(pos);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m], np = [];
      for (let to = 0; to < 12; to++) if (inSet.has(mv.ep[to])) np.push(to);
      t[coord * 18 + m] = CNK[np[0]][1] + CNK[np[1]][2] + CNK[np[2]][3] + CNK[np[3]][4];
    }
  }
  return t;
}
function buildSlicePermMove() {
  const t = new Uint16Array(24 * 18);
  for (let coord = 0; coord < 24; coord++) {
    const rel = coordPerm(coord, 4);
    const ep = [0, 1, 2, 3, 4, 5, 6, 7, rel[0] + 8, rel[1] + 8, rel[2] + 8, rel[3] + 8];
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m], np = new Array(4);
      for (let i = 0; i < 4; i++) np[i] = ep[mv.ep[8 + i]] - 8;
      t[coord * 18 + m] = permCoord(np);
    }
  }
  return t;
}

// --------------------------------------------------- phase-2 v2 coordinates
// The phase-2 completion search lives or dies by its pruning bound, so it
// tracks richer coordinates than a bare corner/edge permutation: the full
// arrangement of six named pieces among their layer's positions (which six
// positions they occupy, and in which order), for corners {URF..DLF} and for
// edges {UR..DF}, combined with the slice permutation and the corner parity.
// Each arrangement has 28 * 720 = 20,160 values; paired with slicePerm (24)
// and parity (2) the pruning tables hold 967,680 exact distances each.
function arrange6(at, nPos) {
  const pos = [], order = [];
  for (let i = 0; i < nPos; i++) if (at[i] <= 5) { pos.push(i); order.push(at[i]); }
  let set = 0;
  for (let j = 0; j < 6; j++) set += CNK[pos[j]][j + 1];
  return set * 720 + permCoord(order);
}
function cornerParity(cp) {
  let s = 0;
  for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) if (cp[j] < cp[i]) s++;
  return s % 2;
}
function buildArrangeMoveCorners() {
  const t = new Uint16Array(20160 * 18);
  for (let coord = 0; coord < 20160; coord++) {
    const pos = comboPositions((coord / 720) | 0, 8, 6), rel = coordPerm(coord % 720, 6);
    const cp = new Array(8);
    const rest = [6, 7];
    let ri = 0;
    for (let i = 0; i < 8; i++) cp[i] = pos.includes(i) ? rel[pos.indexOf(i)] : rest[ri++];
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m], np = new Array(8);
      for (let i = 0; i < 8; i++) np[i] = cp[mv.cp[i]];
      t[coord * 18 + m] = arrange6(np, 8);
    }
  }
  return t;
}
function buildArrangeMoveEdges() {
  const t = new Uint16Array(20160 * 18);
  for (let coord = 0; coord < 20160; coord++) {
    const pos = comboPositions((coord / 720) | 0, 8, 6), rel = coordPerm(coord % 720, 6);
    const ep = new Array(12);
    const rest = [6, 7];
    let ri = 0;
    for (let i = 0; i < 8; i++) ep[i] = pos.includes(i) ? rel[pos.indexOf(i)] : rest[ri++];
    for (let i = 8; i < 12; i++) ep[i] = i;
    for (const m of PHASE2_MOVES) {
      const mv = MOVES[m], ne = new Array(12);
      for (let i = 0; i < 12; i++) ne[i] = ep[mv.ep[i]];
      t[coord * 18 + m] = arrange6(ne, 8);
    }
  }
  return t;
}
// Exact phase-2 distances over (arrangement, slicePerm, parity) by BFS.
function buildPrune2(moveCoord) {
  const table = new Uint8Array(20160 * 24 * 2).fill(255);
  const queue = new Int32Array(20160 * 24 * 2);
  let head = 0, tail = 0;
  table[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const parity = cur % 2, sp = ((cur / 2) | 0) % 24, coord = (cur / 48) | 0, dist = table[cur] + 1;
    for (const m of PHASE2_MOVES) {
      const idx = (moveCoord[coord * 18 + m] * 24 + SPERM_MOVE[sp * 18 + m]) * 2 + (parity ^ (m % 3 === 1 ? 0 : 1));
      if (table[idx] === 255) { table[idx] = dist; queue[tail++] = idx; }
    }
  }
  return table;
}

// Pruning tables by breadth-first search over coordinate pairs.
function buildPrune(sizeA, sizeB, moveA, moveB, startA, startB, moves) {
  const table = new Uint8Array(sizeA * sizeB).fill(255);
  const queue = new Int32Array(sizeA * sizeB);
  let head = 0, tail = 0;
  const start = startA * sizeB + startB;
  table[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0, b = cur % sizeB, dist = table[cur] + 1;
    for (const m of moves) {
      const na = moveA[a * 18 + m], nb = moveB[b * 18 + m];
      const idx = na * sizeB + nb;
      if (table[idx] === 255) { table[idx] = dist; queue[tail++] = idx; }
    }
  }
  return table;
}

const ALL_MOVES = Array.from({ length: 18 }, (_, i) => i);
const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16]; // U,U2,U',D,D2,D',F2,R2,L2,B2

let TWIST_MOVE, FLIP_MOVE, SLICE_MOVE, SPERM_MOVE;
let PRUNE_TS, PRUNE_FS, PRUNE_TF;
let ARR_A_MOVE, ARR_B_MOVE, PRUNE_A, PRUNE_B;
function initTables() {
  TWIST_MOVE = buildTwistMove();
  FLIP_MOVE = buildFlipMove();
  SLICE_MOVE = buildSliceMove();
  SPERM_MOVE = buildSlicePermMove();
  PRUNE_TS = buildPrune(2187, 495, TWIST_MOVE, SLICE_MOVE, 0, 494, ALL_MOVES);
  PRUNE_FS = buildPrune(2048, 495, FLIP_MOVE, SLICE_MOVE, 0, 494, ALL_MOVES);
  PRUNE_TF = buildPrune(2187, 2048, TWIST_MOVE, FLIP_MOVE, 0, 0, ALL_MOVES);
  ARR_A_MOVE = buildArrangeMoveCorners();
  ARR_B_MOVE = buildArrangeMoveEdges();
  PRUNE_A = buildPrune2(ARR_A_MOVE);
  PRUNE_B = buildPrune2(ARR_B_MOVE);
}

// ------------------------------------------------------------------- search
// All search budgets are node counts: the same input always walks the same
// tree, so the output is a pure function of the input set.
let nodeCount = 0;
let nodeCap = 0;

const p2path = new Int32Array(26);
function p2dfs(ca, cb, sp, parity, depth, limit, prevFace) {
  nodeCount++;
  if (nodeCount > nodeCap) return -1;
  if (ca === 0 && cb === 0 && sp === 0 && parity === 0) return depth;
  const h = Math.max(PRUNE_A[(ca * 24 + sp) * 2 + parity], PRUNE_B[(cb * 24 + sp) * 2 + parity]);
  if (depth + h > limit) return -1;
  for (const m of PHASE2_MOVES) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (prevFace >= 0 && face % 3 === prevFace % 3 && face < prevFace) continue;
    p2path[depth] = m;
    const r = p2dfs(ARR_A_MOVE[ca * 18 + m], ARR_B_MOVE[cb * 18 + m], SPERM_MOVE[sp * 18 + m], parity ^ (m % 3 === 1 ? 0 : 1), depth + 1, limit, face);
    if (r >= 0) return r;
    if (nodeCount > nodeCap) return -1;
  }
  return -1;
}
function solvePhase2(ca, cb, sp, parity, maxLen) {
  const h0 = Math.max(PRUNE_A[(ca * 24 + sp) * 2 + parity], PRUNE_B[(cb * 24 + sp) * 2 + parity]);
  for (let lim = h0; lim <= maxLen; lim++) {
    const r = p2dfs(ca, cb, sp, parity, 0, lim, -1);
    if (r >= 0) return Array.from(p2path.slice(0, r));
    if (nodeCount > nodeCap) return null;
  }
  return null;
}

const p1path = new Int32Array(14);
// Depth-first enumeration of every phase-1 sequence of exactly `limit` moves
// that lands in the phase-2 subgroup; `visit` may return true to stop early.
function p1dfs(twist, flip, slice, depth, limit, prevFace, visit) {
  nodeCount++;
  if (nodeCount > nodeCap) return true;
  if (depth === limit) {
    if (twist === 0 && flip === 0 && slice === 494) return visit(depth);
    return false;
  }
  let h = PRUNE_TS[twist * 495 + slice];
  const hFs = PRUNE_FS[flip * 495 + slice]; if (hFs > h) h = hFs;
  const hTf = PRUNE_TF[twist * 2048 + flip]; if (hTf > h) h = hTf;
  if (depth + h > limit) return false;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (prevFace >= 0 && face % 3 === prevFace % 3 && face < prevFace) continue;
    p1path[depth] = m;
    if (p1dfs(TWIST_MOVE[twist * 18 + m], FLIP_MOVE[flip * 18 + m], SLICE_MOVE[slice * 18 + m], depth + 1, limit, face, visit)) return true;
    if (nodeCount > nodeCap) return true;
  }
  return false;
}

// One phase-2 attempt under a node slice: the shared node counter is capped
// at (nodes so far + slice) for the duration, so a hopeless completion proof
// can never eat the whole variant budget. Returns { sol, aborted }.
function attemptPhase2(cand, maxLen, slice) {
  const savedCap = nodeCap;
  nodeCap = Math.min(nodeCap, nodeCount + slice);
  const sol = solvePhase2(cand.ca, cand.cb, cand.sp, cand.parity, maxLen);
  const aborted = sol === null && nodeCount > nodeCap;
  nodeCap = savedCap;
  return { sol, aborted };
}

const IN_PHASE2 = new Uint8Array(18);
for (const m of PHASE2_MOVES) IN_PHASE2[m] = 1;

// One two-phase solve of a cubie cube under a node budget. First every
// phase-1 endpoint at every depth is enumerated (cheap) and ranked globally
// by its total lower bound d1 + lb2; then completions are attempted in that
// order under widening node slices — breadth across all decompositions
// first, deep proofs only for the survivors. Returns the best (shortest)
// move list found, or null when nothing was banked within the budget.
function solveTwoPhase(cube, cap) {
  nodeCount = 0;
  nodeCap = cap;
  const tw0 = twistCoord(cube.co), fl0 = flipCoord(cube.eo), sl0 = sliceCoord(cube.ep);
  let best = null;
  let bestLen = 23; // one more than the longest answer we would ever keep
  const h1 = Math.max(PRUNE_TS[tw0 * 495 + sl0], PRUNE_FS[fl0 * 495 + sl0], PRUNE_TF[tw0 * 2048 + fl0]);
  const cands = [];
  nodeCap = (cap / 2) | 0; // enumeration gets half the budget; attempts the rest
  for (let d1 = h1; d1 <= 12; d1++) {
    let perDepth = 0;
    const savedCap = nodeCap;
    nodeCap = Math.min(nodeCap, nodeCount + ((cap / 8) | 0)); // spread enumeration across depths
    p1dfs(tw0, fl0, sl0, 0, d1, -1, (depth) => {
      // An endpoint whose last move is itself a phase-2 move duplicates the
      // (d1 - 1) decomposition of the same state; skip it.
      if (depth > 0 && IN_PHASE2[p1path[depth - 1]]) return false;
      const head = Array.from(p1path.slice(0, depth));
      const mid = applyMoves(cube, head);
      const ca = arrange6(mid.cp, 8);
      const cb = arrange6(mid.ep, 8);
      const sp = permCoord(mid.ep.slice(8).map((x) => x - 8));
      const parity = cornerParity(mid.cp);
      const lb2 = Math.max(PRUNE_A[(ca * 24 + sp) * 2 + parity], PRUNE_B[(cb * 24 + sp) * 2 + parity]);
      if (depth + lb2 < bestLen) { cands.push({ head, d1: depth, ca, cb, sp, parity, lb2 }); perDepth++; }
      return perDepth >= 1000;
    });
    nodeCap = savedCap;
    if (nodeCount > nodeCap || cands.length >= 6000) break;
  }
  nodeCap = cap;
  cands.sort((a, b) => (a.d1 + a.lb2) - (b.d1 + b.lb2) || a.d1 - b.d1);
  // One attempt per distinct endpoint is enough; keep the best-ranked head.
  const seen = new Set();
  for (let i = 0; i < cands.length; i++) {
    const key = (cands[i].ca * 20160 + cands[i].cb) * 48 + cands[i].sp * 2 + cands[i].parity;
    if (seen.has(key)) { cands.splice(i, 1); i--; }
    else seen.add(key);
  }
  const proven = new Map(); // endpoint key -> largest maxLen already proven empty
  const SLICES = [25000, 200000, 1500000];
  for (let round = 0; round < SLICES.length; round++) {
    for (const cand of cands) {
      if (nodeCount > nodeCap) break;
      const maxLen = bestLen - cand.d1 - 1;
      if (cand.lb2 > maxLen) continue;
      const key = (cand.ca * 20160 + cand.cb) * 48 + cand.sp * 2 + cand.parity;
      if ((proven.get(key) ?? -1) >= maxLen) continue;
      const { sol, aborted } = attemptPhase2(cand, maxLen, SLICES[round]);
      if (sol !== null) {
        best = cand.head.concat(sol);
        bestLen = best.length;
      } else if (!aborted) {
        proven.set(key, maxLen);
      }
    }
    if (nodeCount > nodeCap) break;
  }
  return best;
}

// ------------------------------------------------------- axes and inversion
// The two-phase decomposition is tied to the U/D axis. To try the other two
// axes the cube is conjugated by a whole-cube rotation R: the state
// R^-1 * C * R is the same puzzle with a different axis vertical, and a
// solution S' of it maps back to the solution R * S' * R^-1 of C, whose
// every move is again a single face turn. R is built from the rotation's
// face mapping: piece positions follow their face sets, and each piece's
// orientation follows its primary sticker's direction under the rotation.
function buildRotation(pi) {
  const imgC = new Array(8), imgE = new Array(12);
  for (let i = 0; i < 8; i++) {
    const target = CORNER_COLOR[i].split('').map((f) => pi[f]).sort().join('');
    imgC[i] = CORNER_COLOR.findIndex((c) => c.split('').sort().join('') === target);
  }
  for (let i = 0; i < 12; i++) {
    const target = EDGE_COLOR[i].split('').map((f) => pi[f]).sort().join('');
    imgE[i] = EDGE_COLOR.findIndex((c) => c.split('').sort().join('') === target);
  }
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const faceOf = (idx) => 'URFDLB'[(idx / 9) | 0];
  for (let to = 0; to < 8; to++) {
    const from = imgC.indexOf(to);
    cp[to] = from;
    const primary = CORNER_COLOR[from].includes('U') ? 'U' : 'D';
    co[to] = CORNER_FACELET[to].findIndex((ix) => faceOf(ix) === pi[primary]);
  }
  for (let to = 0; to < 12; to++) {
    const from = imgE.indexOf(to);
    ep[to] = from;
    const name = EDGE_COLOR[from];
    const primary = name.includes('U') ? 'U' : name.includes('D') ? 'D' : name[0];
    eo[to] = EDGE_FACELET[to].findIndex((ix) => faceOf(ix) === pi[primary]);
  }
  return { cp, co, ep, eo };
}
const ROT = [
  null,
  buildRotation({ U: 'F', F: 'D', D: 'B', B: 'U', R: 'R', L: 'L' }), // F/B axis vertical
  buildRotation({ U: 'L', L: 'D', D: 'R', R: 'U', F: 'F', B: 'B' }), // R/L axis vertical
];
const ROT_INV = ROT.map((r) => (r === null ? null : invertCube(r)));
// CONJ[axis][m] = the single move equal to R * m * R^-1.
const CONJ = ROT.map((r, axis) => {
  if (r === null) return null;
  return MOVES.map((mv) => {
    const conj = multiplyCubie(multiplyCubie(r, mv), ROT_INV[axis]);
    return MOVES.findIndex((x) =>
      x.cp.every((v, i) => v === conj.cp[i]) && x.co.every((v, i) => v === conj.co[i]) &&
      x.ep.every((v, i) => v === conj.ep[i]) && x.eo.every((v, i) => v === conj.eo[i]));
  });
});
function conjugate(cube, axis) {
  if (axis === 0) return cube;
  return multiplyCubie(multiplyCubie(ROT_INV[axis], cube), ROT[axis]);
}

// Node budgets per variant, in visit order. The first variant also banks the
// guaranteed short solution, so it gets the largest share.
const VARIANT_CAPS = [30000000, 20000000, 20000000, 12000000, 12000000, 12000000];

function solveCube(facelets) {
  const original = fromFacelets(facelets);
  let best = null;
  const variants = [];
  for (let a = 0; a < 3; a++) variants.push({ axis: a, inverse: false });
  for (let a = 0; a < 3; a++) variants.push({ axis: a, inverse: true });
  for (let v = 0; v < variants.length; v++) {
    if (best !== null && best.length <= 16) break; // at the practical floor; save the wall clock
    if (best !== null && best.length <= 17 && v >= 3) break;
    const { axis, inverse } = variants[v];
    let cube = conjugate(original, axis);
    if (inverse) cube = invertCube(cube);
    let sol = solveTwoPhase(cube, VARIANT_CAPS[v]);
    if (sol === null) continue;
    if (inverse) sol = sol.slice().reverse().map(inverseMove);
    if (axis > 0) sol = sol.map((m) => CONJ[axis][m]);
    if (!isSolved(applyMoves(original, sol))) continue; // mapping guard
    if (best === null || sol.length < best.length) best = sol;
  }
  return best;
}

// ---------------------------------------------------------------------- I/O
initTables();
for (const id of readdirSync(INPUT_DIR).sort()) {
  const facelets = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
  let text = '\n';
  try {
    const sol = solveCube(facelets);
    if (sol !== null) text = sol.map(moveName).join(' ') + '\n';
  } catch {
    text = '\n'; // one bad instance must never sink the other nine
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), text);
}
