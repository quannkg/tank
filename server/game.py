import asyncio
import math
import random
import string
import time
from dataclasses import dataclass, field
from typing import Awaitable, Callable, Dict, List, Optional, Tuple


WORLD_WIDTH = 900
WORLD_HEIGHT = 500
GRAVITY = 900.0  # px/s^2
WIND_SCALE = 25.0
PROJECTILE_DT = 1 / 120.0
PROJECTILE_PATH_STEP = 5  # record every n simulation steps
SHOT_TIMEOUT = 35  # seconds allowed to shoot before skipping turn
WIND_RANGE = (-10, 10)
TANK_RADIUS = 14
TANK_HP = 100
EXPLOSION_RADIUS = 28
DAMAGE_RADIUS = 60
MAX_DAMAGE = 60
MIN_TANK_DISTANCE = 220
MAX_POWER = 2000
MAX_STAMINA = 100
MOVE_STEP = 2  # shorter move distance per command
MOVE_COST_PER_PX = 1
TURN_TIME_LIMIT = 13.0
TURN_DELAY = 1.0


def make_room_id(existing: Dict[str, "Room"]) -> str:
    while True:
        candidate = "".join(random.choices(string.ascii_uppercase, k=4))
        if candidate not in existing:
            return candidate


def hash_noise(seed: int, x: int) -> float:
    n = (x * 374761393 + seed * 668265263) & 0xFFFFFFFF
    n = (n ^ (n >> 13)) * 1274126177 & 0xFFFFFFFF
    n = (n ^ (n >> 16)) & 0xFFFFFFFF
    return (n % 10000) / 10000.0


def hill_height(seed: int, x: int) -> float:
    base = WORLD_HEIGHT * 0.55
    wave1 = math.sin((x / 90.0) + seed * 0.01) * (60 + (seed % 7) * 3)
    wave2 = math.sin((x / 35.0) + seed * 0.02) * (30 + (seed % 5) * 2)
    noise = (hash_noise(seed, x) - 0.5) * 20
    return base + wave1 + wave2 + noise


@dataclass
class Tank:
    index: int
    x: float
    y: float
    hp: int = TANK_HP

    def to_public(self) -> Dict[str, float]:
        return {"i": self.index, "x": self.x, "y": self.y, "hp": self.hp}


class Terrain:
    def __init__(self, width: int = WORLD_WIDTH, height: int = WORLD_HEIGHT, seed: Optional[int] = None):
        self.width = width
        self.height = height
        self.seed = seed if seed is not None else random.randint(1, 999999)
        self.mask = bytearray(width * height)
        self._generate()

    def _generate(self) -> None:
        for x in range(self.width):
            ground = int(max(self.height * 0.2, min(self.height - 1, hill_height(self.seed, x))))
            for y in range(self.height):
                idx = y * self.width + x
                self.mask[idx] = 1 if y >= ground else 0

    def solid(self, x: int, y: int) -> bool:
        if 0 <= x < self.width and 0 <= y < self.height:
            return self.mask[y * self.width + x] == 1
        return False

    def carve_circle(self, cx: float, cy: float, radius: float) -> None:
        x0 = max(int(cx - radius), 0)
        x1 = min(int(cx + radius) + 1, self.width)
        y0 = max(int(cy - radius), 0)
        y1 = min(int(cy + radius) + 1, self.height)
        rad2 = radius * radius
        for y in range(y0, y1):
            for x in range(x0, x1):
                dx = x - cx
                dy = y - cy
                if dx * dx + dy * dy <= rad2:
                    self.mask[y * self.width + x] = 0

    def ground_height(self, x: int) -> Optional[int]:
        if not 0 <= x < self.width:
            return None
        for y in range(self.height):
            if self.solid(x, y):
                return y
        return None


