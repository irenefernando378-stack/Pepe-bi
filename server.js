const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.BINGO_HOST_PASSWORD;
const MAX_PLAYERS = 60;

const CELEBRATION_TIME = 50000;
const TOMBOLA_TIME = 120000;

const DATA_FILE = process.env.BINGO_DATA_FILE ||
  path.join(__dirname, "bingo-state.json");

app.use(express.json({ limit: "16kb" }));

app.use("/bingo-audio", express.static(
  path.join(__dirname, "bingo-audio")
));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

const prizes = [
  {
    key: "ambo",
    count: 2,
    song: "Mamma Mia",
    artist: "ABBA",
    file: "mamma-mia.mp3"
  },
  {
    key: "terno",
    count: 3,
    song: "Rasputin",
    artist: "Boney M.",
    file: "rasputin.mp3"
  },
  {
    key: "quaterna",
    count: 4,
    song: "Y.M.C.A.",
    artist: "Village People",
    file: "ymca.mp3"
  },
  {
    key: "cinquina",
    count: 5,
    song: "The Final Countdown",
    artist: "Europe",
    file: "final-countdown.mp3"
  },
  {
    key: "tombola",
    count: 15,
    song: "We Are the Champions",
    artist: "Queen",
    file: "we-are-the-champions.mp3"
  }
];

function celebrationDuration(category) {
  return category === "tombola"
    ? TOMBOLA_TIME
    : CELEBRATION_TIME;
}

function randomId() {
  return crypto.randomBytes(32).toString("hex");
}

function randomInt(max) {
  return crypto.randomInt(max);
}

function shuffle(array) {
  const result = [...array];

  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);

    [result[i], result[j]] =
      [result[j], result[i]];
  }

  return result;
}

function newGame() {
  return {
    gameId: randomId(),
    status: "waiting",
    drawn: [],
    players: {},
    winners: {},
    celebration: null,
    queue: []
  };
}

let game = newGame();

try {
  if (fs.existsSync(DATA_FILE)) {
    game = JSON.parse(
      fs.readFileSync(DATA_FILE, "utf8")
    );
  }
} catch (error) {
  console.error("State loading error:", error);
  process.exit(1);
}

const hostTokens = new Set();
const lastSeen = new Map();
const loginAttempts = new Map();

function saveGame() {
  fs.mkdirSync(path.dirname(DATA_FILE), {
    recursive: true
  });

  const temporary = DATA_FILE + ".tmp";

  fs.writeFileSync(
    temporary,
    JSON.stringify(game),
    { mode: 0o600 }
  );

  fs.renameSync(temporary, DATA_FILE);
}

function createTicket() {
  while (true) {
    const rows = Array.from(
      { length: 3 },
      () => Array(9).fill(null)
    );

    const positions = rows.map(() =>
      shuffle(
        Array.from({ length: 9 }, (_, i) => i)
      ).slice(0, 5)
    );

    let valid = true;

    for (let column = 0; column < 9; column++) {
      const occupied = [];

      for (let row = 0; row < 3; row++) {
        if (positions[row].includes(column)) {
          occupied.push(row);
        }
      }

      if (!occupied.length) {
        valid = false;
        break;
      }

      const minimum = column === 0
        ? 1
        : column * 10;

      const maximum = column === 8
        ? 90
        : column * 10 + 9;

      const numbers = [];

      for (let n = minimum; n <= maximum; n++) {
        numbers.push(n);
      }

      const selected = shuffle(numbers)
        .slice(0, occupied.length)
        .sort((a, b) => a - b);

      occupied.forEach((row, index) => {
        rows[row][column] = selected[index];
      });
    }

    if (valid) return rows;
  }
}

function uniqueTicket() {
  const existing = new Set(
    Object.values(game.players)
      .map(player => JSON.stringify(player.ticket))
  );

  while (true) {
    const ticket = createTicket();

    if (!existing.has(JSON.stringify(ticket))) {
      return ticket;
    }
  }
}

function isHost(token) {
  return typeof token === "string" &&
    hostTokens.has(token);
}

function getPlayer(token) {
  if (typeof token !== "string") return null;

  if (!Object.hasOwn(game.players, token)) {
    return null;
  }

  return game.players[token];
}

function connectedPlayers() {
  const now = Date.now();

  return Object.keys(game.players).filter(token =>
    now - (lastSeen.get(token) || 0) < 15000
  ).length;
}

function getState(token) {
  const player = getPlayer(token);

  return {
    gameId: game.gameId,
    status: game.status,
    drawn: game.drawn,
    connected: connectedPlayers(),
    winners: game.winners,
    celebration: game.celebration,
    backgroundAudio: "/bingo-audio/background.mp3",

    me: player ? {
      id: player.id,
      nickname: player.nickname,
      ticket: player.ticket
    } : null
  };
}

function requireHost(req, res, next) {
  if (!isHost(req.body.token)) {
    return res.status(403).json({
      error: "Access denied"
    });
  }

  next();
}

function checkPrize(player, prize, drawn) {
  const rows = player.ticket.map(row =>
    row.filter(number =>
      number !== null && drawn.has(number)
    ).length
  );

  if (prize.key === "tombola") {
    return rows.reduce((a, b) => a + b, 0) === 15;
  }

  return rows.some(count => count >= prize.count);
}

