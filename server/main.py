import asyncio
import json
import os
from typing import Dict, Optional, Set

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .game import (
    TURN_DELAY,
    Room,
    cleanup_rooms,
    make_room_id,
)


app = FastAPI(title="Gunny Server")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

rooms: Dict[str, Room] = {}
connections: Set[WebSocket] = set()
anon_counter = 0
anon_names: Dict[WebSocket, str] = {}


@app.get("/")
async def root():
    return JSONResponse({"status": "ok", "rooms": len(rooms)})


async def send_error(ws: WebSocket, message: str) -> None:
    await ws.send_json({"type": "error", "message": message})


async def notify_player_left(room: Room, leaving_index: int) -> None:
    msg = {"type": "player_left", "message": "Opponent disconnected", "player": leaving_index}
    await room.broadcast(msg)


async def send_turn_start(room: Room) -> None:
    payload = {
        "type": "turn_start",
        "turn": room.turn,
        "wind": {"level": room.wind_level, "ax": room.wind_ax},
        "stamina": room.stamina,
        "deadline": room.turn_deadline,
    }
    await room.broadcast(payload)


async def handle_room_timeout(room: Room) -> None:
    async with room.lock:
        if not room.game_started:
            return
        expired = room.turn
        room.next_turn()
    await room.broadcast({"type": "turn_timeout", "player": expired})
    await asyncio.sleep(TURN_DELAY)
    await send_turn_start(room)


async def ensure_game_started(room: Room, force: bool = False) -> None:
    async with room.lock:
        if force:
            room.restart_game()
        else:
            room.ensure_started()
        payload = {
            "type": "start_game",
            **room.serialize_world(),
            "initialTerrain": "",
        }
    await room.broadcast(payload)
    await asyncio.sleep(TURN_DELAY)
    await send_turn_start(room)


def find_existing_slot(room: Room, name: str) -> Optional[int]:
    for idx, slot in enumerate(room.players):
        if slot and slot.websocket is None and slot.name == name:
            return idx
    return None


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()
    connections.add(ws)
    room: Optional[Room] = None
    player_index: Optional[int] = None
    try:
        while True:
            text = await ws.receive_text()
            try:
                payload = json.loads(text)
            except json.JSONDecodeError:
                await send_error(ws, "Invalid JSON")
                continue

            msg_type = payload.get("type")
            if msg_type == "create_room":
                if room:
                    await send_error(ws, "Already in a room")
                    continue
                name = payload.get("name") or "Player"
                room_id = make_room_id(rooms)
                new_room = Room(room_id)
                new_room.set_timeout_handler(handle_room_timeout)
                new_room.reconnect(0, ws, name)
                rooms[room_id] = new_room
                room = new_room
                player_index = 0
                await ws.send_json({"type": "room_created", "roomId": room_id, "playerIndex": 0})
            elif msg_type == "join_room":
                room_id = payload.get("roomId")
                name = payload.get("name") or "Player"
                if not room_id or not isinstance(room_id, str):
                    await send_error(ws, "Missing roomId")
                    continue
                target = rooms.get(room_id)
                if not target:
                    await send_error(ws, "Room not found")
                    continue
                if target.timeout_handler is None:
                    target.set_timeout_handler(handle_room_timeout)
                slot_idx = find_existing_slot(target, name)
                if slot_idx is None:
                    slot_idx = target.available_index()
                if slot_idx is None:
                    await send_error(ws, "Room is full")
                    continue
                async with target.lock:
                    target.reconnect(slot_idx, ws, name)
                room = target
                player_index = slot_idx
                msg = "room_joined" if slot_idx == 1 else "room_created"
                await ws.send_json({"type": msg, "roomId": room.room_id, "playerIndex": slot_idx})
                if target.is_full():
                    await ensure_game_started(target)
                elif target.game_started:
                    # Rejoining mid-game, sync state to player
                    await ws.send_json(
                        {
                            "type": "start_game",
                            **target.serialize_world(),
                            "initialTerrain": "",
                        }
                    )
            elif msg_type == "shoot":
                if not room or player_index is None:
                    await send_error(ws, "Join a room first")
                    continue
                angle = payload.get("angle")
                power = payload.get("power")
                if angle is None or power is None:
                    await send_error(ws, "Missing angle/power")
                    continue
                async with room.lock:
                    try:
                        result = room.process_shot(int(player_index), float(angle), float(power))
                    except ValueError as exc:
                        await send_error(ws, str(exc))
                        continue
                await room.broadcast(result)
                if "winner" in result:
                    await room.broadcast({"type": "game_over", "winner": result["winner"]})
                else:
                    await asyncio.sleep(TURN_DELAY)
                    await send_turn_start(room)
            elif msg_type == "move":
                if not room or player_index is None:
                    await send_error(ws, "Join a room first")
                    continue
                direction = payload.get("direction")
                try:
                    direction = int(direction)
                except (TypeError, ValueError):
                    await send_error(ws, "Invalid direction")
                    continue
                async with room.lock:
                    try:
                        result = room.move_player(int(player_index), direction)
                    except ValueError as exc:
                        await send_error(ws, str(exc))
                        continue
                await room.broadcast(result)
            elif msg_type == "replay":
                if not room:
                    await send_error(ws, "Join a room first")
                    continue
                await ensure_game_started(room, force=True)
            elif msg_type == "chat":
                text = payload.get("text")
                if not isinstance(text, str):
                    await send_error(ws, "Invalid chat message")
                    continue
                text = text.strip()
                if not text:
                    continue
                if len(text) > 240:
                    text = text[:240]
                if room and player_index is not None:
                    slot = room.players[player_index]
                    sender = slot.name if slot else f"Player {player_index}"
                    sender_index = player_index
                    room_id = room.room_id
                else:
                    global anon_counter
                    if ws not in anon_names:
                        anon_counter += 1
                        anon_names[ws] = f"Player {anon_counter}"
                    sender = anon_names[ws]
                    sender_index = None
                    room_id = None
                message = {
                    "type": "chat",
                    "from": sender_index,
                    "name": sender,
                    "text": text,
                    "roomId": room_id,
                }
                for conn in list(connections):
                    try:
                        await conn.send_json(message)
                    except RuntimeError:
                        continue
            else:
                await send_error(ws, f"Unknown message: {msg_type}")
            cleanup_rooms(rooms)
    except WebSocketDisconnect:
        pass
    finally:
        connections.discard(ws)
        anon_names.pop(ws, None)
        if room and player_index is not None:
            room.mark_disconnected(ws)
            if room.active_count() > 0:
                await notify_player_left(room, player_index)
        cleanup_rooms(rooms)


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("PORT", "8000"))
    uvicorn.run("server.main:app", host="0.0.0.0", port=port, reload=False)