def random_spawn_positions(terrain: Terrain, rng: random.Random) -> Tuple[Tuple[float, float], Tuple[float, float]]:
    attempts = 0
    while attempts < 1000:
        x1 = rng.randint(TANK_RADIUS + 10, terrain.width - TANK_RADIUS - 10)
        x2 = rng.randint(TANK_RADIUS + 10, terrain.width - TANK_RADIUS - 10)
        if abs(x1 - x2) < MIN_TANK_DISTANCE:
            attempts += 1
            continue
        h1 = terrain.ground_height(x1)
        h2 = terrain.ground_height(x2)
        if h1 is None or h2 is None:
            attempts += 1
            continue
        y1 = max(h1 - TANK_RADIUS - 1, TANK_RADIUS)
        y2 = max(h2 - TANK_RADIUS - 1, TANK_RADIUS)
        return (float(x1), float(y1)), (float(x2), float(y2))
    raise RuntimeError("Failed to spawn tanks")


def settle_tank(tank: Tank, terrain: Terrain) -> None:
    x_float = tank.x
    ix = int(round(x_float))
    y = int(round(tank.y))
    while y + TANK_RADIUS < terrain.height:
        below = terrain.solid(ix, y + TANK_RADIUS)
        if below:
            break
        y += 1
    tank.x = x_float
    tank.y = y


def settle_tanks(tanks: List[Tank], terrain: Terrain) -> None:
    for tank in tanks:
        settle_tank(tank, terrain)


def distance(a: Tank, cx: float, cy: float) -> float:
    dx = a.x - cx
    dy = a.y - cy
    return math.sqrt(dx * dx + dy * dy)


def apply_damage(tanks: List[Tank], cx: float, cy: float) -> List[Dict[str, int]]:
    results = []
    for tank in tanks:
        dist = distance(tank, cx, cy)
        if dist <= DAMAGE_RADIUS:
            dmg = max(0, int(round(MAX_DAMAGE * (1 - dist / DAMAGE_RADIUS))))
            tank.hp = max(0, tank.hp - dmg)
            results.append({"i": tank.index, "hp": tank.hp})
    return results


def simulate_projectile(
    terrain: Terrain,
    start: Tuple[float, float],
    angle_deg: float,
    power: float,
    wind_ax: float,
    tanks: List[Tank],
    shooter_index: int,
) -> Tuple[List[Tuple[float, float]], Optional[Tuple[float, float]], Optional[int]]:
    angle_rad = math.radians(angle_deg)
    vx = math.cos(angle_rad) * power
    vy = -math.sin(angle_rad) * power
    x, y = start
    path = []
    step = 0
    while 0 <= x < terrain.width and y < terrain.height + 50:
        if step % PROJECTILE_PATH_STEP == 0:
            path.append((x, y))
        vx += wind_ax * PROJECTILE_DT
        vy += GRAVITY * PROJECTILE_DT
        x += vx * PROJECTILE_DT
        y += vy * PROJECTILE_DT
        ix, iy = int(round(x)), int(round(y))
        for tank in tanks:
            if tank.index == shooter_index and step < 2:
                continue
            dx = tank.x - x
            dy = tank.y - y
            if dx * dx + dy * dy <= (TANK_RADIUS * TANK_RADIUS):
                return path, (x, y), tank.index
        if iy >= terrain.height or ix < 0 or ix >= terrain.width:
            break
        if terrain.solid(ix, iy):
            return path, (x, y), None
        step += 1
        if step > 6000:
            break
    return path, None, None


@dataclass
class PlayerSlot:
    name: str
    websocket: Optional[any] = None  # WebSocket reference, typed loosely to avoid FastAPI import
    last_seen: float = field(default_factory=lambda: time.time())