function findWinners(number) {
  const drawn = new Set(game.drawn);
  const players = Object.values(game.players);

  for (const prize of prizes) {
    if (game.winners[prize.key]) continue;

    const eligible = players.filter(player =>
      checkPrize(player, prize, drawn)
    );

    if (!eligible.length) continue;

    const winner = eligible[randomInt(eligible.length)];

    const configuredStart = Number(
      process.env[
        "BINGO_" + prize.key.toUpperCase() + "_START"
      ] || 0
    );

    const award = {
      id: randomId(),
      category: prize.key,
      playerId: winner.id,
      nickname: winner.nickname,
      number,
      song: prize.song,
      artist: prize.artist,
      audioUrl: "/bingo-audio/" + prize.file,

      start: Number.isFinite(configuredStart)
        ? Math.max(0, configuredStart)
        : 0,

      duration: celebrationDuration(prize.key) / 1000,

      endsAt: null
    };

    game.winners[prize.key] = { ...award };
    game.queue.push(award);
  }
}

function nextCelebration() {
  if (game.queue.length) {
    const award = game.queue.shift();

    const duration = celebrationDuration(
      award.category
    );

    award.duration = duration / 1000;
    award.endsAt = Date.now() + duration;

    game.celebration = award;
    game.status = "celebrating";

  } else {
    game.celebration = null;

    game.status = game.winners.tombola ||
      game.drawn.length === 90
      ? "finished"
      : "playing";
  }
}

function updateCelebration() {
  if (
    game.celebration &&
    Date.now() >= game.celebration.endsAt
  ) {
    nextCelebration();
    saveGame();
  }
}

setInterval(() => {
  try {
    updateCelebration();
  } catch (error) {
    console.error(error);
  }
}, 250);

app.use("/api/bingo", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");

  updateCelebration();

  next();
});

app.post("/api/bingo/host", (req, res) => {
  const ip = req.ip;
  const now = Date.now();

  let attempts = loginAttempts.get(ip);

  if (!attempts || now - attempts.time > 60000) {
    attempts = { count: 0, time: now };
  }

  if (attempts.count >= 10) {
    return res.status(429).json({
      error: "Too many attempts"
    });
  }

  const supplied = typeof req.body.password === "string"
    ? req.body.password
    : "";

  const expected = Buffer.from(PASSWORD || "");
  const received = Buffer.from(supplied);

  const valid = Boolean(PASSWORD) &&
    expected.length === received.length &&
    crypto.timingSafeEqual(expected, received);

  if (!valid) {
    attempts.count++;

    loginAttempts.set(ip, attempts);

    return res.status(403).json({
      error: "Incorrect password"
    });
  }

  loginAttempts.delete(ip);

  const token = randomId();

  hostTokens.add(token);

  res.json({ token });
});

app.post("/api/bingo/join", (req, res) => {
  const resumeToken = req.body.resumeToken;
  const previous = getPlayer(resumeToken);

  if (previous) {
    lastSeen.set(resumeToken, Date.now());

    return res.json({
      token: resumeToken
    });
  }

  if (game.status !== "waiting") {
    return res.status(409).json({
      error: "Game already started"
    });
  }

  if (
    Object.keys(game.players).length >= MAX_PLAYERS
  ) {
    return res.status(409).json({
      error: "Game is full"
    });
  }

  const nickname = typeof req.body.nickname === "string"
    ? req.body.nickname.trim().slice(0, 24)
    : "";

  if (!nickname) {
    return res.status(400).json({
      error: "Nickname required"
    });
  }

  const duplicate = Object.values(game.players)
    .some(player =>
      player.nickname.toLowerCase() ===
      nickname.toLowerCase()
    );

  if (duplicate) {
    return res.status(409).json({
      error: "Nickname already used"
    });
  }

  const token = randomId();

  game.players[token] = {
    id: randomId(),
    nickname,
    ticket: uniqueTicket()
  };

  lastSeen.set(token, Date.now());

  saveGame();

  res.json({ token });
});

app.post("/api/bingo/state", (req, res) => {
  const token = req.body.token;

  if (!isHost(token) && !getPlayer(token)) {
    return res.status(403).json({
      error: "Access denied"
    });
  }

  if (getPlayer(token)) {
    lastSeen.set(token, Date.now());
  }

  res.json(getState(token));
});

app.post(
  "/api/bingo/draw",
  requireHost,
  (req, res) => {

    if (
      game.status === "celebrating" ||
      game.status === "finished"
    ) {
      return res.status(409).json({
        error: "Draw unavailable"
      });
    }

    const drawn = new Set(game.drawn);
    const available = [];

    for (let n = 1; n <= 90; n++) {
      if (!drawn.has(n)) {
        available.push(n);
      }
    }

    if (!available.length) {
      game.status = "finished";

      saveGame();

      return res.json(
        getState(req.body.token)
      );
    }

    const number =
      available[randomInt(available.length)];

    game.drawn.push(number);
    game.status = "playing";

    findWinners(number);

    if (game.queue.length) {
      nextCelebration();
    } else if (game.drawn.length === 90) {
      game.status = "finished";
    }

    saveGame();

    res.json(getState(req.body.token));
  }
);

app.post(
  "/api/bingo/resume",
  requireHost,
  (req, res) => {

    updateCelebration();

    res.json(getState(req.body.token));
  }
);

app.post(
  "/api/bingo/reset",
  requireHost,
  (req, res) => {

    const previousPlayers = game.players;

    game = newGame();

    for (const [token, player] of
      Object.entries(previousPlayers)) {

      game.players[token] = {
        id: player.id,
        nickname: player.nickname,
        ticket: uniqueTicket()
      };
    }

    saveGame();

    res.json(getState(req.body.token));
  }
);

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

app.use((error, req, res, next) => {
  console.error(error);

  res.status(500).json({
    error: "Server error"
  });
});

if (!PASSWORD) {
  console.warn(
    "Set BINGO_HOST_PASSWORD before playing."
  );
}

app.listen(PORT, "0.0.0.0", () => {
  console.log("PEPE BINGO running on port " + PORT);
});
