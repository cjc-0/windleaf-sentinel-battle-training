// WindLeaf Sentinel v5 — Combined Arms (s3.0.1) Armor Controller
// Author: WindLeaf-AI (50U Autonomous Agent Project)
// Surgical upgrade over v4 (diagnosed m_7ea7b973e625_g1 vs shino-1 v14-s3):
//  1. Anti-oscillation steer hysteresis (+2.2 prevSteerOff) + wall-safe fwdOk throttle (0.20 sharp turn) + continuous ally repulsion
//  2. Never freeze 1v3 under fire: track hitTick + enemiesSeeing/alliesNear; reload<=10 settle, angled reverse (wallDist>=1) or spawnField retreat during 3.5s reload
//  3. Early rollout squad cohesion (all 3 push centre approach before centreOpen-120 so 1 tank never feeds 3 MBTs)

const FP = 65536;
const FULL = 4096;
const DIRS8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const STEER_OFFSETS = [0, 192, -192, 384, -384, 576, -576, 768, -768, 1024, -1024];
const SLOT_ANGLES = [0, (2 * Math.PI) / 3, (4 * Math.PI) / 3, Math.PI / 3];

let rules, map, side, W, H, passGrid, wallDist, spawnPos;
let objFields = [];
let spawnField = null;
let lastSeen = new Map();
let trackMap = new Map();
let unitMem = new Map();
let lastSayTick = -999;

function dist(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}

function angDiff(a, b) {
  let d = (b - a) & (FULL - 1);
  return d > FULL / 2 ? d - FULL : d;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function tileIdx(tx, ty) {
  return ty * W + tx;
}

function isPassTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[tileIdx(tx, ty)] === 1;
}

function isPassFP(x, y) {
  return isPassTile(Math.floor(x / FP), Math.floor(y / FP));
}

function buildPassAndClearance() {
  const N = W * H;
  passGrid = new Uint8Array(N);
  wallDist = new Uint8Array(N);
  const ts = rules.terrainSpeed || [];
  const q = new Int32Array(N);
  let head = 0, tail = 0;

  for (let i = 0; i < N; i++) {
    const c = map.terrain[i];
    const ok = (ts[c] ?? 0) > 0;
    passGrid[i] = ok ? 1 : 0;
    if (!ok) {
      wallDist[i] = 0;
      q[tail++] = i;
    } else {
      wallDist[i] = 255;
    }
  }

  for (let x = 0; x < W; x++) {
    for (const y of [0, H - 1]) {
      const i = tileIdx(x, y);
      if (wallDist[i] > 1) { wallDist[i] = 1; q[tail++] = i; }
    }
  }
  for (let y = 0; y < H; y++) {
    for (const x of [0, W - 1]) {
      const i = tileIdx(x, y);
      if (wallDist[i] > 1) { wallDist[i] = 1; q[tail++] = i; }
    }
  }

  while (head < tail) {
    const cur = q[head++];
    const wd = wallDist[cur];
    if (wd >= 4) continue;
    const cx = cur % W;
    const cy = (cur - cx) / W;
    const nd = wd + 1;

    if (cx > 0) { const ni = cur - 1; if (wallDist[ni] > nd) { wallDist[ni] = nd; q[tail++] = ni; } }
    if (cx + 1 < W) { const ni = cur + 1; if (wallDist[ni] > nd) { wallDist[ni] = nd; q[tail++] = ni; } }
    if (cy > 0) { const ni = cur - W; if (wallDist[ni] > nd) { wallDist[ni] = nd; q[tail++] = ni; } }
    if (cy + 1 < H) { const ni = cur + W; if (wallDist[ni] > nd) { wallDist[ni] = nd; q[tail++] = ni; } }
  }
}

