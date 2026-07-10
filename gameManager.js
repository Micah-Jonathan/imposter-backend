const { getRandomWordPair } = require("./wordPacks");
const { getBotClue, getRandomBotName } = require("./botManager");

const rooms = new Map();

// ─── Room Structure ───────────────────────────────────────────────────────────
function createRoom(hostId, roomCode) {
  return {
    code: roomCode,
    hostId,
    phase: "lobby",        // lobby | clue | vote | roundreveal | gameover
    players: [],           // { id, name, isBot, isConnected, isSpectator, word, isImposter, clue }
    wordPair: null,
    round: 0,
    settings: {
      maxPlayers: 12,
      minPlayers: 3,
      botCount: 0,
      useAIBots: true,
      impostersKnowRole: false,
      clueTimeoutSeconds: 60,
      customWords: null,     // { normalWord, imposterWord } if host sets custom words
      wordCategory: null,    // specific category to pick from, null = random
    },
    clueOrder: [],           // active (non-spectator) player ids in order
    currentClueIndex: 0,
    votes: {},               // voterId -> targetId
    lastRoundResult: null,   // result of the most recent voting round
    createdAt: Date.now(),
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  } while (rooms.has(code));
  return code;
}

// What each player is allowed to see about themselves and others
function getRoomSafeState(room, requestingPlayerId = null) {
  const requestingPlayer = room.players.find((p) => p.id === requestingPlayerId);
  const isRevealPhase = room.phase === "roundreveal" || room.phase === "gameover";

  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    round: room.round,
    settings: room.settings,
    currentClueIndex: room.currentClueIndex,
    clueOrder: room.clueOrder,
    lastRoundResult: isRevealPhase ? room.lastRoundResult : null,
    players: room.players.map((p) => {
      const isOwnPlayer = p.id === requestingPlayerId;
      const shouldRevealRole = isRevealPhase || isOwnPlayer;
      const shouldRevealWord = isRevealPhase || isOwnPlayer;

      // During clue/vote phases, a player sees their own word but NOT their role
      // unless impostersKnowRole is enabled (then imposters see their role too)
      let revealRole = false;
      if (isRevealPhase) revealRole = true;
      else if (isOwnPlayer && room.settings.impostersKnowRole && p.isImposter) revealRole = true;
      // crew never know they're crew — that's the whole point

      return {
        id: p.id,
        name: p.name,
        isBot: p.isBot,
        isConnected: p.isConnected,
        isSpectator: p.isSpectator,
        clue: p.clue,
        voteCount: Object.values(room.votes).filter((v) => v === p.id).length,
        hasVoted: !!room.votes[p.id],
        ...(shouldRevealWord ? { word: p.word } : {}),
        ...(revealRole ? { isImposter: p.isImposter } : {}),
      };
    }),
    ...(isRevealPhase ? { wordPair: room.wordPair } : {}),
  };
}

// ─── Room Actions ─────────────────────────────────────────────────────────────
function createAndJoinRoom(playerId, playerName) {
  const code = generateRoomCode();
  const room = createRoom(playerId, code);
  rooms.set(code, room);
  joinRoom(code, playerId, playerName);
  return { success: true, code };
}

function joinRoom(code, playerId, playerName) {
  const room = rooms.get(code);
  if (!room) return { success: false, error: "Room not found" };
  if (room.phase !== "lobby") return { success: false, error: "Game already in progress" };

  const humanCount = room.players.filter((p) => !p.isBot).length;
  const hasBots = room.players.some((p) => p.isBot);
  const effectiveMax = hasBots ? 10 : 20;

  if (humanCount >= effectiveMax) return { success: false, error: "Room is full" };
  if (room.players.find((p) => p.id === playerId)) return { success: true, code };

  room.players.push({
    id: playerId,
    name: playerName,
    isBot: false,
    isConnected: true,
    isSpectator: false,
    word: null,
    isImposter: null,
    clue: null,
  });
  return { success: true, code };
}

function leaveRoom(code, playerId) {
  const room = rooms.get(code);
  if (!room) return;
  room.players = room.players.filter((p) => p.id !== playerId);
  if (room.players.filter((p) => !p.isBot).length === 0) {
    rooms.delete(code);
  }
}

