const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
const WORLD = { w: canvas.width, h: canvas.height };
const wsSpan = document.getElementById("ws-url");
const statusEl = document.getElementById("status");
const roomLabel = document.getElementById("room-label");
const playerIndexEl = document.getElementById("player-index");
const turnInfoEl = document.getElementById("turn-info");
const windInfoEl = document.getElementById("wind-info");
const shootBtn = document.getElementById("shoot");
const replayBtn = document.getElementById("replay");
const angleInput = document.getElementById("angle");
const powerInput = document.getElementById("power");
const angleValue = document.getElementById("angle-value");
const powerValue = document.getElementById("power-value");
const playerNameInput = document.getElementById("player-name");
const roomIdInput = document.getElementById("room-id");
const staminaInfo = document.getElementById("stamina-info");
const chatLog = document.getElementById("chat-log");
const chatInput = document.getElementById("chat-text");
const chatSend = document.getElementById("chat-send");

const params = new URLSearchParams(window.location.search);
const defaultWs = `ws://${window.location.hostname || "localhost"}:8000/ws`;
const wsUrl = params.get("ws") || defaultWs;
wsSpan.textContent = wsUrl;

let socket;
let terrainMask = new Uint8Array(WORLD.w * WORLD.h);
let terrainImage = ctx.createImageData(WORLD.w, WORLD.h);
let shotTrails = [];
let activeShot = null;
let pendingShot = null;
const TRAIL_LIFE = 2000;
const SHOT_ANIM_DURATION = 2000;
const ANGLE_STEP = 1;
const POWER_MIN = 50;
const POWER_MAX = 2000;
const CHARGE_RATE = 900; // power units per second
const MAX_STAMINA = 100;
const HIT_FLASH_DURATION = 600;
powerInput.max = POWER_MAX;
powerInput.min = 0;

const state = {
  roomId: null,
  playerIndex: null,
  isMyTurn: false,
  turn: 0,
  wind: { level: 0, ax: 0 },
  tanks: [],
  terrainSeed: null,
  aimPitch: Number(angleInput.value),
  aimFacing: 1,
  isCharging: false,
  chargeStart: 0,
  chargePower: POWER_MIN,
  stamina: [MAX_STAMINA, MAX_STAMINA],
  turnDeadline: null,
  turnExpired: false,
  hitFlash: {},
};

function setStatus(text) {
  statusEl.textContent = text;
}

function hashNoise(seed, x) {
  let n = (Math.imul(x, 374761393) + Math.imul(seed, 668265263)) >>> 0;
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  n = (n ^ (n >>> 16)) >>> 0;
  return (n % 10000) / 10000;
}

function hillHeight(seed, x) {
  const base = WORLD.h * 0.55;
  const wave1 = Math.sin(x / 90 + seed * 0.01) * (60 + (seed % 7) * 3);
  const wave2 = Math.sin(x / 35 + seed * 0.02) * (30 + (seed % 5) * 2);
  const noise = (hashNoise(seed, x) - 0.5) * 20;
  return base + wave1 + wave2 + noise;
}

function generateTerrain(seed) {
  terrainMask = new Uint8Array(WORLD.w * WORLD.h);
  for (let x = 0; x < WORLD.w; x++) {
    let ground = Math.floor(
      Math.max(WORLD.h * 0.2, Math.min(WORLD.h - 1, hillHeight(seed, x)))
    );
    for (let y = 0; y < WORLD.h; y++) {
      const idx = y * WORLD.w + x;
      terrainMask[idx] = y >= ground ? 1 : 0;
    }
  }
  refreshTerrainImage();
}

function carveTerrain(crater) {
  const cx = crater.x;
  const cy = crater.y;
  const radius = crater.r;
  const rad2 = radius * radius;
  const x0 = Math.max(Math.floor(cx - radius), 0);
  const x1 = Math.min(Math.ceil(cx + radius), WORLD.w - 1);
  const y0 = Math.max(Math.floor(cy - radius), 0);
  const y1 = Math.min(Math.ceil(cy + radius), WORLD.h - 1);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= rad2) {
        terrainMask[y * WORLD.w + x] = 0;
      }
    }
  }
  refreshTerrainImage();
}

