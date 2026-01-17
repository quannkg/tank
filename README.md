# Gunny LAN Demo

Minimal 2-player artillery prototype with an authoritative FastAPI server and a vanilla Canvas client. Terrain is deterministic and destructible, the server simulates projectile physics (gravity + wind), and clients connect over WebSocket JSON messages.

## Repository layout

- `server/` – FastAPI app + game logic (rooms, terrain, physics).
- `client/` – Static HTML/JS UI that renders the world and talks to the server.
- `docker/` – Container assets (runs the server on port 3000).

## Prerequisites

- Python 3.11+
- Node is **not** required for the client; any static file server works.
- Optional: Docker / Docker Compose v2+

## Run the server locally

```bash
cd server
python -m venv .venv
. .venv/Scripts/activate  # Windows PowerShell: .\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
uvicorn server.main:app --host 0.0.0.0 --port ${PORT:-8000}
```

The FastAPI app exposes `/ws` for gameplay and listens on `0.0.0.0` so peers on the same LAN can reach it. Set the `PORT` environment variable if you want a different port.

## Run the client locally

1. Open a new terminal and serve the `client/` folder (examples below).
   ```bash
   cd client
   python -m http.server 8080
   ```
2. Browse to `http://localhost:8080`.
3. If the server runs on a different IP/port, pass the WebSocket URL via query parameter, e.g. `http://<your-client-ip>:8080/?ws=ws://192.168.1.42:8000/ws`.

You can also open `client/index.html` directly in a browser, but a local static server avoids cross-origin issues on some browsers.

## Playing on a LAN

1. Determine the server machine’s LAN IP (e.g. `ipconfig` on Windows, `ifconfig` on macOS/Linux).
2. Ensure the server is running with `uvicorn server.main:app --host 0.0.0.0 --port 8000`.
3. On each client device, open the client page with the `ws` query parameter pointing to `ws://<SERVER_IP>:<PORT>/ws`.
4. One player clicks **Create Room** (note the room ID), the other uses **Join Room** with that ID.
5. Adjust aiming with the angle slider or arrow keys. Use ←/→ to move your tank while you still have 100 stamina per turn (each move consumes stamina). Hold the **Shoot** button or Space to charge power (from ~50 up to 1100); release to fire. A 10-second countdown is displayed prominently each turn, and either player can click **Replay** to restart the match for both.

### Firewall note

Allow inbound connections on the chosen server port (default `8000`, or `3000` if using Docker). On Windows, approve the firewall prompt for Python/Uvicorn; on Linux/macOS adjust firewall rules if needed.

## Docker option

Build and start the server container (exposes port 3000):

```bash
cd docker
docker compose up --build
```

Then point clients to `ws://<SERVER_IP>:3000/ws`.

## Message reference

The client and server exchange JSON messages such as:

- Client -> Server: `create_room`, `join_room`, `move`, `shoot`, `chat`, `replay`
- Server -> Client: `room_created`, `room_joined`, `start_game`, `turn_start`, `move_result`, `shot_result`, `game_over`, `player_left`, `chat`, `turn_timeout`, `error`

Terrain synchronization relies on deterministic generation via a shared seed; only crater events are sent after the match starts.