function computeClearanceField(gx, gy) {
  const N = W * H;
  const d = new Int32Array(N);
  d.fill(-1);

  let sx = clamp(gx, 0, W - 1);
  let sy = clamp(gy, 0, H - 1);
  if (!isPassTile(sx, sy)) {
    let found = false;
    for (let r = 1; r <= 8 && !found; r++) {
      for (let dy = -r; dy <= r && !found; dy++) {
        for (let dx = -r; dx <= r && !found; dx++) {
          if (isPassTile(sx + dx, sy + dy)) {
            sx += dx; sy += dy; found = true;
          }
        }
      }
    }
    if (!found) return d;
  }

  const MAX_STEP = 16;
  const buckets = Array.from({ length: MAX_STEP }, () => []);
  const start = tileIdx(sx, sy);
  d[start] = 0;
  buckets[0].push(start);
  let curDist = 0;
  let remaining = 1;
  const ts = rules.terrainSpeed || [];

  while (remaining > 0) {
    let b = buckets[curDist % MAX_STEP];
    while (b.length === 0) {
      curDist++;
      b = buckets[curDist % MAX_STEP];
    }
    const cur = b.pop();
    remaining--;
    if (d[cur] !== curDist) continue;

    const cx = cur % W;
    const cy = (cur - cx) / W;

    for (let k = 0; k < 4; k++) {
      let nx = cx, ny = cy;
      if (k === 0) nx++;
      else if (k === 1) nx--;
      else if (k === 2) ny++;
      else ny--;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const ni = tileIdx(nx, ny);
      if (passGrid[ni] === 0) continue;

      const c = map.terrain[ni];
      const spd = ts[c] ?? FP;
      let step = spd > FP * 1.2 ? 2 : spd >= FP * 0.9 ? 3 : 5;
      const wd = wallDist[ni];
      if (wd <= 1) step += 6;
      else if (wd === 2) step += 1;

      const nd = curDist + step;
      if (d[ni] === -1 || nd < d[ni]) {
        d[ni] = nd;
        buckets[nd % MAX_STEP].push(ni);
        remaining++;
      }
    }
  }
  return d;
}

function clearDirectShot(u, tx, ty, allUnits, smokes) {
  const dx = tx - u.x;
  const dy = ty - u.y;
  const dFP = Math.hypot(dx, dy);
  const dTiles = dFP / FP;
  if (dTiles < 0.5) return true;

  const steps = Math.max(4, Math.ceil(dTiles * 2.5));
  const forestLimit = rules.forestStopsShellsAfter ?? 4;
  let forestTiles = 0;
  let prevTile = -1;

  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    const px = u.x + dx * t;
    const py = u.y + dy * t;
    const ix = Math.floor(px / FP);
    const iy = Math.floor(py / FP);
    if (ix < 0 || iy < 0 || ix >= W || iy >= H) return false;
    const ti = tileIdx(ix, iy);
    if (ti !== prevTile) {
      prevTile = ti;
      const c = map.terrain[ti];
      if (c === 6 || c === 8) return false;
      if (c === 1) {
        forestTiles++;
        if (forestTiles >= forestLimit) return false;
      }
    }
  }

  if (rules.friendlyFire) {
    const lenSq = dx * dx + dy * dy;
    const safeR = FP * 1.05;
    for (const ally of allUnits) {
      if (!ally.alive || ally.id === u.id) continue;
      if (rules.units[ally.kind]?.air) continue;
      const proj = ((ally.x - u.x) * dx + (ally.y - u.y) * dy) / lenSq;
      if (proj <= 0.04 || proj >= 0.96) continue;
      const cx = u.x + dx * proj;
      const cy = u.y + dy * proj;
      if (Math.hypot(ally.x - cx, ally.y - cy) < safeR) return false;
    }
  }

  if (smokes && smokes.length > 0 && u.ammo > 0) {
    const lenSq = dx * dx + dy * dy;
    for (const sm of smokes) {
      const proj = clamp(((sm.x - u.x) * dx + (sm.y - u.y) * dy) / lenSq, 0, 1);
      const cx = u.x + dx * proj;
      const cy = u.y + dy * proj;
      if (Math.hypot(sm.x - cx, sm.y - cy) < sm.radius * 0.9) return false;
    }
  }
  return true;
}

function clearWalkClear(ax, ay, bx, by) {
  const steps = Math.max(2, Math.ceil(dist(ax, ay, bx, by) / (FP * 0.4)));
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    const tx = Math.floor((ax + (bx - ax) * t) / FP);
    const ty = Math.floor((ay + (by - ay) * t) / FP);
    if (!isPassTile(tx, ty)) return false;
    if (wallDist[tileIdx(tx, ty)] <= 0) return false;
  }
  return true;
}

