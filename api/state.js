// Pronos Miss France 2027 — API partagée (Vercel + Upstash Redis)
// Aucune dépendance : utilise l'API REST d'Upstash via fetch.

const crypto = require("crypto");

// Trouve les identifiants de la base, quel que soit le préfixe choisi dans Vercel
function findEnv(suffixes) {
  for (const s of suffixes) if (process.env[s]) return process.env[s];
  for (const s of suffixes) {
    const k = Object.keys(process.env).find((key) => key.endsWith("_" + s) && process.env[key]);
    if (k) return process.env[k];
  }
  return "";
}
const DB_URL = findEnv(["KV_REST_API_URL", "UPSTASH_REDIS_REST_URL"]);
const DB_TOKEN = findEnv(["KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_TOKEN"]);
const ADMIN_CODE = String(process.env.ADMIN_CODE || "MISS").trim().toUpperCase();

const NB_CANDS = 31;
const GAME = "mf27:game";
const PLAYERS = "mf27:players";

function defGame() {
  return { r1Locked: false, r2Locked: false, top12: [], final: [null, null, null, null, null], reveal: -1 };
}

async function redis(cmds) {
  const r = await fetch(DB_URL.replace(/\/+$/, "") + "/pipeline", {
    method: "POST",
    headers: { Authorization: "Bearer " + DB_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error("Base de données : erreur " + r.status);
  const out = await r.json();
  return out.map((x) => {
    if (x && x.error) throw new Error("Base de données : " + x.error);
    return x ? x.result : null;
  });
}

async function load() {
  const [g, h] = await redis([["GET", GAME], ["HGETALL", PLAYERS]]);
  let game = defGame();
  try { if (g) game = Object.assign(defGame(), JSON.parse(g)); } catch (e) {}
  const players = [];
  if (Array.isArray(h)) {
    for (let i = 0; i < h.length; i += 2) {
      try { players.push(JSON.parse(h[i + 1])); } catch (e) {}
    }
  } else if (h && typeof h === "object") {
    for (const k of Object.keys(h)) { try { players.push(JSON.parse(h[k])); } catch (e) {} }
  }
  players.sort((a, b) => (a.t || 0) - (b.t || 0));
  return { game, players };
}

const isCand = (x) => Number.isInteger(x) && x >= 0 && x < NB_CANDS;
const distinct = (arr) => new Set(arr).size === arr.length;
const top12Full = (g) => g.top12.length === 12;
const r2Open = (g) => g.r1Locked && top12Full(g) && !g.r2Locked;
const finalComplete = (g) => g.final.every((x) => x !== null);

function r1Complete(p) {
  const r = p.r1 || {};
  return Array.isArray(r.picks) && r.picks.length === 12 && r.miss !== null && r.picks.includes(r.miss);
}
function r2Complete(p, g) {
  const r = (p.r2 && p.r2.rank) || [];
  return top12Full(g) && r.length === 5 && r.every((x) => g.top12.includes(x)) && distinct(r);
}

function publicState(game, players, token) {
  const me = token ? players.find((p) => p.token === token) : null;
  return {
    game,
    players: players.map((p) => {
      const o = { id: p.id, name: p.name, r1done: r1Complete(p), r2done: r2Complete(p, game) };
      if (game.r1Locked) o.r1 = p.r1;           // pronos visibles seulement une fois la manche verrouillée
      if (game.r2Locked) o.r2 = p.r2;
      return o;
    }),
    me: me ? { id: me.id, name: me.name, r1: me.r1, r2: me.r2 } : null,
  };
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}
const fail = (res, status, error, message) => send(res, status, { error, message });

const savePlayer = (p) => redis([["HSET", PLAYERS, p.id, JSON.stringify(p)]]);
const saveGame = (g) => redis([["SET", GAME, JSON.stringify(g)]]);

module.exports = async function handler(req, res) {
  if (!DB_URL || !DB_TOKEN) {
    return fail(res, 500, "NO_DB", "La base de données n'est pas connectée. Dans Vercel : onglet Storage → Upstash for Redis → connecter au projet, puis Redeploy.");
  }
  try {
    if (req.method === "GET") {
      const token = (req.query && req.query.token) || "";
      const { game, players } = await load();
      return send(res, 200, publicState(game, players, token));
    }
    if (req.method !== "POST") return fail(res, 405, "METHOD", "Méthode non autorisée");

    let b = req.body;
    if (typeof b === "string") { try { b = JSON.parse(b || "{}"); } catch (e) { b = {}; } }
    b = b || {};
    const { game, players } = await load();
    const me = b.token ? players.find((p) => p.token === b.token) : null;

    switch (b.action) {
      case "join": {
        const name = String(b.name || "").trim().replace(/\s+/g, " ").slice(0, 20);
        if (!name) return fail(res, 400, "NAME", "Écris un prénom");
        if (players.length >= 60) return fail(res, 400, "FULL", "Trop de joueurs");
        if (players.some((p) => p.name.toLowerCase() === name.toLowerCase()))
          return fail(res, 409, "NAME_TAKEN", "Ce prénom est déjà pris. Ajoute une initiale (ex : " + name + " B.)");
        const p = {
          id: crypto.randomBytes(5).toString("hex"),
          token: crypto.randomBytes(16).toString("hex"),
          name, t: Date.now(),
          r1: { picks: [], miss: null }, r2: { rank: [null, null, null, null, null] },
        };
        await savePlayer(p);
        players.push(p);
        return send(res, 200, Object.assign(publicState(game, players, p.token), { token: p.token }));
      }

      case "r1": {
        if (!me) return fail(res, 401, "NO_PLAYER", "Joueur introuvable");
        if (game.r1Locked) return fail(res, 423, "LOCKED", "La manche 1 est verrouillée");
        const picks = Array.isArray(b.picks) ? b.picks.map(Number) : [];
        const miss = Number(b.miss);
        if (picks.length !== 12 || !picks.every(isCand) || !distinct(picks) || !picks.includes(miss))
          return fail(res, 400, "INVALID", "Il faut 12 candidates et une Miss France parmi elles");
        me.r1 = { picks, miss };
        await savePlayer(me);
        return send(res, 200, publicState(game, players, me.token));
      }

      case "r2": {
        if (!me) return fail(res, 401, "NO_PLAYER", "Joueur introuvable");
        if (!r2Open(game)) return fail(res, 423, "LOCKED", "La manche 2 n'est pas ouverte");
        const rank = Array.isArray(b.rank) ? b.rank.map(Number) : [];
        if (rank.length !== 5 || !distinct(rank) || !rank.every((x) => game.top12.includes(x)))
          return fail(res, 400, "INVALID", "Il faut 5 candidates différentes parmi le top 12");
        me.r2 = { rank };
        await savePlayer(me);
        return send(res, 200, publicState(game, players, me.token));
      }

      case "admin": {
        if (String(b.code || "").trim().toUpperCase() !== ADMIN_CODE) return fail(res, 403, "BAD_CODE", "Code incorrect");
        const tok = me ? me.token : "";
        let extra = {};
        switch (b.op) {
          case "check": break;
          case "lock1": game.r1Locked = true; break;
          case "unlock1": game.r1Locked = false; break;
          case "lock2":
            if (!top12Full(game)) return fail(res, 400, "NO_TOP12", "Saisis d'abord le top 12");
            game.r2Locked = true; break;
          case "unlock2": game.r2Locked = false; break;
          case "top12": {
            if (!game.r1Locked) return fail(res, 400, "R1_OPEN", "Verrouille d'abord la manche 1");
            const t = Array.isArray(b.top12) ? b.top12.map(Number) : [];
            if (t.length > 12 || !t.every(isCand) || !distinct(t)) return fail(res, 400, "INVALID", "Top 12 invalide");
            game.top12 = t;
            game.final = game.final.map((x) => (x !== null && t.includes(x) ? x : null));
            break;
          }
          case "final": {
            if (!game.r2Locked) return fail(res, 400, "R2_OPEN", "Verrouille d'abord la manche 2");
            const f = Array.isArray(b.final) ? b.final.slice(0, 5).map((x) => (x === null || x === "" ? null : Number(x))) : [];
            while (f.length < 5) f.push(null);
            const set = f.filter((x) => x !== null);
            if (!set.every((x) => game.top12.includes(x)) || !distinct(set)) return fail(res, 400, "INVALID", "Classement invalide");
            game.final = f;
            break;
          }
          case "reveal": {
            const s = Number(b.step);
            if (!Number.isInteger(s) || s < -1 || s > 3) return fail(res, 400, "INVALID", "Étape invalide");
            if (s >= 0 && !finalComplete(game)) return fail(res, 400, "NO_FINAL", "Saisis d'abord le classement final");
            game.reveal = s;
            break;
          }
          case "delPlayer":
            await redis([["HDEL", PLAYERS, String(b.id)]]);
            return send(res, 200, publicState(game, players.filter((p) => p.id !== b.id), tok));
          case "claim": {
            const p = players.find((x) => x.id === b.id);
            if (!p) return fail(res, 404, "NO_PLAYER", "Joueur introuvable");
            return send(res, 200, Object.assign(publicState(game, players, p.token), { token: p.token }));
          }
          case "reset": {
            const g = defGame();
            if (b.keepPlayers) {
              players.forEach((p) => { p.r1 = { picks: [], miss: null }; p.r2 = { rank: [null, null, null, null, null] }; });
              const cmds = [["SET", GAME, JSON.stringify(g)]];
              if (players.length) cmds.push(["HSET", PLAYERS].concat(...players.map((p) => [p.id, JSON.stringify(p)])));
              await redis(cmds);
              return send(res, 200, publicState(g, players, tok));
            }
            await redis([["SET", GAME, JSON.stringify(g)], ["DEL", PLAYERS]]);
            return send(res, 200, publicState(g, [], ""));
          }
          default: return fail(res, 400, "OP", "Action inconnue");
        }
        if (b.op !== "check") await saveGame(game);
        return send(res, 200, Object.assign(publicState(game, players, tok), extra));
      }

      default:
        return fail(res, 400, "ACTION", "Action inconnue");
    }
  } catch (e) {
    return fail(res, 500, "SERVER", String((e && e.message) || e));
  }
};