function refreshTerrainImage() {
  const data = terrainImage.data;
  for (let i = 0; i < terrainMask.length; i++) {
    const solid = terrainMask[i];
    const idx = i * 4;
    if (solid) {
      data[idx] = 60;
      data[idx + 1] = 200;
      data[idx + 2] = 120;
      data[idx + 3] = 255;
    } else {
      data[idx] = 0;
      data[idx + 1] = 0;
      data[idx + 2] = 0;
      data[idx + 3] = 0;
    }
  }
  renderScene();
}

function renderScene() {
  const now = performance.now();
  ctx.fillStyle = "#0b0b14";
  ctx.fillRect(0, 0, WORLD.w, WORLD.h);
  ctx.putImageData(terrainImage, 0, 0);
  drawActiveShot();
  drawShotTrails();
  for (const tank of state.tanks) {
    ctx.fillStyle = tank.i === state.playerIndex ? "#4bc1ff" : "#ff6b6b";
    ctx.beginPath();
    ctx.arc(tank.x, tank.y, 14, 0, Math.PI * 2);
    ctx.fill();
    const flashStart = state.hitFlash[tank.i];
    if (flashStart !== undefined) {
      const elapsed = now - flashStart;
      if (elapsed < HIT_FLASH_DURATION) {
        const alpha = 1 - elapsed / HIT_FLASH_DURATION;
        ctx.strokeStyle = `rgba(255,255,255,${alpha})`;
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.arc(tank.x, tank.y, 18, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        delete state.hitFlash[tank.i];
      }
    }
    ctx.fillStyle = "#ffffff";
    ctx.font = "12px Arial";
    ctx.fillText(`${tank.hp}`, tank.x - 16, tank.y - 18);
  }
  drawAimingIndicator();
  drawWindIndicator();
  drawTurnTimer();
}

function drawActiveShot() {
  if (!activeShot || activeShot.points.length < 2) return;
  const now = performance.now();
  const elapsed = now - activeShot.started;
  const progress = Math.min(1, elapsed / SHOT_ANIM_DURATION);
  const stopIndex = Math.max(1, Math.floor(progress * (activeShot.points.length - 1)));
  ctx.save();
  ctx.strokeStyle = "#ffd166";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(activeShot.points[0][0], activeShot.points[0][1]);
  for (let i = 1; i <= stopIndex; i++) {
    ctx.lineTo(activeShot.points[i][0], activeShot.points[i][1]);
  }
  ctx.stroke();
  const head = activeShot.points[stopIndex];
  const gradient = ctx.createRadialGradient(head[0], head[1], 0, head[0], head[1], 8);
  gradient.addColorStop(0, "rgba(255,255,255,0.9)");
  gradient.addColorStop(0.4, "rgba(255,200,120,0.8)");
  gradient.addColorStop(1, "rgba(255,120,60,0)");
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(head[0], head[1], 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  if (progress >= 1) {
    shotTrails.push({ points: activeShot.points.slice(), created: now });
    if (typeof activeShot.onComplete === "function") {
      activeShot.onComplete();
    }
    activeShot = null;
  }
}

function drawShotTrails() {
  if (!shotTrails.length) return;
  const now = performance.now();
  const life = TRAIL_LIFE;
  ctx.save();
  ctx.lineWidth = 1.5;
  shotTrails = shotTrails.filter((trail) => now - trail.created < life);
  for (const trail of shotTrails) {
    const alpha = 1 - (now - trail.created) / life;
    if (!trail.points.length) continue;
    ctx.strokeStyle = `rgba(255, 214, 102, ${Math.max(0, alpha)})`;
    ctx.beginPath();
    ctx.moveTo(trail.points[0][0], trail.points[0][1]);
    for (let i = 1; i < trail.points.length; i++) {
      ctx.lineTo(trail.points[i][0], trail.points[i][1]);
    }
    ctx.stroke();
    // draw dotted glow
    ctx.fillStyle = `rgba(255,255,180,${Math.max(0, alpha)})`;
    for (let i = 0; i < trail.points.length; i += 4) {
      const point = trail.points[i];
      ctx.beginPath();
      ctx.arc(point[0], point[1], 2 + (i % 8 === 0 ? 1 : 0), 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

function drawAimingIndicator() {
  if (!state.isMyTurn) return;
  const tank = state.tanks.find((t) => t.i === state.playerIndex);
  if (!tank) return;
  const angleDeg = getShotAngle();
  const angleRad = (Math.PI / 180) * angleDeg;
  const dirX = Math.cos(angleRad);
  const dirY = -Math.sin(angleRad);
  const spread = Math.PI / 12;
  const radius = 70;

  ctx.save();
  ctx.translate(tank.x, tank.y);
  ctx.beginPath();
  const baseAngle = Math.atan2(dirY, dirX);
  ctx.moveTo(0, 0);
  ctx.arc(0, 0, radius, baseAngle - spread, baseAngle + spread);
  ctx.closePath();
  ctx.fillStyle = "rgba(255,120,80,0.25)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255,190,118,0.9)";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.rotate(baseAngle);
  ctx.strokeStyle = "#ffe066";
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(radius + 15, 0);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.fillStyle = "#fff";
  ctx.font = "14px Arial";
  ctx.fillText(`Góc ${angleDeg.toFixed(0)}°`, tank.x - 25, tank.y - 50);
  ctx.restore();
}

function drawWindIndicator() {
  ctx.save();
  ctx.fillStyle = "#ffffff";
  ctx.font = "12px Arial";
  ctx.fillText(`Wind: ${state.wind.level}`, 10, 20);
  const level = state.wind.level || 0;
  const magnitude = Math.min(Math.abs(level) / 10, 1);
  const baseLen = 20;
  const len = baseLen + magnitude * 45;
  const originX = 120;
  const originY = 16;
  ctx.strokeStyle = "#ffd166";
  ctx.lineWidth = 3;
  if (level === 0) {
    ctx.beginPath();
    ctx.moveTo(originX - baseLen, originY);
    ctx.lineTo(originX + baseLen, originY);
    ctx.stroke();
  } else {
    const dir = Math.sign(level);
    const endX = originX + len * dir;
    ctx.beginPath();
    ctx.moveTo(originX, originY);
    ctx.lineTo(endX, originY);
    ctx.stroke();
    ctx.beginPath();
    const head = 8;
    ctx.moveTo(endX, originY);
    ctx.lineTo(endX - head * dir, originY - head);
    ctx.lineTo(endX - head * dir, originY + head);
    ctx.closePath();
    ctx.fillStyle = "#ffd166";
    ctx.fill();
  }
  ctx.restore();
}

function getTurnRemaining() {
  if (typeof state.turnDeadline !== "number") return null;
  return state.turnDeadline - Date.now() / 1000;
}

function isTurnExpiredForPlayer() {
  if (!state.isMyTurn) return false;
  const remaining = getTurnRemaining();
  return remaining !== null && remaining <= 0;
}

function drawTurnTimer() {
  if (!state.isMyTurn) return;
  const remainingRaw = getTurnRemaining();
  if (remainingRaw === null) return;
  const remaining = Math.max(0, remainingRaw);
  const text = remaining.toFixed(1);
  ctx.save();
  ctx.font = "bold 40px Arial";
  ctx.fillStyle = remaining <= 3 ? "#ff6b6b" : "#ffffff";
  ctx.textAlign = "center";
  ctx.fillText(text, WORLD.w / 2, 50);
  ctx.restore();
}

function connect() {
  socket = new WebSocket(wsUrl);
  socket.addEventListener("open", () => setStatus("Connected"));
  socket.addEventListener("close", () => setStatus("Disconnected"));
  socket.addEventListener("message", (event) => {
    const data = JSON.parse(event.data);
    handleMessage(data);
  });
}

function handleMessage(msg) {
  switch (msg.type) {
    case "room_created":
    case "room_joined":
      state.roomId = msg.roomId;
      state.playerIndex = msg.playerIndex;
      roomLabel.textContent = msg.roomId;
      playerIndexEl.textContent = msg.playerIndex;
      setStatus(`In room ${msg.roomId}`);
      updateReplayButton();
      break;
    case "start_game":
      state.turn = msg.turn;
      state.wind = msg.wind;
      state.tanks = msg.tanks;
      state.terrainSeed = msg.terrainSeed;
      shotTrails = [];
      activeShot = null;
      if (Array.isArray(msg.stamina)) {
        state.stamina = msg.stamina.slice();
      }
      state.turnDeadline =
        typeof msg.deadline === "number" ? msg.deadline : null;
      state.turnExpired = false;
      generateTerrain(msg.terrainSeed);
      if (Array.isArray(msg.recentCraters)) {
        for (const crater of msg.recentCraters) {
          carveTerrain(crater);
        }
      }
      state.isMyTurn = state.turn === state.playerIndex;
      updateTurnInfo();
      renderScene();
      break;
    case "turn_start":
      state.turn = msg.turn;
      state.wind = msg.wind;
      if (Array.isArray(msg.stamina)) {
        state.stamina = msg.stamina.slice();
      }
      state.turnDeadline =
        typeof msg.deadline === "number" ? msg.deadline : null;
      state.turnExpired = false;
      state.isMyTurn = state.turn === state.playerIndex;
      renderScene();
      updateTurnInfo();
      break;
    case "shot_result":
      handleShotResult(msg);
      break;
    case "move_result":
      applyMovement(msg);
      break;
    case "turn_timeout":
      if (typeof msg.player === "number") {
        setStatus(`Player ${msg.player} hết thời gian`);
      } else {
        setStatus("Hết thời gian lượt");
      }
      break;
    case "game_over":
      setStatus(`Game over - winner player ${msg.winner}`);
      state.isMyTurn = false;
      state.turnDeadline = null;
      state.turnExpired = false;
      updateTurnInfo();
      break;
    case "player_left":
      setStatus(msg.message);
      break;
    case "error":
      setStatus(`Error: ${msg.message}`);
      break;
    case "chat":
      appendChatMessage(msg);
      break;
  }
}

function updateTurnInfo() {
  turnInfoEl.textContent = `${state.turn} ${state.isMyTurn ? "(Your turn)" : ""}`;
  windInfoEl.textContent = `${state.wind.level} (${state.wind.ax.toFixed(1)})`;
  const canShoot = state.isMyTurn && !state.turnExpired;
  shootBtn.disabled = !canShoot;
  if (!canShoot) {
    cancelCharge();
  }
  updateStaminaInfo();
  updateReplayButton();
}

function updateStaminaInfo() {
  if (!staminaInfo) return;
  const current =
    state.playerIndex === null ? 0 : Math.max(0, Math.round(state.stamina[state.playerIndex] ?? 0));
  staminaInfo.textContent = `${current}`;
}

function updateReplayButton() {
  if (!replayBtn) return;
  replayBtn.disabled = !state.roomId;
}

function handleShotResult(msg) {
  pendingShot = msg;
  const path = msg.projectilePath || [];
  if (path.length > 1) {
    activeShot = {
      points: path.map((pt) => [pt[0], pt[1]]),
      started: performance.now(),
      onComplete: () => finalizeShot(),
    };
  } else {
    finalizeShot();
  }
}

function finalizeShot() {
  if (!pendingShot) return;
  const msg = pendingShot;
  pendingShot = null;
  if (msg.crater) {
    carveTerrain(msg.crater);
  }
  state.tanks = msg.tanks;
  state.wind = msg.wind;
  if (Array.isArray(msg.stamina)) {
    state.stamina = msg.stamina.slice();
  }
  state.turnDeadline =
    typeof msg.deadline === "number" ? msg.deadline : null;
  state.turnExpired = false;
  if (Array.isArray(msg.damage)) {
    msg.damage.forEach((d) => markTankHit(d.i));
  }
  if (typeof msg.hitTank === "number") {
    markTankHit(msg.hitTank);
  }
  if (typeof msg.nextTurn === "number") {
    state.turn = msg.nextTurn;
  }
  state.isMyTurn = state.turn === state.playerIndex;
  if (msg.winner !== undefined) {
    setStatus(`Game over - winner player ${msg.winner}`);
  }
  updateTurnInfo();
  renderScene();
}

function applyMovement(msg) {
  const idx = typeof msg.player === "number" ? msg.player : null;
  if (idx === null) return;
  const target = state.tanks.find((t) => t.i === idx);
  const prevX = target ? target.x : null;
  if (target && msg.position) {
    target.x = msg.position.x;
    target.y = msg.position.y;
    target.hp = msg.position.hp;
  }
  if (typeof msg.stamina === "number") {
    state.stamina[idx] = msg.stamina;
  }
  if (idx === state.playerIndex && msg.position && prevX !== null) {
    if (msg.position.x !== prevX) {
      state.aimFacing = msg.position.x > prevX ? 1 : -1;
    }
  }
  updateStaminaInfo();
  renderScene();
}

function getShotAngle() {
  const pitch = state.aimPitch ?? Number(angleInput.value);
  return state.aimFacing === 1 ? pitch : 180 - pitch;
}

function attemptMove(direction) {
  state.aimFacing = direction;
  const staminaLeft =
    state.playerIndex === null ? 0 : state.stamina[state.playerIndex] ?? 0;
  if (!canAct() || staminaLeft <= 0 || !socket) return;
  socket?.send(JSON.stringify({ type: "move", direction }));
}

function updateAngleDisplay() {
  const val = Number(angleInput.value);
  if (!Number.isNaN(val)) {
    state.aimPitch = Math.max(0, Math.min(90, val));
  }
  angleInput.value = state.aimPitch;
  angleValue.textContent = getShotAngle().toFixed(0);
}

angleInput.addEventListener("input", () => {
  state.aimPitch = Math.max(0, Math.min(90, Number(angleInput.value)));
  updateAngleDisplay();
});

document.getElementById("create-room").addEventListener("click", () => {
  const name = playerNameInput.value || "Player";
  socket.send(JSON.stringify({ type: "create_room", name }));
});

document.getElementById("join-room").addEventListener("click", () => {
  const name = playerNameInput.value || "Player";
  const roomId = roomIdInput.value.trim();
  if (!roomId) {
    setStatus("Enter room ID");
    return;
  }
  socket.send(JSON.stringify({ type: "join_room", roomId, name }));
});

document.addEventListener("keydown", (event) => {
  const target = event.target;
  if (target && target.tagName === "INPUT" && target.type !== "range") {
    return;
  }
  let handled = false;
  if (event.key === "ArrowUp") {
    state.aimPitch = Math.min(90, state.aimPitch + ANGLE_STEP);
    handled = true;
  } else if (event.key === "ArrowDown") {
    state.aimPitch = Math.max(0, state.aimPitch - ANGLE_STEP);
    handled = true;
  } else if (event.key === "ArrowLeft") {
    attemptMove(-1);
    handled = true;
  } else if (event.key === "ArrowRight") {
    attemptMove(1);
    handled = true;
  } else if (event.key === " " || event.code === "Space") {
    startCharging(event);
    handled = true;
  }
  if (handled && event.key !== " " && event.code !== "Space") {
    angleInput.value = state.aimPitch;
    updateAngleDisplay();
    event.preventDefault();
  }
});

document.addEventListener("keyup", (event) => {
  const target = event.target;
  if (target && target.tagName === "INPUT" && target.type !== "range") {
    return;
  }
  if (event.key === " " || event.code === "Space") {
    releaseCharge(event);
  }
});

function setPowerDisplay(value) {
  const clamped = Math.max(0, Math.min(POWER_MAX, value));
  powerInput.value = clamped;
  powerValue.textContent = `${Math.round(clamped)}`;
}

function canAct() {
  return state.isMyTurn && !state.turnExpired;
}

function startCharging(event) {
  if (shootBtn.disabled || !canAct() || state.isCharging) return;
  event.preventDefault();
  state.isCharging = true;
  state.chargeStart = performance.now();
  state.chargePower = POWER_MIN;
  shootBtn.classList.add("charging");
  setPowerDisplay(state.chargePower);
}

function updateCharge(now) {
  if (!state.isCharging) return;
  if (!canAct()) {
    cancelCharge();
    return;
  }
  const elapsed = (now - state.chargeStart) / 1000;
  const newPower = Math.min(POWER_MAX, POWER_MIN + elapsed * CHARGE_RATE);
  state.chargePower = newPower;
  setPowerDisplay(newPower);
}

function releaseCharge(event) {
  if (!state.isCharging) return;
  event?.preventDefault();
  if (!canAct()) {
    cancelCharge();
    return;
  }
  const finalPower = Math.max(POWER_MIN, state.chargePower);
  state.isCharging = false;
  shootBtn.classList.remove("charging");
  setPowerDisplay(0);
  fireShot(finalPower);
}

function cancelCharge() {
  if (!state.isCharging) return;
  state.isCharging = false;
  shootBtn.classList.remove("charging");
  setPowerDisplay(0);
}

function fireShot(power) {
  if (!canAct() || !socket) return;
  const angle = getShotAngle();
  socket.send(JSON.stringify({ type: "shoot", angle, power }));
  shootBtn.disabled = true;
  state.chargePower = POWER_MIN;
}

shootBtn.addEventListener("mousedown", startCharging);
shootBtn.addEventListener("touchstart", startCharging);
shootBtn.addEventListener("mouseup", releaseCharge);
shootBtn.addEventListener("mouseleave", cancelCharge);
shootBtn.addEventListener("touchend", releaseCharge);
shootBtn.addEventListener("touchcancel", cancelCharge);

connect();
updateAngleDisplay();
setPowerDisplay(0);

function appendChatMessage({ name, from, text, roomId }) {
  if (!chatLog) return;
  const entry = document.createElement("div");
  entry.className = "chat-entry";
  const userSpan = document.createElement("span");
  const sameRoom =
    roomId && state.roomId && roomId === state.roomId && typeof from === "number";
  let label;
  if (sameRoom) {
    if (from === state.playerIndex) {
      label = "Bạn";
      userSpan.className = "user user-self";
    } else {
      label = "Đối thủ";
      userSpan.className = "user user-opponent";
    }
  } else {
    label = name || (typeof from === "number" ? `Player ${from}` : "Player");
    userSpan.className = "user user-world";
  }
  userSpan.textContent = label + ":";
  const textSpan = document.createElement("span");
  textSpan.textContent = ` ${text}`;
  entry.appendChild(userSpan);
  entry.appendChild(textSpan);
  chatLog.appendChild(entry);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function sendChatMessage() {
  const text = chatInput.value.trim();
  if (!text) return;
  socket?.send(JSON.stringify({ type: "chat", text }));
  chatInput.value = "";
}

chatSend.addEventListener("click", sendChatMessage);
chatInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    sendChatMessage();
  }
});

replayBtn.addEventListener("click", () => {
  if (!state.roomId || !socket) return;
  socket.send(JSON.stringify({ type: "replay" }));
});

function markTankHit(index) {
  if (typeof index !== "number") return;
  state.hitFlash[index] = performance.now();
}

function animationLoop(now) {
  updateCharge(now);
  const expired = isTurnExpiredForPlayer();
  if (state.turnExpired !== expired) {
    state.turnExpired = expired;
    if (expired) {
      cancelCharge();
    }
    updateTurnInfo();
  }
  renderScene();
  requestAnimationFrame(animationLoop);
}
animationLoop(performance.now());