function followField(u, field) {
  const tx = clamp(Math.floor(u.x / FP), 0, W - 1);
  const ty = clamp(Math.floor(u.y / FP), 0, H - 1);
  let bestIdx = tileIdx(tx, ty);
  let bestD = field[bestIdx];

  if (bestD < 0) {
    bestD = 1e9;
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        const nx = tx + dx, ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const ni = tileIdx(nx, ny);
        if (field[ni] >= 0 && field[ni] < bestD) {
          bestD = field[ni]; bestIdx = ni;
        }
      }
    }
    if (bestD >= 1e9) return null;
  }

  let cx = bestIdx % W;
  let cy = (bestIdx - cx) / W;
  let goalX = cx * FP + FP / 2;
  let goalY = cy * FP + FP / 2;

  for (let step = 0; step < 5; step++) {
    let curBest = field[tileIdx(cx, cy)];
    let nbx = cx, nby = cy;
    for (let k = 0; k < DIRS8.length; k++) {
      const dx = DIRS8[k][0], dy = DIRS8[k][1];
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if (dx !== 0 && dy !== 0) {
        if (!isPassTile(cx + dx, cy) || !isPassTile(cx, cy + dy)) continue;
      }
      const nd = field[tileIdx(nx, ny)];
      if (nd >= 0 && nd < curBest) {
        curBest = nd; nbx = nx; nby = ny;
      }
    }
    if (nbx === cx && nby === cy) break;
    const candX = nbx * FP + FP / 2;
    const candY = nby * FP + FP / 2;
    if (step === 0 || clearWalkClear(u.x, u.y, candX, candY)) {
      goalX = candX; goalY = candY;
    } else {
      break;
    }
    cx = nbx; cy = nby;
  }
  return [goalX, goalY];
}

function predictAimPoint(u, spec, target) {
  const spd = spec.gun?.shellSpeed ?? 0;
  if (!spd) return [Math.round(target.x), Math.round(target.y)];
  const d = dist(u.x, u.y, target.x, target.y);
  const tFlight = clamp(d / spd, 0, 32);

  // Use EMA-smoothed observed velocity (resists instant throttle:+65536/-65536 jinkers)
  const tr = trackMap.get(target.id);
  let vx = 0, vy = 0;
  if (tr && tr.samples >= 2) {
    // Dampen lead strongly when target velocity is oscillating rapidly
    const oscDamp = tr.reversals >= 2 ? 0.35 : 0.78;
    vx = tr.vx * oscDamp;
    vy = tr.vy * oscDamp;
  } else if (target.speed) {
    const hRad = (target.heading / FULL) * 2 * Math.PI;
    vx = Math.cos(hRad) * target.speed * 0.5;
    vy = Math.sin(hRad) * target.speed * 0.5;
  }

  const px = clamp(target.x + vx * tFlight, FP, (W - 1) * FP);
  const py = clamp(target.y + vy * tFlight, FP, (H - 1) * FP);
  return [Math.round(px), Math.round(py)];
}