function updateSettings(code, playerId, newSettings) {
  const room = rooms.get(code);
  if (!room) return { success: false, error: "Room not found" };
  if (room.hostId !== playerId) return { success: false, error: "Only the host can change settings" };

  // Validate maxPlayers based on whether bots are present
  if (newSettings.maxPlayers) {
    const hasBots = room.players.some((p) => p.isBot) || (newSettings.botCount > 0);
    const cap = hasBots ? 10 : 20;
    newSettings.maxPlayers = Math.min(newSettings.maxPlayers, cap);
  }

  room.settings = { ...room.settings, ...newSettings };
  return { success: true };
}

// ─── Bot Management ───────────────────────────────────────────────────────────
function addBots(code, targetCount) {
  const room = rooms.get(code);
  if (!room) return;

  // Remove all existing bots first, then add the target number
  room.players = room.players.filter((p) => !p.isBot);

  const humanCount = room.players.filter((p) => !p.isBot).length;
  const maxBots = Math.min(targetCount, 10 - humanCount);

  const usedNames = room.players.map((p) => p.name);
  for (let i = 0; i < maxBots; i++) {
    const botName = getRandomBotName(usedNames);
    usedNames.push(botName);
    room.players.push({
      id: `bot_${Date.now()}_${i}`,
      name: botName,
      isBot: true,
      isConnected: true,
      isSpectator: false,
      word: null,
      isImposter: null,
      clue: null,
    });
  }
}

function removeBots(code) {
  const room = rooms.get(code);
  if (!room) return;
  room.players = room.players.filter((p) => !p.isBot);
}

// ─── Game Flow ────────────────────────────────────────────────────────────────
function startGame(code, playerId) {
  const room = rooms.get(code);
  if (!room) return { success: false, error: "Room not found" };
  if (room.hostId !== playerId) return { success: false, error: "Only the host can start the game" };

  const totalCount = room.players.length;
  if (totalCount < room.settings.minPlayers) {
    addBots(code, room.settings.minPlayers - totalCount);
  }

  return startNewRound(code);
}

function startNewRound(code) {
  const room = rooms.get(code);
  if (!room) return { success: false, error: "Room not found" };

  // Only active (non-spectator) players participate
  const activePlayers = room.players.filter((p) => !p.isSpectator);
  if (activePlayers.length < 3) {
    return { success: false, error: "Not enough active players to continue" };
  }

  const wordPair = room.settings.customWords
    ? { category: 'custom', normalWord: room.settings.customWords.normalWord, imposterWord: room.settings.customWords.imposterWord }
    : getRandomWordPair(room.settings.wordCategory);
  room.wordPair = wordPair;
  room.round += 1;
  room.votes = {};
  room.lastRoundResult = null;

  // Shuffle active players and assign roles
  const shuffled = [...activePlayers].sort(() => Math.random() - 0.5);
  const imposterCount = Math.max(1, Math.floor(shuffled.length * 0.25));

  // Assign imposters randomly first
  shuffled.forEach((p, i) => {
    p.isImposter = i < imposterCount;
    p.word = p.isImposter ? wordPair.imposterWord : wordPair.normalWord;
    p.clue = null;
  });

  // Rule: if 2+ humans are active, at least one human must be an imposter
  const activeHumans = shuffled.filter((p) => !p.isBot);
  if (activeHumans.length >= 2) {
    const humanImposters = activeHumans.filter((p) => p.isImposter);
    if (humanImposters.length === 0) {
      // Swap a random bot imposter for a random human crew member
      const botImposters = shuffled.filter((p) => p.isBot && p.isImposter);
      const humanCrew = activeHumans.filter((p) => !p.isImposter);
      if (botImposters.length > 0 && humanCrew.length > 0) {
        const swapBot = botImposters[Math.floor(Math.random() * botImposters.length)];
        const swapHuman = humanCrew[Math.floor(Math.random() * humanCrew.length)];
        // Swap roles
        swapBot.isImposter = false;
        swapBot.word = wordPair.normalWord;
        swapHuman.isImposter = true;
        swapHuman.word = wordPair.imposterWord;
      } else if (humanCrew.length > 0) {
        // No bots to swap with — just make a human crew member an imposter directly
        const swapHuman = humanCrew[Math.floor(Math.random() * humanCrew.length)];
        swapHuman.isImposter = true;
        swapHuman.word = wordPair.imposterWord;
      }
    }
  }

  // Reset spectators' clue too (they were eliminated last round)
  room.players.filter((p) => p.isSpectator).forEach((p) => { p.clue = null; });

  room.clueOrder = shuffled.map((p) => p.id);
  room.currentClueIndex = 0;
  room.phase = "clue";

  return { success: true };
}

