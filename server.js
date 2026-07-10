require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const {
  createAndJoinRoom,
  joinRoom,
  leaveRoom,
  updateSettings,
  addBots,
  removeBots,
  startGame,
  submitClue,
  processBotClues,
  submitVote,
  continueToNextRound,
  resetToLobby,
  getRoom,
  getRoomSafeState,
} = require("./gameManager");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] },
});

app.use(cors());
app.use(express.json());

app.get("/health", (req, res) => res.json({ status: "ok" }));

// ─── Helpers ──────────────────────────────────────────────────────────────────
async function kickOffBotClues(code) {
  const room = getRoom(code);
  if (!room || room.phase !== "clue") return;

  const nextId = room.clueOrder[room.currentClueIndex];
  const nextPlayer = room.players.find((p) => p.id === nextId);
  if (!nextPlayer?.isBot) return;

  await processBotClues(code, io);

  const updatedRoom = getRoom(code);
  if (!updatedRoom) return;

  if (updatedRoom.phase === "vote") {
    io.to(code).emit("phase_change", { phase: "vote", room: getRoomSafeState(updatedRoom) });
  } else {
    const nextId = updatedRoom.clueOrder[updatedRoom.currentClueIndex];
    io.to(nextId).emit("your_turn", { playerId: nextId });
    io.to(code).emit("phase_update", { room: getRoomSafeState(updatedRoom) });
  }
}