class Room:
    def __init__(self, room_id: str):
        self.room_id = room_id
        self.players: List[Optional[PlayerSlot]] = [None, None]
        self.created = time.time()
        self.terrain: Optional[Terrain] = None
        self.tanks: List[Tank] = []
        self.turn = 0
        self.wind_level = 0
        self.wind_ax = 0.0
        self.game_started = False
        self.craters: List[Dict[str, float]] = []
        self.lock = asyncio.Lock()
        self.stamina: List[float] = [MAX_STAMINA, MAX_STAMINA]
        self.turn_deadline: Optional[float] = None
        self.timer_task: Optional[asyncio.Task] = None
        self.timeout_handler: Optional[Callable[["Room"], Awaitable[None]]] = None

    def available_index(self) -> Optional[int]:
        for idx, slot in enumerate(self.players):
            if slot is None:
                return idx
            if slot.websocket is None:
                return idx
        return None

    def is_full(self) -> bool:
        return all(slot and slot.websocket for slot in self.players)

    def active_count(self) -> int:
        return len([slot for slot in self.players if slot and slot.websocket])

    def reconnect(self, idx: int, websocket, name: str) -> int:
        slot = self.players[idx]
        if slot is None:
            slot = PlayerSlot(name=name, websocket=websocket)
            self.players[idx] = slot
        else:
            slot.websocket = websocket
            slot.name = name or slot.name
            slot.last_seen = time.time()
        return idx

    def mark_disconnected(self, websocket) -> None:
        for slot in self.players:
            if slot and slot.websocket == websocket:
                slot.websocket = None
                slot.last_seen = time.time()

    async def broadcast(self, payload: Dict) -> None:
        for slot in self.players:
            if slot and slot.websocket:
                await slot.websocket.send_json(payload)

    def _init_game(self) -> None:
        self.stop_timer()
        seed = random.randint(1, 999999)
        terrain = Terrain(seed=seed)
        rng = random.Random(seed ^ int(time.time()))
        (x1, y1), (x2, y2) = random_spawn_positions(terrain, rng)
        self.tanks = [Tank(0, x1, y1), Tank(1, x2, y2)]
        settle_tanks(self.tanks, terrain)
        self.terrain = terrain
        self.turn = 0
        self.roll_wind()
        self.game_started = True
        self.craters = []
        self.stamina = [MAX_STAMINA, MAX_STAMINA]
        self.reset_turn_timer(delay=TURN_DELAY)

    def reset_turn_timer(self, delay: float = 0.0) -> None:
        if self.timer_task:
            self.timer_task.cancel()
        self.turn_deadline = time.time() + delay + TURN_TIME_LIMIT
        if not self.timeout_handler:
            self.timer_task = None
            return
        try:
            loop = asyncio.get_running_loop()
            self.timer_task = loop.create_task(self._timeout_task(delay))
        except RuntimeError:
            self.timer_task = None

    async def _timeout_task(self, delay: float) -> None:
        try:
            if delay:
                await asyncio.sleep(delay)
            await asyncio.sleep(TURN_TIME_LIMIT)
        except asyncio.CancelledError:
            return
        self.timer_task = None
        await self.handle_timeout()

    async def handle_timeout(self) -> None:
        if self.timeout_handler:
            await self.timeout_handler(self)

    def stop_timer(self) -> None:
        if self.timer_task:
            self.timer_task.cancel()
            self.timer_task = None
        self.turn_deadline = None

    def set_timeout_handler(self, handler: Callable[["Room"], Awaitable[None]]) -> None:
        self.timeout_handler = handler
    def ensure_started(self) -> None:
        if self.game_started:
            return
        self._init_game()

    def restart_game(self) -> None:
        self._init_game()

    def next_turn(self) -> None:
        self.turn = (self.turn + 1) % 2
        self.roll_wind()
        self.stamina[self.turn] = MAX_STAMINA
        self.reset_turn_timer(delay=TURN_DELAY)

    def serialize_world(self) -> Dict:
        return {
            "world": {"w": WORLD_WIDTH, "h": WORLD_HEIGHT},
            "tanks": [tank.to_public() for tank in self.tanks],
            "turn": self.turn,
            "wind": {"level": self.wind_level, "ax": self.wind_ax},
            "terrainSeed": self.terrain.seed if self.terrain else 0,
            "recentCraters": self.craters,
            "stamina": self.stamina,
            "deadline": self.turn_deadline,
        }

    def tank_for_turn(self) -> Tank:
        return self.tanks[self.turn]

    def other_player(self) -> int:
        return (self.turn + 1) % 2

    def alive_players(self) -> List[int]:
        return [tank.index for tank in self.tanks if tank.hp > 0]

    def roll_wind(self) -> None:
        self.wind_level = random.randint(*WIND_RANGE)
        self.wind_ax = self.wind_level * WIND_SCALE

    def validate_shot(self, player_index: int, angle: float, power: float) -> None:
        if player_index != self.turn:
            raise ValueError("Not your turn")
        self.ensure_turn_active()
        if not (0 <= angle <= 180):
            raise ValueError("Angle out of range")
        if not (0 <= power <= MAX_POWER):
            raise ValueError("Power out of range")
        shooter = self.tanks[player_index]
        if shooter.hp <= 0:
            raise ValueError("Tank destroyed")

    def ensure_turn_active(self) -> None:
        if self.turn_deadline and time.time() > self.turn_deadline:
            raise ValueError("Turn timed out")

    def process_shot(self, player_index: int, angle: float, power: float) -> Dict:
        if not self.terrain:
            raise ValueError("Game has not started")
        self.validate_shot(player_index, angle, power)
        start = (self.tanks[player_index].x, self.tanks[player_index].y - TANK_RADIUS)
        path, impact, hit_tank = simulate_projectile(
            self.terrain, start, angle, power, self.wind_ax, self.tanks, player_index
        )
        explosion = None
        damage_summary: List[Dict[str, int]] = []
        crater = None
        if impact:
            cx, cy = impact
            explosion = {"x": cx, "y": cy, "r": EXPLOSION_RADIUS}
            crater = {"x": cx, "y": cy, "r": EXPLOSION_RADIUS}
            self.terrain.carve_circle(cx, cy, EXPLOSION_RADIUS)
            self.craters.append(crater)
            damage_summary = apply_damage(self.tanks, cx, cy)
            settle_tanks(self.tanks, self.terrain)
        alive = self.alive_players()
        winner = None
        if len(alive) == 1:
            winner = alive[0]
            self.stop_timer()
        else:
            self.next_turn()
        result = {
            "type": "shot_result",
            "projectilePath": [[round(px, 2), round(py, 2)] for (px, py) in path],
            "explosion": explosion,
            "crater": crater,
            "damage": damage_summary,
            "tanks": [tank.to_public() for tank in self.tanks],
            "nextTurn": self.turn,
            "wind": {"level": self.wind_level, "ax": self.wind_ax},
            "stamina": self.stamina,
            "deadline": self.turn_deadline,
        }
        if hit_tank is not None:
            result["hitTank"] = hit_tank
        if winner is not None:
            result["winner"] = winner
        return result

    def move_player(self, player_index: int, direction: int) -> Dict:
        if not self.terrain:
            raise ValueError("Game has not started")
        if player_index != self.turn:
            raise ValueError("Not your turn")
        self.ensure_turn_active()
        if direction not in (-1, 1):
            raise ValueError("Invalid direction")
        tank = self.tanks[player_index]
        if tank.hp <= 0:
            raise ValueError("Tank destroyed")
        stamina = self.stamina[player_index]
        if stamina <= 0:
            raise ValueError("No stamina")
        step = min(MOVE_STEP, stamina)
        new_x = tank.x + direction * step
        new_x = max(TANK_RADIUS, min(self.terrain.width - TANK_RADIUS, new_x))
        actual = abs(new_x - tank.x)
        if actual <= 0.01:
            raise ValueError("Cannot move further")
        ground = self.terrain.ground_height(int(round(new_x)))
        if ground is None:
            tank.y = max(TANK_RADIUS, tank.y)
        else:
            tank.y = max(TANK_RADIUS, ground - TANK_RADIUS - 2)
        tank.x = new_x
        settle_tank(tank, self.terrain)
        self.stamina[player_index] = max(
            0, self.stamina[player_index] - actual * MOVE_COST_PER_PX
        )
        return {
            "type": "move_result",
            "player": player_index,
            "position": tank.to_public(),
            "stamina": self.stamina[player_index],
        }


def cleanup_rooms(rooms: Dict[str, Room], ttl: float = 120.0) -> None:
    now = time.time()
    to_delete = []
    for room_id, room in rooms.items():
        if now - room.created > ttl and room.active_count() == 0:
            to_delete.append(room_id)
    for room_id in to_delete:
        room = rooms.pop(room_id, None)
        if room:
            room.stop_timer()