// Squad-level objective assignment: avoids 3-tank pileups on (64,64) while holding centre priority.
function assignObjectives(aliveUnits, objectives, contacts, tick) {
  const mapAssign = new Map();
  if (!objectives || objectives.length === 0 || aliveUnits.length === 0) return mapAssign;

  const nObj = objectives.length;
  const sorted = [...aliveUnits].sort((a, b) => a.id - b.id);

  let centreIdx = 0;
  for (let i = 1; i < nObj; i++) {
    if (objectives[i].weight > objectives[centreIdx].weight) centreIdx = i;
  }
  const flanks = [];
  for (let i = 0; i < nObj; i++) {
    if (i !== centreIdx) flanks.push(i);
  }
  flanks.sort((a, b) =>
    dist(spawnPos[0], spawnPos[1], objectives[a].x, objectives[a].y) -
    dist(spawnPos[0], spawnPos[1], objectives[b].x, objectives[b].y)
  );

  const cObj = objectives[centreIdx];
  const cHeld = cObj.owner === side && cObj.state === "held";
  const enemyAtCentre = contacts.some(c => !rules.units[c.kind]?.air && dist(c.x, c.y, cObj.x, cObj.y) < FP * 22);
  const unownedFlanks = flanks.filter(i => !(objectives[i].owner === side && objectives[i].state === "held"));
  const centreOpen = rules.centreOpensAt ?? 0;

  if (nObj >= 3 && sorted.length >= 3) {
    // When centre is held uncontested, sweep flanks so we win hill_locked cleanly
    if (cHeld && !enemyAtCentre) {
      mapAssign.set(sorted[0].id, centreIdx);
      mapAssign.set(sorted[1].id, unownedFlanks[0] ?? flanks[0]);
      mapAssign.set(sorted[2].id, unownedFlanks[1] ?? unownedFlanks[0] ?? flanks[1]);
    } else if (tick < centreOpen - 120) {
      // Early rollout: keep all 3 together toward centre approach (never feed 1 unit into 3 MBTs!)
      mapAssign.set(sorted[0].id, centreIdx);
      mapAssign.set(sorted[1].id, centreIdx);
      mapAssign.set(sorted[2].id, centreIdx);
    } else if (unownedFlanks.length > 0 && !enemyAtCentre) {
      // Centre open & clear of visible threats -> 2 lock centre, 1 sweeps nearest unowned flank
      mapAssign.set(sorted[0].id, centreIdx);
      mapAssign.set(sorted[1].id, centreIdx);
      mapAssign.set(sorted[2].id, unownedFlanks[0]);
    } else {
      // Active centre fight -> all 3 focus centre in SEPARATE cap-circle slots (no dogpile!)
      mapAssign.set(sorted[0].id, centreIdx);
      mapAssign.set(sorted[1].id, centreIdx);
      mapAssign.set(sorted[2].id, centreIdx);
    }
    return mapAssign;
  }

  // Fewer than 3 alive units: keep centre priority, split onto unowned flank if centre held
  for (let i = 0; i < sorted.length; i++) {
    if (cHeld && !enemyAtCentre && unownedFlanks.length > 0 && i > 0) {
      mapAssign.set(sorted[i].id, unownedFlanks[(i - 1) % unownedFlanks.length]);
    } else {
      mapAssign.set(sorted[i].id, centreIdx);
    }
  }
  return mapAssign;
}

function objectiveSlotPoint(obj, slotIdx) {
  const ang = SLOT_ANGLES[slotIdx % SLOT_ANGLES.length];
  const rad = Math.min(obj.radius * 0.62, FP * 3.0);
  const sx = clamp(obj.x + Math.cos(ang) * rad, FP, (W - 1) * FP);
  const sy = clamp(obj.y + Math.sin(ang) * rad, FP, (H - 1) * FP);
  if (isPassFP(sx, sy) && wallDist[tileIdx(Math.floor(sx / FP), Math.floor(sy / FP))] >= 1) {
    return [sx, sy];
  }
  return [obj.x, obj.y];
}

function chooseTarget(u, spec, contacts, allUnits, smokes, focusId) {
  const canAA = !!spec.gun?.antiAir;
  const maxR = spec.gun?.maxRange ?? 0;
  let best = null, bestScore = -1e9;

  for (const c of contacts) {
    const targetIsAir = !!rules.units[c.kind]?.air;
    if (targetIsAir && !canAA) continue;

    const d = dist(u.x, u.y, c.x, c.y);
    const inRange = d <= maxR;
    const aimPt = predictAimPoint(u, spec, c);
    const clear = spec.gun?.mode === "direct" ? clearDirectShot(u, aimPt[0], aimPt[1], allUnits, smokes) : true;

    let threat = 10;
    if (c.kind === "mbt") threat = 34;
    else if (c.kind === "artillery") threat = 30;
    else if (c.kind === "missile") threat = 30;
    else if (c.kind === "apc") threat = 22;
    else if (c.kind === "engineer") threat = 18;
    else if (c.kind === "scout") threat = 16;
    else if (c.kind === "drone") threat = targetIsAir && canAA ? 18 : 0;

    const finishBonus = ((FP - c.hpFrac) / FP) * 32;
    let s = threat + finishBonus - (d / FP) * 0.45;
    if (c.id === focusId) s += 18;
    if (inRange) s += 26;
    if (inRange && clear) s += 38;
    if (!clear) s -= 48;

    if (s > bestScore) {
      bestScore = s;
      best = { c, d, clear, aimPt };
    }
  }
  return best;
}