function submitClue(code, playerId, clue) {
  const room = rooms.get(code);
  if (!room) return { success: false, error: "Room not found" };
  if (room.phase !== "clue") return { success: false, error: "Not in clue phase" };

  const expectedPlayerId = room.clueOrder[room.currentClueIndex];
  if (playerId !== expectedPlayerId) return { success: false, error: "Not your turn" };

  const player = room.players.find((p) => p.id === playerId);
  if (!player) return { success: false, error: "Player not found" };

  const sanitized = clue.trim().toLowerCase().replace(/[^a-z]/g, "");
  if (!sanitized) return { success: false, error: "Invalid clue — one word only" };
  if (sanitized === player.word.toLowerCase()) return { success: false, error: "You cannot say your secret word!" };

  player.clue = sanitized;
  room.currentClueIndex += 1;

  const allDone = room.currentClueIndex >= room.clueOrder.length;
  if (allDone) room.phase = "vote";

  return { success: true, allDone };
}

async function processBotClues(code, io) {
  const room = rooms.get(code);
  if (!room || room.phase !== "clue") return;

  while (room.currentClueIndex < room.clueOrder.length) {
    const currentId = room.clueOrder[room.currentClueIndex];
    const currentPlayer = room.players.find((p) => p.id === currentId);
    if (!currentPlayer?.isBot) break;

    const allCluesSoFar = room.players.filter((p) => p.clue).map((p) => p.clue);

    // Short human-like pause
    await new Promise((res) => setTimeout(res, 800 + Math.random() * 800));

    // Build clues so far with player context
    const cluesSoFar = room.players
      .filter(p => p.clue)
      .map(p => ({ playerName: p.name, clue: p.clue }));

    const position = room.clueOrder.indexOf(currentPlayer.id) + 1;

    const clue = await getBotClue({
      word: currentPlayer.word,
      isImposter: currentPlayer.isImposter,
      crewWord: room.wordPair.normalWord,
      imposterWord: room.wordPair.imposterWord,
      category: room.wordPair.category,
      position,
      totalPlayers: room.clueOrder.length,
      cluesSoFar,
    });

    currentPlayer.clue = clue;
    room.currentClueIndex += 1;

    io.to(code).emit("clue_submitted", {
      playerId: currentPlayer.id,
      playerName: currentPlayer.name,
      clue,
    });

    if (room.currentClueIndex >= room.clueOrder.length) {
      room.phase = "vote";
      io.to(code).emit("phase_change", { phase: "vote", room: getRoomSafeState(room) });
      break;
    }

    const nextId = room.clueOrder[room.currentClueIndex];
    io.to(code).emit("your_turn", { playerId: nextId });
  }
}

