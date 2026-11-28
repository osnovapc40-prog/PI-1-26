const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Chess } = require("chess.js");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
const PORT = process.env.PORT || 3000;

app.use(express.static("public"));
app.get("/health", (_req, res) => res.json({ ok: true, service: "AYANOKOJI CHESS ONLINE" }));

const rooms = new Map();
const waiting = [];
const socketRoom = new Map();

const makeCode = () => crypto.randomBytes(3).toString("hex").toUpperCase();
const cleanName = (v) => String(v || "Игрок").trim().slice(0, 18) || "Игрок";

function publicState(room) {
  const game = room.game;
  const now = Date.now();
  const clocks = { ...room.clocks };
  if (!room.paused && room.started && !game.isGameOver() && room.turnStartedAt) {
    const color = game.turn() === "w" ? "white" : "black";
    clocks[color] = Math.max(0, clocks[color] - (now - room.turnStartedAt));
  }
  return {
    code: room.code,
    players: room.players,
    fen: game.fen(),
    pgn: game.pgn(),
    turn: game.turn(),
    history: game.history({ verbose: true }).map(m => ({ from: m.from, to: m.to, san: m.san })),
    clocks,
    initialTime: room.initialTime,
    started: room.started,
    paused: room.paused,
    status: room.status,
    result: room.result,
    drawOffer: room.drawOffer,
    rematch: room.rematch,
    lastMove: room.lastMove,
    spectatorCount: room.spectators.size,
    gameOverReason: room.gameOverReason || null
  };
}

function emitRoom(room) {
  io.to(room.code).emit("state", publicState(room));
}

function leaveCurrent(socket) {
  const code = socketRoom.get(socket.id);
  if (!code) return;
  const room = rooms.get(code);
  socketRoom.delete(socket.id);
  socket.leave(code);
  if (!room) return;
  const color = room.players.white?.id === socket.id ? "white" :
                room.players.black?.id === socket.id ? "black" : null;
  if (color) {
    room.players[color] = null;
    if (room.started && room.status === "playing") {
      room.paused = true;
      room.status = "disconnected";
      room.disconnectColor = color;
      room.disconnectAt = Date.now();
      io.to(code).emit("notice", `${color === "white" ? "Белые" : "Чёрные"} отключились. Партия приостановлена на 60 секунд.`);
      setTimeout(() => {
        const current = rooms.get(code);
        if (current && current.status === "disconnected" && current.disconnectColor === color) {
          current.status = "finished";
          current.result = color === "white" ? "black" : "white";
          current.gameOverReason = "disconnect";
          current.paused = false;
          emitRoom(current);
        }
      }, 60000);
    }
  } else {
    room.spectators.delete(socket.id);
  }
  emitRoom(room);
  if (!room.players.white && !room.players.black && room.spectators.size === 0) {
    setTimeout(() => {
      const r = rooms.get(code);
      if (r && !r.players.white && !r.players.black && r.spectators.size === 0) rooms.delete(code);
    }, 30000);
  }
}

function createRoom(socket, name, initialTime = 300) {
  let code;
  do { code = makeCode(); } while (rooms.has(code));
  const room = {
    code, game: new Chess(),
    players: { white: { id: socket.id, name: cleanName(name) }, black: null },
    spectators: new Set(),
    clocks: { white: initialTime * 1000, black: initialTime * 1000 },
    initialTime, started: false, paused: false, status: "waiting",
    result: null, drawOffer: null, rematch: { white: false, black: false },
    turnStartedAt: null, lastMove: null
  };
  rooms.set(code, room);
  socket.join(code);
  socketRoom.set(socket.id, code);
  socket.emit("joined", { code, color: "white" });
  emitRoom(room);
  return room;
}

function startIfReady(room) {
  if (room.players.white && room.players.black) {
    room.started = true;
    room.paused = false;
    room.status = "playing";
    room.turnStartedAt = Date.now();
    emitRoom(room);
  }
}

function finish(room, result, reason) {
  room.status = "finished";
  room.result = result;
  room.paused = false;
  room.turnStartedAt = null;
  room.gameOverReason = reason;
  emitRoom(room);
}

function settleClock(room) {
  if (!room.started || room.paused || room.status !== "playing" || !room.turnStartedAt) return true;
  const color = room.game.turn() === "w" ? "white" : "black";
  room.clocks[color] -= Date.now() - room.turnStartedAt;
  room.turnStartedAt = Date.now();
  if (room.clocks[color] <= 0) {
    room.clocks[color] = 0;
    finish(room, color === "white" ? "black" : "white", "timeout");
    return false;
  }
  return true;
}