// ─── Socket Events ────────────────────────────────────────────────────────────
io.on("connection", (socket) => {
  console.log(`[+] Connected: ${socket.id}`);

  // ── CREATE ROOM ────────────────────────────────────────────────────────────
  socket.on("create_room", ({ playerName }, callback) => {
    const { success, code, error } = createAndJoinRoom(socket.id, playerName);
    if (!success) return callback({ success: false, error });

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerName = playerName;

    const room = getRoom(code);
    callback({ success: true, code, room: getRoomSafeState(room, socket.id) });
    console.log(`[Room] ${playerName} created ${code}`);
  });

  // ── JOIN ROOM ──────────────────────────────────────────────────────────────
  socket.on("join_room", ({ code, playerName }, callback) => {
    const result = joinRoom(code, socket.id, playerName);
    if (!result.success) return callback(result);

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerName = playerName;

    const room = getRoom(code);
    socket.to(code).emit("player_joined", {
      playerId: socket.id,
      playerName,
      room: getRoomSafeState(room),
    });

    callback({ success: true, code, room: getRoomSafeState(room, socket.id) });
    console.log(`[Room] ${playerName} joined ${code}`);
  });

  // ── UPDATE SETTINGS ────────────────────────────────────────────────────────
  socket.on("update_settings", ({ settings }, callback) => {
    const code = socket.data.roomCode;
    const result = updateSettings(code, socket.id, settings);
    if (!result.success) return callback(result);

    const room = getRoom(code);
    io.to(code).emit("settings_updated", { settings: room.settings });
    callback({ success: true });
  });

  // ── ADD / REMOVE BOTS ──────────────────────────────────────────────────────
  socket.on("add_bots", ({ count }, callback) => {
    const code = socket.data.roomCode;
    addBots(code, count);
    const room = getRoom(code);
    io.to(code).emit("room_updated", { room: getRoomSafeState(room) });
    callback({ success: true });
  });

  socket.on("remove_bots", (_, callback) => {
    const code = socket.data.roomCode;
    removeBots(code);
    const room = getRoom(code);
    io.to(code).emit("room_updated", { room: getRoomSafeState(room) });
    callback({ success: true });
  });

  // ── START GAME ─────────────────────────────────────────────────────────────
  socket.on("start_game", async (_, callback) => {
    const code = socket.data.roomCode;
    const result = startGame(code, socket.id);
    if (!result.success) return callback(result);

    const room = getRoom(code);

    // Send each human player their personalised state (word visible, role if applicable)
    room.players.filter((p) => !p.isBot).forEach((player) => {
      io.to(player.id).emit("game_started", {
        room: getRoomSafeState(room, player.id),
        yourWord: player.word,
        // Only reveal role if setting is on AND they are the imposter
        yourRole: room.settings.impostersKnowRole && player.isImposter ? "imposter" : "unknown",
      });
    });

    callback({ success: true });
    await kickOffBotClues(code);

    const updatedRoom = getRoom(code);
    if (updatedRoom?.phase === "clue") {
      const firstHumanId = updatedRoom.clueOrder[updatedRoom.currentClueIndex];
      io.to(firstHumanId).emit("your_turn", { playerId: firstHumanId });
    }
  });

  // ── SUBMIT CLUE ────────────────────────────────────────────────────────────
  socket.on("submit_clue", async ({ clue }, callback) => {
    const code = socket.data.roomCode;
    const result = submitClue(code, socket.id, clue);
    if (!result.success) return callback(result);

    const room = getRoom(code);
    const player = room.players.find((p) => p.id === socket.id);

    io.to(code).emit("clue_submitted", {
      playerId: socket.id,
      playerName: socket.data.playerName,
      clue: player?.clue,
      room: getRoomSafeState(room),
    });

    callback({ success: true });

    if (result.allDone) {
      io.to(code).emit("phase_change", { phase: "vote", room: getRoomSafeState(room) });
    } else {
      await kickOffBotClues(code);
      const updatedRoom = getRoom(code);
      if (updatedRoom?.phase === "clue") {
        const nextId = updatedRoom.clueOrder[updatedRoom.currentClueIndex];
        io.to(nextId).emit("your_turn", { playerId: nextId });
        io.to(code).emit("phase_update", { room: getRoomSafeState(updatedRoom) });
      }
    }
  });

  // ── SUBMIT VOTE ────────────────────────────────────────────────────────────
  socket.on("submit_vote", ({ targetId }, callback) => {
    const code = socket.data.roomCode;
    const result = submitVote(code, socket.id, targetId);
    if (!result.success) return callback(result);

    const room = getRoom(code);

    io.to(code).emit("vote_cast", {
      voterId: socket.id,
      room: getRoomSafeState(room),
    });

    if (result.phase === "roundreveal" || result.phase === "gameover") {
      // Send personalised reveal state to each player
      room.players.filter((p) => !p.isBot).forEach((player) => {
        io.to(player.id).emit("phase_change", {
          phase: room.phase,
          room: getRoomSafeState(room, player.id),
          result: result.result,
        });
      });
    }

    callback({ success: true });
  });

  // ── CONTINUE TO NEXT ROUND ─────────────────────────────────────────────────
  socket.on("next_round", async (_, callback) => {
    const code = socket.data.roomCode;
    const result = continueToNextRound(code, socket.id);
    if (!result.success) return callback(result);

    const room = getRoom(code);

    // Send each human their new word (personalised)
    room.players.filter((p) => !p.isBot && !p.isSpectator).forEach((player) => {
      io.to(player.id).emit("round_started", {
        room: getRoomSafeState(room, player.id),
        yourWord: player.word,
        yourRole: room.settings.impostersKnowRole && player.isImposter ? "imposter" : "unknown",
      });
    });

    // Spectators get the safe state too (no word)
    room.players.filter((p) => !p.isBot && p.isSpectator).forEach((player) => {
      io.to(player.id).emit("round_started", {
        room: getRoomSafeState(room, player.id),
        spectating: true,
      });
    });

    callback({ success: true });
    await kickOffBotClues(code);

    const updatedRoom = getRoom(code);
    if (updatedRoom?.phase === "clue") {
      const firstHumanId = updatedRoom.clueOrder[updatedRoom.currentClueIndex];
      io.to(firstHumanId).emit("your_turn", { playerId: firstHumanId });
    }
  });

  // ── PLAY AGAIN (full reset) ────────────────────────────────────────────────
  socket.on("play_again", (_, callback) => {
    const code = socket.data.roomCode;
    resetToLobby(code);
    const room = getRoom(code);
    if (!room) return callback({ success: false, error: "Room not found" });

    io.to(code).emit("returned_to_lobby", { room: getRoomSafeState(room) });
    callback({ success: true });
  });

  // ── DISCONNECT ─────────────────────────────────────────────────────────────
  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    if (!code) return;

    const room = getRoom(code);
    if (room) {
      const player = room.players.find((p) => p.id === socket.id);
      if (player) player.isConnected = false;

      socket.to(code).emit("player_disconnected", {
        playerId: socket.id,
        playerName: socket.data.playerName,
        room: getRoomSafeState(room),
      });

      const connectedHumans = room.players.filter((p) => !p.isBot && p.isConnected);
      if (connectedHumans.length === 0) leaveRoom(code, socket.id);
    }

    console.log(`[-] Disconnected: ${socket.id} (${socket.data.playerName})`);
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`\n🎮 Imposter Game Server running on port ${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/health\n`);
});