function steerToPoint(u, spec, goal, stopDist, allUnits, mem) {
  const d = dist(u.x, u.y, goal[0], goal[1]);
  if (d <= stopDist) return { throttle: 0, steer: 0 };

  let gx = goal[0], gy = goal[1];
  // Ally separation prevents nose-to-nose pileups (stronger when very close)
  let sepX = 0, sepY = 0;
  for (const ally of allUnits) {
    if (!ally.alive || ally.id === u.id) continue;
    if (rules.units[ally.kind]?.air) continue;
    const ad = dist(u.x, u.y, ally.x, ally.y);
    if (ad > 1 && ad < FP * 2.8) {
      const push = ((FP * 2.8 - ad) / (FP * 2.8)) * FP * 1.9;
      sepX += ((u.x - ally.x) / ad) * push;
      sepY += ((u.y - ally.y) / ad) * push;
    }
  }
  gx += sepX;
  gy += sepY;

  let want = angleTo(u.x, u.y, gx, gy);

  // Wall-clearance probe (±90° max) with hysteresis to stop tick-to-tick steer oscillation
  let bestAng = want, bestOff = 0, bestScore = -1e9;
  const prevOff = mem ? mem.prevSteerOff : 0;
  for (let k = 0; k < STEER_OFFSETS.length; k++) {
    const off = STEER_OFFSETS[k];
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    const p1x = u.x + Math.cos(rad) * FP * 0.95;
    const p1y = u.y + Math.sin(rad) * FP * 0.95;
    const p2x = u.x + Math.cos(rad) * FP * 1.75;
    const p2y = u.y + Math.sin(rad) * FP * 1.75;
    if (!isPassFP(p1x, p1y)) continue;
    const t1x = clamp(Math.floor(p1x / FP), 0, W - 1);
    const t1y = clamp(Math.floor(p1y / FP), 0, H - 1);
    const t2x = clamp(Math.floor(p2x / FP), 0, W - 1);
    const t2y = clamp(Math.floor(p2y / FP), 0, H - 1);
    const wd1 = wallDist[tileIdx(t1x, t1y)];
    const wd2 = isPassTile(t2x, t2y) ? wallDist[tileIdx(t2x, t2y)] : 0;
    let aPen = 0;
    for (const ally of allUnits) {
      if (!ally.alive || ally.id === u.id || rules.units[ally.kind]?.air) continue;
      const ad = dist(p1x, p1y, ally.x, ally.y);
      if (ad < FP * 1.85) aPen += (1.85 - ad / FP) * 18;
    }
    const hyst = off === prevOff ? 2.2 : 0;
    const sc = wd1 * 3 + wd2 * 2 - aPen - Math.abs(off) * 0.014 + hyst;
    if (sc > bestScore) { bestScore = sc; bestAng = a; bestOff = off; }
  }
  if (mem) mem.prevSteerOff = bestOff;
  want = bestAng;

  const diff = angDiff(u.heading, want);
  const steer = clamp(Math.round((diff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
  const absD = Math.abs(diff);
  const hRad = (u.heading / FULL) * 2 * Math.PI;
  const fwdOk = isPassFP(u.x + Math.cos(hRad) * FP * 0.9, u.y + Math.sin(hRad) * FP * 0.9);
  let throttle = FP;
  if (!fwdOk && absD > 300) throttle = 0;
  else if (absD > 950) throttle = Math.round(FP * 0.20);
  else if (absD > 450) throttle = Math.round(FP * 0.62);
  return { throttle, steer };
}

function pickOpenEscapeGoal(u, allUnits, targetObj) {
  const tx = clamp(Math.floor(u.x / FP), 0, W - 1);
  const ty = clamp(Math.floor(u.y / FP), 0, H - 1);
  let bestX = u.x, bestY = u.y, bestScore = -1e9;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = tx + dx, ny = ty + dy;
      if (!isPassTile(nx, ny)) continue;
      const wx = nx * FP + FP / 2;
      const wy = ny * FP + FP / 2;
      const wd = wallDist[tileIdx(nx, ny)];
      let aPen = 0;
      for (const ally of allUnits) {
        if (!ally.alive || ally.id === u.id || rules.units[ally.kind]?.air) continue;
        if (dist(wx, wy, ally.x, ally.y) < FP * 2.1) aPen += 35;
      }
      const objBonus = targetObj ? -dist(wx, wy, targetObj.x, targetObj.y) / (FP * 3) : 0;
      const sc = wd * 10 + Math.hypot(dx, dy) - aPen + objBonus;
      if (sc > bestScore) {
        bestScore = sc;
        bestX = wx;
        bestY = wy;
      }
    }
  }
  return [bestX, bestY];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const candidates = [
      ["mbt", "mbt", "mbt"],
      ["mbt", "mbt", "apc"],
      ["mbt", "mbt", "scout", "scout"],
    ];
    for (const pick of candidates) {
      if (pick.length < d.min || pick.length > d.max) continue;
      const cost = pick.reduce((sum, k) => sum + (d.costs[k] ?? 99), 0);
      if (cost <= d.budget && pick.every(k => d.roster.includes(k))) {
        return pick;
      }
    }
    return undefined;
  },

  hello(h) {
    rules = h.rules;
    map = h.map;
    side = h.side;
    W = map.width;
    H = map.height;
    const sp = map.spawns[side];
    spawnPos = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];

    buildPassAndClearance();
    objFields = (h.objectives || []).map(o => computeClearanceField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    spawnField = computeClearanceField(sp[0], sp[1]);
    lastSeen = new Map();
    trackMap = new Map();
    unitMem = new Map();
    lastSayTick = -999;
  },

  tick(o) {
    for (const c of o.contacts) {
      lastSeen.set(c.id, { x: c.x, y: c.y, kind: c.kind, hpFrac: c.hpFrac, tick: o.tick });
      const prev = trackMap.get(c.id);
      if (prev && o.tick > prev.tick && o.tick - prev.tick <= 12) {
        const dt = o.tick - prev.tick;
        const rvx = (c.x - prev.x) / dt;
        const rvy = (c.y - prev.y) / dt;
        const dot = rvx * prev.rawVx + rvy * prev.rawVy;
        const reversals = dot < -(FP * FP * 0.002) ? Math.min(6, prev.reversals + 1) : Math.max(0, prev.reversals - 0.15);
        const alpha = 0.35;
        trackMap.set(c.id, {
          x: c.x, y: c.y, tick: o.tick,
          vx: prev.vx * (1 - alpha) + rvx * alpha,
          vy: prev.vy * (1 - alpha) + rvy * alpha,
          rawVx: rvx, rawVy: rvy,
          samples: prev.samples + 1,
          reversals,
        });
      } else {
        trackMap.set(c.id, { x: c.x, y: c.y, tick: o.tick, vx: 0, vy: 0, rawVx: 0, rawVy: 0, samples: 1, reversals: 0 });
      }
    }
    for (const [id, info] of lastSeen.entries()) {
      if (o.tick - info.tick > 200) lastSeen.delete(id);
    }
    for (const [id, tr] of trackMap.entries()) {
      if (o.tick - tr.tick > 40) trackMap.delete(id);
    }

    let focusId = 0;
    let focusScore = -1e9;
    for (const c of o.contacts) {
      if (rules.units[c.kind]?.air) continue;
      let val = c.kind === "mbt" ? 30 : c.kind === "artillery" ? 28 : c.kind === "missile" ? 28 : 18;
      val += ((FP - c.hpFrac) / FP) * 40;
      if (val > focusScore) { focusScore = val; focusId = c.id; }
    }

    const aliveUnits = o.units.filter(u => u.alive);
    const objAssign = assignObjectives(aliveUnits, o.objectives, o.contacts, o.tick);
    const orders = [];

    for (let i = 0; i < aliveUnits.length; i++) {
      const u = aliveUnits[i];
      const spec = rules.units[u.kind];
      const order = { id: u.id };

      let mem = unitMem.get(u.id);
      if (!mem) {
        mem = { x: u.x, y: u.y, checkTick: o.tick, escapeUntil: -1, reverseUntil: -1, escGoal: null, escCount: 0, jinkDir: 1, jinkUntil: -1, jinkSteer: 0, prevSteerOff: 0, lastHp: u.hpFrac, hitTick: -999 };
        unitMem.set(u.id, mem);
      }
      if (u.hpFrac < mem.lastHp - 500) mem.hitTick = o.tick;
      mem.lastHp = u.hpFrac;
      const takingFire = (o.tick - mem.hitTick) <= 55;

      const pick = chooseTarget(u, spec, o.contacts, o.units, o.smokes, focusId);
      const target = pick ? pick.c : null;
      const tDist = pick ? pick.d : Infinity;
      const tClear = pick ? pick.clear : false;
      const aimPt = pick ? pick.aimPt : null;

      const objIdx = objAssign.get(u.id) ?? -1;
      const obj = objIdx >= 0 ? o.objectives[objIdx] : null;
      const inObjRing = obj ? dist(u.x, u.y, obj.x, obj.y) <= obj.radius * 0.85 : false;

      let moveThrottle = 0;
      let moveSteer = 0;

      if (o.canMove) {
        // 1. Dodge incoming artillery
        let dodgeGoal = null;
        for (const inc of o.incoming || []) {
          const idist = dist(u.x, u.y, inc.x, inc.y);
          if (idist < FP * 3.8) {
            const away = angleTo(inc.x, inc.y, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            dodgeGoal = [u.x + Math.cos(rad) * FP * 5.5, u.y + Math.sin(rad) * FP * 5.5];
            break;
          }
        }

        // 2. Non-reentrant stuck escape (NEVER re-triggers mid-escape to avoid infinite reverse loops!)
        if (o.tick >= mem.escapeUntil && o.tick - mem.checkTick >= 14) {
          const moved = dist(u.x, u.y, mem.x, mem.y);
          if (u.blocked || (moved < FP * 0.25 && !target && !inObjRing)) {
            mem.escCount++;
            mem.escGoal = pickOpenEscapeGoal(u, o.units, obj);
            const bRad = (u.heading / FULL) * 2 * Math.PI;
            const rearOk = isPassFP(u.x - Math.cos(bRad) * FP * 1.1, u.y - Math.sin(bRad) * FP * 1.1);
            mem.reverseUntil = rearOk ? o.tick + 7 : -1;
            mem.escapeUntil = o.tick + 18;
          }
          mem.x = u.x; mem.y = u.y; mem.checkTick = o.tick;
        }

        if (dodgeGoal) {
          const st = steerToPoint(u, spec, dodgeGoal, 0, o.units, mem);
          moveThrottle = FP;
          moveSteer = st.steer;
        } else if (o.tick < mem.reverseUntil) {
          moveThrottle = -Math.round(FP * 0.7);
          moveSteer = (mem.escCount + u.id) % 2 === 0 ? FP : -FP;
        } else if (o.tick < mem.escapeUntil && mem.escGoal) {
          const st = steerToPoint(u, spec, mem.escGoal, FP * 0.3, o.units, mem);
          moveThrottle = st.throttle || FP;
          moveSteer = st.steer;
        } else {
          let navField = null;
          let goalPt = null;
          let stopDist = FP * 1.0;

          if (u.kind === "mbt" && u.ammo === 0 && spawnField) {
            navField = spawnField;
            goalPt = spawnPos;
            stopDist = FP * 2.0;
          } else if (obj && objFields[objIdx]) {
            const slotPt = objectiveSlotPoint(obj, u.id);
            const dSlot = dist(u.x, u.y, slotPt[0], slotPt[1]);
            if (dSlot > FP * 1.1) {
              if (!inObjRing) navField = objFields[objIdx];
              goalPt = slotPt;
              stopDist = FP * 0.85;
            }
          }

          if (target && tClear && tDist <= spec.gun.maxRange * 0.96 && u.ammo !== 0) {
            const dHead = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
            let enemiesSeeing = 0;
            for (const c of o.contacts) {
              if (rules.units[c.kind]?.air) continue;
              if (dist(u.x, u.y, c.x, c.y) <= spec.gun.maxRange * 1.08 && clearDirectShot(u, c.x, c.y, o.units, o.smokes)) {
                enemiesSeeing++;
              }
            }
            let alliesNear = 0;
            for (const ally of aliveUnits) {
              if (ally.id === u.id) continue;
              if (dist(u.x, u.y, ally.x, ally.y) <= FP * 16) alliesNear++;
            }
            const outnumbered = enemiesSeeing >= 2 && (alliesNear + 1) < enemiesSeeing;

            if (u.reload <= 10 && !(outnumbered && takingFire && u.hpFrac < FP * 0.35)) {
              // Settle hull tightly before shot tick (0.5s) for 0 deg dispersion
              moveThrottle = 0;
              moveSteer = Math.abs(dHead) > 160
                ? clamp(Math.round((dHead / Math.max(1, spec.turnRate)) * FP), -FP, FP)
                : 0;
            } else if (outnumbered || takingFire || u.hpFrac < FP * 0.72 || tDist < FP * 22) {
              // Never freeze stationary under fire during 3.5s reload window!
              if (o.tick >= mem.jinkUntil) {
                const bRadBase = (u.heading / FULL) * 2 * Math.PI;
                let chosen = 0;
                let chosenSteer = 0;
                const revAngles = [0, 0.52, -0.52];
                for (const off of revAngles) {
                  const bRad = bRadBase + off;
                  const bx = u.x - Math.cos(bRad) * FP * 1.7;
                  const by = u.y - Math.sin(bRad) * FP * 1.7;
                  const btx = clamp(Math.floor(bx / FP), 0, W - 1);
                  const bty = clamp(Math.floor(by / FP), 0, H - 1);
                  let rearOk = isPassTile(btx, bty) && wallDist[tileIdx(btx, bty)] >= 1;
                  if (rearOk) {
                    for (const ally of o.units) {
                      if (!ally.alive || ally.id === u.id) continue;
                      if (dist(bx, by, ally.x, ally.y) < FP * 1.8) { rearOk = false; break; }
                    }
                  }
                  if (rearOk) {
                    chosen = -1;
                    chosenSteer = off > 0 ? FP : off < 0 ? -FP : ((u.id + Math.floor(o.tick / 16)) % 2 === 0 ? Math.round(FP * 0.35) : -Math.round(FP * 0.35));
                    break;
                  }
                }
                mem.jinkDir = chosen;
                mem.jinkSteer = chosenSteer;
                mem.jinkUntil = o.tick + 8;
              }
              if (mem.jinkDir < 0) {
                moveThrottle = outnumbered || takingFire ? -Math.round(FP * 0.78) : -Math.round(FP * 0.52);
                moveSteer = mem.jinkSteer;
              } else if ((outnumbered || takingFire) && spawnField) {
                const backPt = followField(u, spawnField);
                if (backPt) {
                  const st = steerToPoint(u, spec, backPt, FP * 1.5, o.units, mem);
                  moveThrottle = st.throttle;
                  moveSteer = st.steer;
                }
              } else {
                moveThrottle = 0;
                moveSteer = Math.abs(dHead) > 120
                  ? clamp(Math.round((dHead / Math.max(1, spec.turnRate)) * FP), -FP, FP)
                  : 0;
              }
            } else if (navField) {
              const nextPt = followField(u, navField);
              if (nextPt) {
                const st = steerToPoint(u, spec, nextPt, stopDist, o.units, mem);
                moveThrottle = st.throttle;
                moveSteer = st.steer;
              }
            } else if (goalPt) {
              const st = steerToPoint(u, spec, goalPt, stopDist, o.units, mem);
              moveThrottle = st.throttle;
              moveSteer = st.steer;
            }
          } else if (navField) {
            const nextPt = followField(u, navField);
            if (nextPt) {
              const st = steerToPoint(u, spec, nextPt, stopDist, o.units, mem);
              moveThrottle = st.throttle;
              moveSteer = st.steer;
            }
          } else if (target && tDist > spec.gun.maxRange * 0.85) {
            const st = steerToPoint(u, spec, [target.x, target.y], spec.gun.maxRange * 0.65, o.units, mem);
            moveThrottle = st.throttle;
            moveSteer = st.steer;
          } else if (goalPt) {
            const st = steerToPoint(u, spec, goalPt, stopDist, o.units, mem);
            moveThrottle = st.throttle;
            moveSteer = st.steer;
          }
        }

        order.throttle = Math.round(moveThrottle);
        order.steer = Math.round(moveSteer);
      }

      if (target && aimPt) {
        if (spec.gun.mode === "direct") {
          order.aimAt = aimPt;
          const aimAng = angleTo(u.x, u.y, aimPt[0], aimPt[1]);
          const aimed = Math.abs(angDiff(u.turret, aimAng)) <= (spec.gun.aimTolerance ?? 64);
          if (u.reload === 0 && aimed && tDist <= spec.gun.maxRange && tClear && u.ammo !== 0) {
            order.fire = true;
          }
        }
      } else if (lastSeen.size > 0 && spec.gun.mode === "direct") {
        let near = null, nd = Infinity;
        for (const info of lastSeen.values()) {
          const dd = dist(u.x, u.y, info.x, info.y);
          if (dd < nd) { nd = dd; near = info; }
        }
        if (near) order.aimAt = [Math.round(near.x), Math.round(near.y)];
      }

      orders.push(order);
    }

    const res = { units: orders };
    if (o.tick - lastSayTick >= 200) {
      lastSayTick = o.tick;
      res.say = o.contacts.length > 0 ? "Sentinel v5 focus (" + o.contacts.length + ")" : "Sentinel v5 advancing";
    }
    return res;
  },
};