io.on("connection", socket => {
  socket.on("create-room", ({ name, minutes } = {}) => {
    leaveCurrent(socket);
    const mins = Math.min(30, Math.max(1, Number(minutes) || 5));
    createRoom(socket, name, mins * 60);
  });

  socket.on("join-room", ({ code, name } = {}) => {
    leaveCurrent(socket);
    const room = rooms.get(String(code || "").trim().toUpperCase());
    if (!room) return socket.emit("error-message", "Комната не найдена. Проверь код.");
    if (room.players.white && room.players.black) return socket.emit("error-message", "В комнате уже есть два игрока.");
    if (room.status === "finished") return socket.emit("error-message", "Эта партия уже завершена.");
    const color = room.players.white ? "black" : "white";
    room.players[color] = { id: socket.id, name: cleanName(name) };
    socket.join(room.code);
    socketRoom.set(socket.id, room.code);
    socket.emit("joined", { code: room.code, color });
    if (room.status === "disconnected") {
      room.status = "playing";
      room.paused = false;
      room.turnStartedAt = Date.now();
      room.disconnectColor = null;
      room.disconnectAt = null;
      io.to(room.code).emit("notice", "Место игрока занято. Партия продолжается.");
    }
    startIfReady(room);
  });

  socket.on("quick-match", ({ name, minutes } = {}) => {
    leaveCurrent(socket);
    const mins = Math.min(30, Math.max(1, Number(minutes) || 5));
    let room = null;
    while (waiting.length && !room) {
      const code = waiting.shift();
      const candidate = rooms.get(code);
      if (candidate && candidate.status === "waiting" && candidate.players.white && !candidate.players.black) room = candidate;
    }
    if (room) {
      room.players.black = { id: socket.id, name: cleanName(name) };
      socket.join(room.code);
      socketRoom.set(socket.id, room.code);
      socket.emit("joined", { code: room.code, color: "black" });
      startIfReady(room);
    } else {
      room = createRoom(socket, name, mins * 60);
      waiting.push(room.code);
      socket.emit("notice", "Ищем соперника. Не закрывай страницу — поиск продолжается.");
    }
  });

  socket.on("move", ({ from, to, promotion } = {}) => {
    const code = socketRoom.get(socket.id), room = rooms.get(code);
    if (!room || room.status !== "playing" || room.paused) return;
    const color = room.players.white?.id === socket.id ? "white" :
                  room.players.black?.id === socket.id ? "black" : null;
    if (!color || color !== (room.game.turn() === "w" ? "white" : "black")) return;
    if (!settleClock(room)) return;
    try {
      const move = room.game.move({ from, to, promotion: promotion || "q" });
      room.lastMove = { from: move.from, to: move.to };
      room.drawOffer = null;
      room.turnStartedAt = Date.now();
      if (room.game.isCheckmate()) finish(room, color, "checkmate");
      else if (room.game.isDraw()) finish(room, null, "draw");
      else emitRoom(room);
    } catch (_e) {
      socket.emit("error-message", "Недопустимый ход.");
    }
  });

  socket.on("chat", ({ text: message } = {}) => {
    const code = socketRoom.get(socket.id), room = rooms.get(code);
    if (!room || !message) return;
    const color = room.players.white?.id === socket.id ? "white" :
                  room.players.black?.id === socket.id ? "black" : "spectator";
    const player = room.players[color] || { name: "Зритель" };
    io.to(code).emit("chat", { name: player.name, color, text: String(message).slice(0, 240), at: Date.now() });
  });

  socket.on("offer-draw", () => {
    const room = rooms.get(socketRoom.get(socket.id));
    if (!room || room.status !== "playing") return;
    const color = room.players.white?.id === socket.id ? "white" : room.players.black?.id === socket.id ? "black" : null;
    if (!color) return;
    room.drawOffer = color;
    emitRoom(room);
  });

  socket.on("respond-draw", ({ accept } = {}) => {
    const room = rooms.get(socketRoom.get(socket.id));
    if (!room || !room.drawOffer) return;
    const color = room.players.white?.id === socket.id ? "white" : room.players.black?.id === socket.id ? "black" : null;
    if (!color || color === room.drawOffer) return;
    if (accept) finish(room, null, "agreement");
    else { room.drawOffer = null; emitRoom(room); }
  });

  socket.on("resign", () => {
    const room = rooms.get(socketRoom.get(socket.id));
    if (!room || room.status !== "playing") return;
    const color = room.players.white?.id === socket.id ? "white" : room.players.black?.id === socket.id ? "black" : null;
    if (color) finish(room, color === "white" ? "black" : "white", "resignation");
  });

  socket.on("rematch", () => {
    const room = rooms.get(socketRoom.get(socket.id));
    if (!room || room.status !== "finished") return;
    const color = room.players.white?.id === socket.id ? "white" : room.players.black?.id === socket.id ? "black" : null;
    if (!color) return;
    room.rematch[color] = true;
    if (room.rematch.white && room.rematch.black) {
      room.game = new Chess();
      room.clocks = { white: room.initialTime * 1000, black: room.initialTime * 1000 };
      room.started = true; room.paused = false; room.status = "playing";
      room.result = null; room.drawOffer = null; room.rematch = { white: false, black: false };
      room.turnStartedAt = Date.now(); room.lastMove = null;
    }
    emitRoom(room);
  });

  socket.on("cancel-search", () => {
    const code = socketRoom.get(socket.id), room = rooms.get(code);
    if (room && room.status === "waiting" && room.players.white?.id === socket.id) {
      const idx = waiting.indexOf(code); if (idx >= 0) waiting.splice(idx, 1);
      leaveCurrent(socket);
      rooms.delete(code);
      socket.emit("search-cancelled");
    }
  });

  socket.on("disconnect", () => leaveCurrent(socket));
});

setInterval(() => {
  for (const room of rooms.values()) {
    if (room.status === "playing" && !room.paused) {
      if (settleClock(room)) emitRoom(room);
    }
  }
}, 1000);

server.listen(PORT, () => console.log(`AYANOKOJI CHESS ONLINE listening on ${PORT}`));
