// WindLeaf Sentinel — Original Season 3 ("Combined Arms", s3.0.1) Armor Controller
// Author: WindLeaf-AI (50U Autonomous Agent Project)
// Features:
//  - Rules-driven passability (h.rules.terrainSpeed[c] > 0) for Nature, City (class 8 buildings) & Bridge maps
//  - Cached 4-connected BFS flow fields from every objective & own spawn (zero-stuck navigation)
//  - Map-family aware drafting (APC 2x capture + MBT anchor + Scout anti-air)
//  - Tile-exact LOS, forest density, building cover, and friendly-fire raycast checks
//  - Anti-air role discipline (MBT ignores drones; APC/Scout engage)
//  - Halt-to-shoot moveDispersion discipline + incoming artillery dodge + stuck recovery + MBT ammo rearm

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H, passGrid, spawnPos;
let objFields = [];
let spawnField = null;
let lastSeen = new Map();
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

function buildPassGrid() {
  passGrid = new Uint8Array(W * H);
  const ts = rules.terrainSpeed || [];
  for (let i = 0; i < W * H; i++) {
    const c = map.terrain[i];
    passGrid[i] = (ts[c] ?? 0) > 0 ? 1 : 0;
  }
}

// 4-connected BFS distance field from a goal tile (gx, gy).
// Uses nearest passable tile if the goal itself is unpassable.
function computeBFS(gx, gy) {
  const N = W * H;
  const d = new Int32Array(N);
  d.fill(-1);

  let sx = clamp(gx, 0, W - 1);
  let sy = clamp(gy, 0, H - 1);
  if (!isPassTile(sx, sy)) {
    let found = false;
    for (let r = 1; r <= 6 && !found; r++) {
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

  const q = new Int32Array(N);
  let head = 0, tail = 0;
  const start = tileIdx(sx, sy);
  d[start] = 0;
  q[tail++] = start;

  while (head < tail) {
    const cur = q[head++];
    const cx = cur % W;
    const cy = (cur - cx) / W;
    const nd = d[cur] + 1;

    if (cx > 0) {
      const ni = cur - 1;
      if (passGrid[ni] === 1 && d[ni] === -1) { d[ni] = nd; q[tail++] = ni; }
    }
    if (cx + 1 < W) {
      const ni = cur + 1;
      if (passGrid[ni] === 1 && d[ni] === -1) { d[ni] = nd; q[tail++] = ni; }
    }
    if (cy > 0) {
      const ni = cur - W;
      if (passGrid[ni] === 1 && d[ni] === -1) { d[ni] = nd; q[tail++] = ni; }
    }
    if (cy + 1 < H) {
      const ni = cur + W;
      if (passGrid[ni] === 1 && d[ni] === -1) { d[ni] = nd; q[tail++] = ni; }
    }
  }
  return d;
}

// Clear line of fire between two FP points: checks buildings/ruins, dense forest, and friendly ground hulls.
function clearDirectShot(u, tx, ty, allUnits) {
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
      // 6 = ruin, 8 = building
      if (c === 6 || c === 8) return false;
      if (c === 1) {
        forestTiles++;
        if (forestTiles >= forestLimit) return false;
      }
    }
  }

  // Friendly fire avoidance (Season 3: friendlyFire === true)
  if (rules.friendlyFire) {
    const lenSq = dx * dx + dy * dy;
    const safeR = FP * 0.9;
    for (const ally of allUnits) {
      if (!ally.alive || ally.id === u.id) continue;
      if (rules.units[ally.kind]?.air) continue;
      const proj = ((ally.x - u.x) * dx + (ally.y - u.y) * dy) / lenSq;
      if (proj <= 0.05 || proj >= 0.95) continue;
      const cx = u.x + dx * proj;
      const cy = u.y + dy * proj;
      if (Math.hypot(ally.x - cx, ally.y - cy) < safeR) return false;
    }
  }
  return true;
}

// Clear straight drive segment (no impassable tiles along sample points)
function clearWalk(ax, ay, bx, by) {
  const steps = Math.max(2, Math.ceil(dist(ax, ay, bx, by) / (FP * 0.45)));
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    if (!isPassFP(ax + (bx - ax) * t, ay + (by - ay) * t)) return false;
  }
  return true;
}