function submitVote(code, voterId, targetId) {
  const room = rooms.get(code);
  if (!room) return { success: false, error: "Room not found" };
  if (room.phase !== "vote") return { success: false, error: "Not in voting phase" };

  const voter = room.players.find((p) => p.id === voterId);
  const target = room.players.find((p) => p.id === targetId);
  if (!voter || !target) return { success: false, error: "Invalid player" };
  if (voter.isSpectator) return { success: false, error: "Spectators cannot vote" };
  if (voterId === targetId) return { success: false, error: "Cannot vote for yourself" };
  if (target.isSpectator) return { success: false, error: "Cannot vote out a spectator" };

  room.votes[voterId] = targetId;

  // Resolve once every active human has voted
  const activeHumans = room.players.filter((p) => !p.isBot && !p.isSpectator);
  const humanVotesCast = activeHumans.filter((p) => room.votes[p.id]).length;
  const allVoted = humanVotesCast === activeHumans.length;

  if (allVoted) {
    // Bots vote — they target the player with fewest votes so far (try to be smart)
    room.players
      .filter((p) => p.isBot && !p.isSpectator && !room.votes[p.id])
      .forEach((bot) => {
        const eligibleTargets = room.players.filter((p) => p.id !== bot.id && !p.isSpectator);
        const target = eligibleTargets[Math.floor(Math.random() * eligibleTargets.length)];
        room.votes[bot.id] = target.id;
      });

    return { success: true, phase: "roundreveal", result: resolveVotes(room) };
  }

  return { success: true, phase: "vote", votesIn: Object.keys(room.votes).length };
}

function resolveVotes(room) {
  // Tally votes
  const voteTally = {};
  room.players.filter((p) => !p.isSpectator).forEach((p) => { voteTally[p.id] = 0; });
  Object.values(room.votes).forEach((targetId) => {
    if (voteTally[targetId] !== undefined) voteTally[targetId]++;
  });

  const maxVotes = Math.max(...Object.values(voteTally));
  const mostVoted = Object.entries(voteTally)
    .filter(([, v]) => v === maxVotes)
    .map(([id]) => id);

  // In a tie, nobody is eliminated
  const isTie = mostVoted.length > 1;
  const eliminatedId = isTie ? null : mostVoted[0];
  const eliminatedPlayer = eliminatedId ? room.players.find((p) => p.id === eliminatedId) : null;

  // Eliminate the player — they become a spectator
  if (eliminatedPlayer) {
    eliminatedPlayer.isSpectator = true;
  }

  const activePlayers = room.players.filter((p) => !p.isSpectator);
  const activeImposters = activePlayers.filter((p) => p.isImposter);
  const activeCrew = activePlayers.filter((p) => !p.isImposter);

  // Win conditions
  const allImpostersCaught = activeImposters.length === 0;
  const impostersWin = activeImposters.length >= activeCrew.length;
  const gameOver = allImpostersCaught || impostersWin;

  const result = {
    voteTally,
    mostVoted,
    isTie,
    eliminatedId,
    eliminatedName: eliminatedPlayer?.name || null,
    eliminatedWasImposter: eliminatedPlayer?.isImposter || false,
    gameOver,
    winner: gameOver ? (allImpostersCaught ? "crew" : "imposters") : null,
    wordPair: room.wordPair,
    allImposterIds: room.players.filter((p) => p.isImposter).map((p) => p.id),
  };

  room.lastRoundResult = result;
  room.phase = gameOver ? "gameover" : "roundreveal";

  return result;
}

function continueToNextRound(code, playerId) {
  const room = rooms.get(code);
  if (!room) return { success: false, error: "Room not found" };
  if (room.hostId !== playerId) return { success: false, error: "Only the host can continue" };
  if (room.phase !== "roundreveal") return { success: false, error: "Not in reveal phase" };
  return startNewRound(code);
}

function resetToLobby(code) {
  const room = rooms.get(code);
  if (!room) return;
  room.phase = "lobby";
  room.wordPair = null;
  room.clueOrder = [];
  room.currentClueIndex = 0;
  room.votes = {};
  room.lastRoundResult = null;
  room.round = 0;
  room.players.forEach((p) => {
    p.word = null;
    p.isImposter = null;
    p.clue = null;
    p.isSpectator = false;
  });
  room.players = room.players.filter((p) => !p.isBot);
}

function getRoom(code) {
  return rooms.get(code);
}

module.exports = {
  createAndJoinRoom,
  joinRoom,
  leaveRoom,
  updateSettings,
  addBots,
  removeBots,
  startGame,
  startNewRound,
  submitClue,
  processBotClues,
  submitVote,
  continueToNextRound,
  resetToLobby,
  getRoom,
  getRoomSafeState,
};
