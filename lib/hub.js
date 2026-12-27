// WebSocket fan-out hub. One process holds every live socket per match;
// broadcast() serialises once and writes to every connected fan. If you scale
// out to multiple instances, publish the same payloads through Redis pub/sub
// and have each instance subscribe (see README, G1).
export class Hub {
  constructor() {
    this.rooms = new Map(); // matchId -> Set<ws>
  }

  join(matchId, ws) {
    if (!this.rooms.has(matchId)) this.rooms.set(matchId, new Set());
    this.rooms.get(matchId).add(ws);
  }

  leave(matchId, ws) {
    const room = this.rooms.get(matchId);
    if (!room) return;
    room.delete(ws);
    if (room.size === 0) this.rooms.delete(matchId);
  }

  broadcast(matchId, payload) {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return;
    const data = JSON.stringify(payload);
    for (const ws of room) {
      if (ws.readyState === ws.OPEN) {
        try { ws.send(data); } catch { /* client died; ignore */ }
      }
    }
  }

  broadcastAll(payload) {
    for (const matchId of this.rooms.keys()) this.broadcast(matchId, payload);
  }

  stats() {
    const rooms = [...this.rooms.entries()].map(([id, set]) => ({ matchId: id, fans: set.size }));
    const fans = rooms.reduce((a, r) => a + r.fans, 0);
    return { fans, rooms };
  }
}