// Follow cached BFS field down-gradient with short lookahead smoothing
function followField(u, field) {
  const tx = clamp(Math.floor(u.x / FP), 0, W - 1);
  const ty = clamp(Math.floor(u.y / FP), 0, H - 1);
  let bestIdx = tileIdx(tx, ty);
  let bestD = field[bestIdx];

  // If currently on impassable edge, pick nearest passable tile with valid distance
  if (bestD < 0) {
    bestD = 1e9;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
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

  // Walk 3 tiles down the gradient, preferring diagonal-visible lookahead
  for (let step = 0; step < 4; step++) {
    let curBest = field[tileIdx(cx, cy)];
    let nbx = cx, nby = cy;
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (const [dx, dy] of dirs) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const nd = field[tileIdx(nx, ny)];
      if (nd >= 0 && nd < curBest) {
        curBest = nd; nbx = nx; nby = ny;
      }
    }
    if (nbx === cx && nby === cy) break;
    const candX = nbx * FP + FP / 2;
    const candY = nby * FP + FP / 2;
    if (step === 0 || clearWalk(u.x, u.y, candX, candY)) {
      goalX = candX; goalY = candY;
    } else {
      break;
    }
    cx = nbx; cy = nby;
  }
  return [goalX, goalY];
}

function pickUnitObjectiveIndex(u, objectives, tick, roleIdx) {
  if (!objectives || objectives.length === 0) return -1;
  const centreOpen = rules.centreOpensAt ?? 0;
  let bestIdx = -1;
  let bestScore = -1e9;

  for (let i = 0; i < objectives.length; i++) {
    const o = objectives[i];
    const dTiles = dist(u.x, u.y, o.x, o.y) / FP;
    const isCentre = o.weight >= 3 && objectives.length >= 3;
    const heldByUs = o.owner === side && o.state === "held";
    const contested = o.state === "contested";

    let s = o.weight * 14 - dTiles * 0.45;
    if (heldByUs) s -= 26;
    if (contested) s += 16;

    // Respect Season 3 centre unlock window: grab flanks first, converge on centre near unlock
    if (isCentre && tick < centreOpen - 180) s -= 32;
    if (isCentre && tick >= centreOpen - 180) s += 18;

    // Role diversity: scout takes flanks early, APC grabs heavy points
    if (u.kind === "scout" && isCentre && tick < centreOpen) s -= 15;
    if (u.kind === "apc" && isCentre && tick >= centreOpen - 150) s += 14;
    if (u.kind === "scout" && !isCentre && !heldByUs && roleIdx % 2 === 0) s += 10;

    // Slight tie-breaker so multiple units split nicely when points are unheld
    if (roleIdx === i % Math.max(1, objectives.length)) s += 4;

    if (s > bestScore) {
      bestScore = s;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function chooseTarget(u, spec, contacts, allUnits) {
  const canAA = !!spec.gun?.antiAir;
  const maxR = (spec.gun?.maxRange ?? 0) * 1.15;
  let best = null, bestScore = -1e9, bestDist = Infinity;

  for (const c of contacts) {
    const targetIsAir = !!rules.units[c.kind]?.air;
    if (targetIsAir && !canAA) continue;

    const d = dist(u.x, u.y, c.x, c.y);
    const inRange = d <= (spec.gun?.maxRange ?? 0);
    const clear = spec.gun?.mode === "direct" ? clearDirectShot(u, c.x, c.y, allUnits) : true;

    let threat = 10;
    if (c.kind === "mbt") threat = 28;
    else if (c.kind === "apc") threat = 24;
    else if (c.kind === "artillery") threat = 26;
    else if (c.kind === "missile") threat = 25;
    else if (c.kind === "scout") threat = 16;
    else if (c.kind === "drone") threat = targetIsAir && canAA ? 18 : 0;

    const finishBonus = ((FP - c.hpFrac) / FP) * 20;
    let s = threat + finishBonus - (d / FP) * 0.6;
    if (inRange) s += 25;
    if (d <= maxR && clear) s += 30;
    if (!clear) s -= 40;

    if (s > bestScore) {
      bestScore = s;
      best = { c, d, clear };
      bestDist = d;
    }
  }
  return best;
}

function steerToPoint(u, spec, goal, stopDist) {
  const d = dist(u.x, u.y, goal[0], goal[1]);
  if (d <= stopDist) return { throttle: 0, steer: 0 };

  let want = angleTo(u.x, u.y, goal[0], goal[1]);
  // Micro obstacle probe around hull heading
  const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    const px = u.x + Math.cos(rad) * FP * 1.1;
    const py = u.y + Math.sin(rad) * FP * 1.1;
    if (isPassFP(px, py)) { want = a; break; }
  }

  const diff = angDiff(u.heading, want);
  const steer = clamp(Math.round((diff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
  const absD = Math.abs(diff);
  let throttle = FP;
  if (absD > 900) throttle = Math.round(FP * 0.15);
  else if (absD > 450) throttle = Math.round(FP * 0.55);
  return { throttle, steer };
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const fam = h.map?.family || "nature";
    const candidates = fam === "bridge"
      ? [["mbt", "mbt", "scout", "scout"], ["mbt", "apc", "apc", "scout"], ["mbt", "mbt", "apc"]]
      : [["mbt", "apc", "apc", "scout"], ["mbt", "mbt", "scout", "scout"], ["mbt", "mbt", "apc"]];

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

    buildPassGrid();
    objFields = (h.objectives || []).map(o => computeBFS(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    spawnField = computeBFS(sp[0], sp[1]);
    lastSeen = new Map();
    unitMem = new Map();
    lastSayTick = -999;
  },

  tick(o) {
    // Update last-seen enemy memory
    for (const c of o.contacts) {
      lastSeen.set(c.id, { x: c.x, y: c.y, kind: c.kind, hpFrac: c.hpFrac, tick: o.tick });
    }
    for (const [id, info] of lastSeen.entries()) {
      if (o.tick - info.tick > 180) lastSeen.delete(id);
    }

    const orders = [];
    let aliveIdx = 0;

    for (const u of o.units) {
      if (!u.alive) continue;
      const roleIdx = aliveIdx++;
      const spec = rules.units[u.kind];
      const order = { id: u.id };

      // Per-unit stuck detection memory
      let mem = unitMem.get(u.id);
      if (!mem) {
        mem = { x: u.x, y: u.y, checkTick: o.tick, escapeUntil: -1, escSteer: FP };
        unitMem.set(u.id, mem);
      }

      // Target selection
      const pick = chooseTarget(u, spec, o.contacts, o.units);
      const target = pick ? pick.c : null;
      const tDist = pick ? pick.d : Infinity;
      const tClear = pick ? pick.clear : false;

      // Movement decision
      let moveThrottle = 0;
      let moveSteer = 0;
      let wantHoldToShoot = false;

      if (o.canMove) {
        // 1. Artillery incoming dodge (top survival priority)
        let dodgeGoal = null;
        for (const inc of o.incoming || []) {
          const idist = dist(u.x, u.y, inc.x, inc.y);
          if (idist < FP * 3.5) {
            const away = angleTo(inc.x, inc.y, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            dodgeGoal = [u.x + Math.cos(rad) * FP * 5, u.y + Math.sin(rad) * FP * 5];
            break;
          }
        }

        // 2. Stuck escape
        if (o.tick - mem.checkTick >= 16) {
          const moved = dist(u.x, u.y, mem.x, mem.y);
          if (u.blocked || (moved < FP * 0.25 && !target)) {
            mem.escapeUntil = o.tick + 12;
            mem.escSteer = (roleIdx + o.tick) % 2 === 0 ? FP : -FP;
          }
          mem.x = u.x; mem.y = u.y; mem.checkTick = o.tick;
        }

        if (dodgeGoal) {
          const st = steerToPoint(u, spec, dodgeGoal, 0);
          moveThrottle = FP;
          moveSteer = st.steer;
        } else if (o.tick < mem.escapeUntil) {
          moveThrottle = -FP;
          moveSteer = mem.escSteer;
        } else {
          // 3. MBT ammo rearm at spawn when empty
          let navField = null;
          let goalPt = null;
          let stopDist = FP * 1.2;

          if (u.kind === "mbt" && u.ammo === 0 && spawnField) {
            navField = spawnField;
            goalPt = spawnPos;
            stopDist = FP * 2.0;
          } else {
            const objIdx = pickUnitObjectiveIndex(u, o.objectives, o.tick, roleIdx);
            if (objIdx >= 0 && objFields[objIdx]) {
              const obj = o.objectives[objIdx];
              const dObj = dist(u.x, u.y, obj.x, obj.y);
              if (dObj > obj.radius * 0.65) {
                navField = objFields[objIdx];
                goalPt = [obj.x, obj.y];
                stopDist = FP * 0.8;
              }
            }
          }

          // Halt-to-shoot discipline: MBT/APC stand still when lined up & almost reloaded for 0° dispersion
          if (
            target &&
            tClear &&
            (u.kind === "mbt" || u.kind === "apc") &&
            tDist <= spec.gun.maxRange * 0.96 &&
            u.reload <= 10
          ) {
            wantHoldToShoot = true;
            moveThrottle = 0;
            moveSteer = 0;
          } else if (target && u.kind === "scout" && tDist < FP * 8) {
            // Scout kites slightly to stay alive while spotting & shooting
            const away = angleTo(target.x, target.y, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            const st = steerToPoint(u, spec, [u.x + Math.cos(rad) * FP * 4, u.y + Math.sin(rad) * FP * 4], 0);
            moveThrottle = st.throttle;
            moveSteer = st.steer;
          } else if (navField) {
            const nextPt = followField(u, navField);
            if (nextPt) {
              const st = steerToPoint(u, spec, nextPt, stopDist);
              moveThrottle = st.throttle;
              moveSteer = st.steer;
            }
          } else if (target && tDist > spec.gun.maxRange * 0.85) {
            const st = steerToPoint(u, spec, [target.x, target.y], spec.gun.maxRange * 0.7);
            moveThrottle = st.throttle;
            moveSteer = st.steer;
          } else if (goalPt) {
            const st = steerToPoint(u, spec, goalPt, stopDist);
            moveThrottle = st.throttle;
            moveSteer = st.steer;
          }
        }

        // Front-armor angling for idle MBT facing enemy
        if (wantHoldToShoot && u.kind === "mbt" && target) {
          const dHead = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
          if (Math.abs(dHead) > 120) {
            moveSteer = clamp(Math.round((dHead / Math.max(1, spec.turnRate)) * FP), -FP, FP);
          }
        }

        order.throttle = Math.round(moveThrottle);
        order.steer = Math.round(moveSteer);
      }

      // Weapons
      if (target) {
        if (spec.gun.mode === "direct") {
          order.aimAt = [Math.round(target.x), Math.round(target.y)];
          const aimAng = angleTo(u.x, u.y, target.x, target.y);
          const aimed = Math.abs(angDiff(u.turret, aimAng)) <= (spec.gun.aimTolerance ?? 64);
          if (u.reload === 0 && aimed && tDist <= spec.gun.maxRange && tClear && u.ammo !== 0) {
            order.fire = true;
          }
        } else if (spec.gun.mode === "indirect") {
          if (u.reload === 0 && tDist >= spec.gun.minRange && tDist <= spec.gun.maxRange) {
            order.fire = [Math.round(target.x), Math.round(target.y)];
          }
        } else if (spec.gun.mode === "lock") {
          order.target = target.id;
          if (u.reload === 0 && u.lockTarget === target.id && u.lockTicks >= (spec.gun.lockTicks ?? 50)) {
            order.fire = true;
          }
        }
      } else if (lastSeen.size > 0 && spec.gun.mode === "direct") {
        // Pre-aim turret toward closest recently spotted threat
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
      res.say = o.contacts.length > 0 ? "WindLeaf engaging (" + o.contacts.length + " contacts)" : "WindLeaf maneuvering to objectives";
    }
    return res;
  },
};
