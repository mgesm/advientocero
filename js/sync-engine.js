/**
 * ADVIENTO CERO — MOTOR DE SINCRONIZACIÓN EN TIEMPO REAL (FIREBASE RTDB + FALLBACK LOCAL)
 */

window.SyncEngine = (() => {
  const BASE_LOCAL_KEY = "adviento_cero_state_v1";
  const BASE_DIRTY_KEY = "adviento_cero_dirty_v1";
  const SCHEMA_VERSION = 2;
  const storage = window.SafeStorage || {
    getItem(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    setItem(k, v) { try { localStorage.setItem(k, String(v)); return true; } catch (_) { return false; } },
    removeItem(k) { try { localStorage.removeItem(k); } catch (_) {} }
  };

  let state = createDefaultState();
  let dbRef = null;
  let roomRef = null;
  let connectedRef = null;
  let mode = "local"; // "firebase" | "local"
  let connected = false;
  let syncError = null;
  let initialSynced = false;
  let activeRole = "";
  let activeViewingDay = null;
  let activeRoomId = "";
  let connId = `c_${Math.random().toString(36).slice(2, 10)}`;
  let writeSeq = 0;
  let isFlushing = false;
  let pendingReset = false;
  let listeners = [];
  let networkListenersBound = false;

  function isAdminRoom() {
    return Boolean(window.DateGate && typeof window.DateGate.isAdminEnabled === "function" && window.DateGate.isAdminEnabled());
  }

  function getLocalKey() {
    return isAdminRoom() ? `${BASE_LOCAL_KEY}_test` : BASE_LOCAL_KEY;
  }

  function getDirtyKey() {
    return isAdminRoom() ? `${BASE_DIRTY_KEY}_test` : BASE_DIRTY_KEY;
  }

  function isDirty() {
    return storage.getItem(getDirtyKey()) === "1";
  }

  function setDirty(flag) {
    if (flag) storage.setItem(getDirtyKey(), "1");
    else storage.removeItem(getDirtyKey());
  }

  function createDefaultState() {
    return {
      schemaVersion: SCHEMA_VERSION,
      days: {},            // { "1": { miguelSolved, patriSolved, solved, discardId, conclusion, forensicTag, solvedAt } }
      discardedIds: [],    // ["s16", ...]
      discardedMap: {},    // { "s16": true }
      finalVerdictSolved: false,
      finalEpilogue: null,
      finalProposal: null, // { byRole, suspectId, reason, poison, method, proposedAt }
      sharedNotes: "",
      notesMeta: null,     // { updatedBy, updatedAt }
      fieldDispatch: {},   // { "1": { miguel: { text, at }, patri: { text, at } } }
      suspectNotes: {},    // { "s03": { miguel: { stance, note, at }, patri: { stance, note, at } } }
      chatMessages: {},    // { "m_...": { id, byRole, text, day, at } }
      hintsUnlocked: {},   // { "1": 0..4 }
      pinnedClues: [],     // ["day-1", "suspect-s03", ...]
      pinnedCluesUpdatedAt: 0,
      lastActivity: {},    // { miguel: { kind, label, day, suspectId, at }, patri: { ... } }
      presence: {}
    };
  }

  function recordRoleActivity(role, kind, label, extra = {}) {
    const rk = role || activeRole;
    if (rk !== "miguel" && rk !== "patri") return null;
    if (!state.lastActivity || typeof state.lastActivity !== "object") state.lastActivity = {};
    const entry = {
      kind: String(kind || "general"),
      label: String(label || "").trim(),
      day: extra.day ? Number(extra.day) : null,
      suspectId: extra.suspectId ? String(extra.suspectId) : null,
      at: Date.now()
    };
    state.lastActivity[rk] = entry;
    return { rk, entry };
  }

  function healDualLockDays(out) {
    if (!out.days || typeof out.days !== "object") return;
    const advDays = Array.isArray(window.ADVENT_DAYS) ? window.ADVENT_DAYS : [];
    const decFn = window.PuzzleEngine && typeof window.PuzzleEngine.decodePayload === "function"
      ? window.PuzzleEngine.decodePayload
      : null;

    Object.keys(out.days).forEach((k) => {
      const d = out.days[k];
      if (!d || typeof d !== "object") return;
      if (d.miguelSolved && d.patriSolved && !d.solved) {
        const dayObj = advDays.find((x) => String(x.day) === String(k));
        if (dayObj && decFn) {
          const decoded = decFn(dayObj.unlockPayload);
          if (decoded) {
            d.solved = true;
            d.discardId = decoded.discardId || null;
            d.forensicTag = decoded.forensicTag;
            d.conclusion = decoded.conclusion;
            d.solvedAt = d.solvedAt || Date.now();
          }
        }
      }
    });
  }

  function normalizeState(rawObj) {
    const safeRaw = rawObj && typeof rawObj === "object" && !Array.isArray(rawObj) ? rawObj : {};
    const out = Object.assign(createDefaultState(), safeRaw);
    out.schemaVersion = SCHEMA_VERSION;
    if (!out.days || typeof out.days !== "object" || Array.isArray(out.days)) out.days = {};
    if (!out.hintsUnlocked || typeof out.hintsUnlocked !== "object" || Array.isArray(out.hintsUnlocked)) out.hintsUnlocked = {};
    if (!out.presence || typeof out.presence !== "object" || Array.isArray(out.presence)) out.presence = {};
    if (!out.discardedMap || typeof out.discardedMap !== "object" || Array.isArray(out.discardedMap)) out.discardedMap = {};
    if (!out.fieldDispatch || typeof out.fieldDispatch !== "object" || Array.isArray(out.fieldDispatch)) out.fieldDispatch = {};
    if (!out.suspectNotes || typeof out.suspectNotes !== "object" || Array.isArray(out.suspectNotes)) out.suspectNotes = {};
    if (!out.chatMessages || typeof out.chatMessages !== "object" || Array.isArray(out.chatMessages)) out.chatMessages = {};
    if (!out.lastActivity || typeof out.lastActivity !== "object" || Array.isArray(out.lastActivity)) out.lastActivity = {};
    if (typeof out.sharedNotes !== "string") out.sharedNotes = "";

    const cleanChatEntries = Object.entries(out.chatMessages)
      .map(([k, v]) => {
        if (!v || typeof v !== "object") return null;
        const rk = v.byRole === "miguel" || v.byRole === "patri" ? v.byRole : "";
        const txt = String(v.text || "").trim().slice(0, 600);
        const at = Number(v.at) || 0;
        if (!rk || !txt || !at) return null;
        const id = String(v.id || k).replace(/[^a-zA-Z0-9_-]/g, "");
        if (!id) return null;
        const dNum = v.day ? Number(v.day) : null;
        return [id, { id, byRole: rk, text: txt, day: Number.isFinite(dNum) && dNum >= 1 && dNum <= 24 ? dNum : null, at }];
      })
      .filter(Boolean)
      .sort((a, b) => a[1].at - b[1].at)
      .slice(-150);
    out.chatMessages = Object.fromEntries(cleanChatEntries);

    healDualLockDays(out);

    const idSet = new Set();
    if (Array.isArray(out.discardedIds)) {
      out.discardedIds.forEach((id) => { if (id) idSet.add(id); });
    } else if (out.discardedIds && typeof out.discardedIds === "object") {
      Object.values(out.discardedIds).forEach((id) => { if (id) idSet.add(id); });
    }
    Object.keys(out.discardedMap).forEach((id) => {
      if (out.discardedMap[id]) idSet.add(id);
    });
    Object.values(out.days).forEach((d) => {
      if (d && d.solved && d.discardId) idSet.add(d.discardId);
    });

    out.discardedIds = Array.from(idSet);
    out.discardedIds.forEach((id) => { out.discardedMap[id] = true; });
    out.pinnedClues = Array.isArray(out.pinnedClues)
      ? Array.from(new Set(out.pinnedClues.map((x) => String(x || "").trim()).filter(Boolean)))
      : out.pinnedClues && typeof out.pinnedClues === "object"
        ? Array.from(new Set(Object.values(out.pinnedClues).map((x) => String(x || "").trim()).filter(Boolean)))
        : [];
    out.pinnedCluesUpdatedAt = Number(out.pinnedCluesUpdatedAt) || 0;
    return out;
  }

  function mergeMonotone(localSt, remoteSt) {
    const l = normalizeState(localSt);
    const r = normalizeState(remoteSt);
    const merged = normalizeState(r);

    const allDays = new Set([...Object.keys(l.days), ...Object.keys(r.days)]);
    allDays.forEach((k) => {
      const ld = l.days[k] || {};
      const rd = r.days[k] || {};
      const miguelSolved = Boolean(ld.miguelSolved || rd.miguelSolved);
      const patriSolved = Boolean(ld.patriSolved || rd.patriSolved);
      const solved = Boolean(ld.solved || rd.solved);
      merged.days[k] = Object.assign({}, rd, ld, {
        miguelSolved,
        patriSolved,
        solved,
        discardId: rd.discardId || ld.discardId || null,
        forensicTag: rd.forensicTag || ld.forensicTag || null,
        conclusion: rd.conclusion || ld.conclusion || null,
        solvedAt: rd.solvedAt || ld.solvedAt || null
      });
    });

    const allHintDays = new Set([...Object.keys(l.hintsUnlocked), ...Object.keys(r.hintsUnlocked)]);
    allHintDays.forEach((k) => {
      merged.hintsUnlocked[k] = Math.max(Number(l.hintsUnlocked[k]) || 0, Number(r.hintsUnlocked[k]) || 0);
    });

    const mergedIds = new Set([...l.discardedIds, ...r.discardedIds]);
    merged.discardedIds = Array.from(mergedIds);
    merged.discardedMap = {};
    merged.discardedIds.forEach((id) => { merged.discardedMap[id] = true; });
    const lPinAt = Number(l.pinnedCluesUpdatedAt || 0);
    const rPinAt = Number(r.pinnedCluesUpdatedAt || 0);
    if (lPinAt && (!rPinAt || lPinAt > rPinAt)) {
      merged.pinnedClues = (l.pinnedClues || []).slice();
      merged.pinnedCluesUpdatedAt = lPinAt;
    } else if (rPinAt && (!lPinAt || rPinAt >= lPinAt)) {
      merged.pinnedClues = (r.pinnedClues || []).slice();
      merged.pinnedCluesUpdatedAt = rPinAt;
    } else {
      merged.pinnedClues = Array.from(new Set([...(l.pinnedClues || []), ...(r.pinnedClues || [])]));
      merged.pinnedCluesUpdatedAt = Math.max(lPinAt, rPinAt);
    }

    merged.finalVerdictSolved = Boolean(l.finalVerdictSolved || r.finalVerdictSolved);
    merged.finalEpilogue = r.finalEpilogue || l.finalEpilogue || null;
    if (merged.finalVerdictSolved) {
      merged.finalProposal = null;
    } else if (l.finalProposal && r.finalProposal) {
      merged.finalProposal = Number(l.finalProposal.proposedAt || 0) > Number(r.finalProposal.proposedAt || 0)
        ? l.finalProposal
        : r.finalProposal;
    } else {
      merged.finalProposal = r.finalProposal || l.finalProposal || null;
    }

    const allDispDays = new Set([...Object.keys(l.fieldDispatch), ...Object.keys(r.fieldDispatch)]);
    allDispDays.forEach((k) => {
      const ld = l.fieldDispatch[k] || {};
      const rd = r.fieldDispatch[k] || {};
      const outD = {};
      ["miguel", "patri"].forEach((rk) => {
        const le = ld[rk];
        const re = rd[rk];
        if (le && re) outD[rk] = Number(le.at || 0) > Number(re.at || 0) ? le : re;
        else if (le || re) outD[rk] = re || le;
      });
      if (Object.keys(outD).length) merged.fieldDispatch[k] = outD;
    });

    const allNoteSids = new Set([...Object.keys(l.suspectNotes), ...Object.keys(r.suspectNotes)]);
    allNoteSids.forEach((sid) => {
      const ls = l.suspectNotes[sid] || {};
      const rs = r.suspectNotes[sid] || {};
      const outS = {};
      ["miguel", "patri"].forEach((rk) => {
        const le = ls[rk];
        const re = rs[rk];
        if (le && re) outS[rk] = Number(le.at || 0) > Number(re.at || 0) ? le : re;
        else if (le || re) outS[rk] = re || le;
      });
      if (Object.keys(outS).length) merged.suspectNotes[sid] = outS;
    });

    const mergedChat = Object.assign({}, r.chatMessages || {}, l.chatMessages || {});
    merged.chatMessages = mergedChat;

    ["miguel", "patri"].forEach((rk) => {
      const la = l.lastActivity?.[rk];
      const ra = r.lastActivity?.[rk];
      if (la && ra) merged.lastActivity[rk] = Number(la.at || 0) > Number(ra.at || 0) ? la : ra;
      else if (la || ra) merged.lastActivity[rk] = ra || la;
    });

    const lNotesAt = Number(l.notesMeta?.updatedAt || 0);
    const rNotesAt = Number(r.notesMeta?.updatedAt || 0);
    if (lNotesAt && (!rNotesAt || lNotesAt > rNotesAt)) {
      merged.sharedNotes = l.sharedNotes;
      merged.notesMeta = l.notesMeta;
    } else if (rNotesAt && (!lNotesAt || rNotesAt >= lNotesAt)) {
      if (!lNotesAt && l.sharedNotes && l.sharedNotes.trim()) {
        if (!r.sharedNotes || !r.sharedNotes.trim()) {
          merged.sharedNotes = l.sharedNotes;
          merged.notesMeta = { updatedBy: r.notesMeta?.updatedBy || activeRole || "", updatedAt: Math.max(rNotesAt + 1, Date.now()) };
        } else if (r.sharedNotes !== l.sharedNotes && !r.sharedNotes.includes(l.sharedNotes)) {
          merged.sharedNotes = `${r.sharedNotes}\n\n[Restaurado de copia]\n${l.sharedNotes}`;
          merged.notesMeta = { updatedBy: r.notesMeta?.updatedBy || activeRole || "", updatedAt: Math.max(rNotesAt + 1, Date.now()) };
        } else {
          merged.sharedNotes = r.sharedNotes;
          merged.notesMeta = r.notesMeta;
        }
      } else {
        merged.sharedNotes = r.sharedNotes;
        merged.notesMeta = r.notesMeta;
      }
    } else if (!r.sharedNotes && l.sharedNotes) {
      merged.sharedNotes = l.sharedNotes;
      merged.notesMeta = l.notesMeta || null;
    } else if (l.sharedNotes && r.sharedNotes && l.sharedNotes !== r.sharedNotes && !r.sharedNotes.includes(l.sharedNotes)) {
      merged.sharedNotes = `${r.sharedNotes}\n\n[Sincronizado offline]\n${l.sharedNotes}`;
    }

    return normalizeState(merged);
  }

  function loadLocal() {
    try {
      const raw = storage.getItem(getLocalKey());
      if (raw) {
        state = normalizeState(JSON.parse(raw));
      } else {
        state = createDefaultState();
      }
    } catch (_) {
      state = createDefaultState();
    }
  }

  function saveLocal() {
    try {
      storage.setItem(getLocalKey(), JSON.stringify(state));
    } catch (_) {}
  }

  function notify() {
    listeners.forEach((cb) => {
      try { cb(state, mode); } catch (_) {}
    });
  }

  function isFirebaseConfigured() {
    const cfg = window.ADVIENTO_FIREBASE_CONFIG;
    if (!cfg || !cfg.firebaseConfig) return false;
    const { apiKey, databaseURL } = cfg.firebaseConfig;
    if (!apiKey || !databaseURL) return false;
    if (apiKey.includes("TU_API_KEY") || databaseURL.includes("TU_PROYECTO")) return false;
    return typeof window.firebase !== "undefined" && typeof window.firebase.database === "function";
  }

  function handleWriteError(err) {
    if (!err) return;
    console.warn("Error Firebase sync:", err);
    syncError = err.code || err.message || "Error de sincronización";
    setDirty(true);
    notify();
  }

  function clearWriteOk(seq) {
    syncError = null;
    if (seq === writeSeq) {
      setDirty(false);
    }
  }

  function applyPresenceConnection() {
    if (mode !== "firebase" || !roomRef || !activeRole || !connected) return;
    const roleRef = roomRef.child(`presence/${activeRole}`);
    const myConnRef = roleRef.child(`connections/${connId}`);
    const ts = window.firebase?.database?.ServerValue?.TIMESTAMP || Date.now();
    myConnRef.set(true).then(() => {
      syncError = null;
    }).catch(handleWriteError);
    myConnRef.onDisconnect().remove().catch(() => {});
    roleRef.child("viewingDay").set(activeViewingDay || null).catch(() => {});
    roleRef.child("viewingDay").onDisconnect().remove().catch(() => {});
    roleRef.child("lastSeen").set(ts).catch(() => {});
    roleRef.child("lastSeen").onDisconnect().set(ts).catch(() => {});
  }

  function buildDeltaPatch(merged) {
    const patch = {};
    Object.keys(merged.days).forEach((k) => {
      const d = merged.days[k];
      if (!d || typeof d !== "object") return;
      if (d.miguelSolved) patch[`days/${k}/miguelSolved`] = true;
      if (d.patriSolved) patch[`days/${k}/patriSolved`] = true;
      if (d.solved) {
        patch[`days/${k}/solved`] = true;
        if (d.discardId) patch[`days/${k}/discardId`] = d.discardId;
        if (d.forensicTag) patch[`days/${k}/forensicTag`] = d.forensicTag;
        if (d.conclusion) patch[`days/${k}/conclusion`] = d.conclusion;
        if (d.solvedAt) patch[`days/${k}/solvedAt`] = d.solvedAt;
      }
    });
    Object.keys(merged.hintsUnlocked).forEach((k) => {
      patch[`hintsUnlocked/${k}`] = merged.hintsUnlocked[k];
    });
    merged.discardedIds.forEach((id) => {
      patch[`discardedMap/${id}`] = true;
    });
    if (merged.finalVerdictSolved) {
      patch.finalVerdictSolved = true;
      patch.finalEpilogue = merged.finalEpilogue;
      patch.finalProposal = null;
    } else if (merged.finalProposal) {
      patch.finalProposal = merged.finalProposal;
    }
    Object.keys(merged.fieldDispatch || {}).forEach((k) => {
      const fd = merged.fieldDispatch[k] || {};
      ["miguel", "patri"].forEach((rk) => {
        if (fd[rk]) patch[`fieldDispatch/${k}/${rk}`] = fd[rk];
      });
    });
    Object.keys(merged.suspectNotes || {}).forEach((sid) => {
      const sn = merged.suspectNotes[sid] || {};
      ["miguel", "patri"].forEach((rk) => {
        if (sn[rk]) patch[`suspectNotes/${sid}/${rk}`] = sn[rk];
      });
    });
    Object.keys(merged.chatMessages || {}).forEach((mid) => {
      const msg = merged.chatMessages[mid];
      if (msg && msg.text) patch[`chatMessages/${mid}`] = msg;
    });
    if (merged.sharedNotes || merged.notesMeta) {
      patch.sharedNotes = typeof merged.sharedNotes === "string" ? merged.sharedNotes : "";
      if (merged.notesMeta) patch.notesMeta = merged.notesMeta;
    }
    if (Array.isArray(merged.pinnedClues) && merged.pinnedClues.length) {
      patch.pinnedClues = merged.pinnedClues;
      if (merged.pinnedCluesUpdatedAt) patch.pinnedCluesUpdatedAt = merged.pinnedCluesUpdatedAt;
    } else if (merged.pinnedCluesUpdatedAt) {
      patch.pinnedClues = null;
      patch.pinnedCluesUpdatedAt = merged.pinnedCluesUpdatedAt;
    }
    ["miguel", "patri"].forEach((rk) => {
      if (merged.lastActivity?.[rk]) patch[`lastActivity/${rk}`] = merged.lastActivity[rk];
    });
    return patch;
  }

  function cleanupListeners() {
    if (roomRef && activeRole && mode === "firebase") {
      try {
        const roleRef = roomRef.child(`presence/${activeRole}`);
        roleRef.child(`connections/${connId}`).onDisconnect().cancel().catch(() => {});
        roleRef.child("viewingDay").onDisconnect().cancel().catch(() => {});
        roleRef.child("lastSeen").onDisconnect().cancel().catch(() => {});
        roleRef.child(`connections/${connId}`).remove().catch(() => {});
        roleRef.child("viewingDay").remove().catch(() => {});
      } catch (_) {}
    }
    try { roomRef?.off(); } catch (_) {}
    try { connectedRef?.off(); } catch (_) {}
  }

  function init() {
    loadLocal();
    cleanupListeners();
    initialSynced = false;
    connected = false;

    if (!networkListenersBound) {
      networkListenersBound = true;
      window.addEventListener("online", () => {
        if (mode === "local" && isFirebaseConfigured()) {
          init();
        } else if (mode === "firebase" && dbRef) {
          try { dbRef.goOnline(); } catch (_) {}
          notify();
        }
      });
      window.addEventListener("offline", () => {
        connected = false;
        notify();
      });
    }

    if (isFirebaseConfigured()) {
      try {
        const cfg = window.ADVIENTO_FIREBASE_CONFIG;
        if (!window.firebase.apps.length) {
          window.firebase.initializeApp(cfg.firebaseConfig);
        }
        dbRef = window.firebase.database();
        const baseRoomId = cfg.roomId || "miguel-patri-ventisquero-2026";
        activeRoomId = isAdminRoom() ? `${baseRoomId}-test` : baseRoomId;
        roomRef = dbRef.ref(`rooms/${activeRoomId}`);
        mode = "firebase";
        syncError = null;

        connectedRef = dbRef.ref(".info/connected");
        connectedRef.on("value", (snap) => {
          connected = Boolean(snap.val());
          if (connected) {
            syncError = null;
            applyPresenceConnection();
          }
          notify();
        });

        roomRef.on("value", (snap) => {
          if (pendingReset) return;
          const remote = snap.val();
          initialSynced = true;
          if (remote && typeof remote === "object") {
            if (isDirty()) {
              const merged = mergeMonotone(state, remote);
              state = merged;
              saveLocal();
              if (!isFlushing) {
                const seq = ++writeSeq;
                const patch = buildDeltaPatch(merged);
                if (Object.keys(patch).length > 0) {
                  isFlushing = true;
                  roomRef.update(patch)
                    .then(() => clearWriteOk(seq))
                    .catch(handleWriteError)
                    .finally(() => { isFlushing = false; });
                } else {
                  clearWriteOk(seq);
                }
              }
            } else {
              state = mergeMonotone(state, remote);
              saveLocal();
            }
            notify();
          } else {
            const initData = normalizeState(state);
            if (!isFlushing) {
              const seq = ++writeSeq;
              const patch = buildDeltaPatch(initData);
              if (Object.keys(patch).length > 0) {
                isFlushing = true;
                roomRef.update(patch)
                  .then(() => clearWriteOk(seq))
                  .catch(handleWriteError)
                  .finally(() => { isFlushing = false; });
              } else {
                clearWriteOk(seq);
              }
            }
            notify();
          }
        }, (err) => {
          handleWriteError(err);
        });
      } catch (err) {
        console.warn("Fallback a modo local:", err);
        mode = "local";
      }
    } else {
      mode = "local";
    }
    notify();
  }

  function solveDayPart(dayNum, role, dayMode, decoded) {
    const key = String(dayNum);
    if (!state.days[key]) state.days[key] = {};

    if (dayMode === "dual-lock") {
      if (role === "miguel") state.days[key].miguelSolved = true;
      else state.days[key].patriSolved = true;

      if (state.days[key].miguelSolved && state.days[key].patriSolved && decoded) {
        state.days[key].solved = true;
        state.days[key].discardId = decoded.discardId || null;
        state.days[key].forensicTag = decoded.forensicTag;
        state.days[key].conclusion = decoded.conclusion;
        state.days[key].solvedAt = Date.now();
        if (decoded.discardId) {
          if (!state.discardedIds.includes(decoded.discardId)) state.discardedIds.push(decoded.discardId);
          state.discardedMap[decoded.discardId] = true;
        }
      }
    } else if (decoded) {
      state.days[key].solved = true;
      state.days[key].discardId = decoded.discardId || null;
      state.days[key].forensicTag = decoded.forensicTag;
      state.days[key].conclusion = decoded.conclusion;
      state.days[key].solvedAt = Date.now();
      if (decoded.discardId) {
        if (!state.discardedIds.includes(decoded.discardId)) state.discardedIds.push(decoded.discardId);
        state.discardedMap[decoded.discardId] = true;
      }
    }

    const numStr = String(dayNum).padStart(2, "0");
    const act = recordRoleActivity(
      role,
      "day",
      state.days[key].solved ? `Completó el Día ${numStr}` : `Validó su parte del Día ${numStr}`,
      { day: dayNum }
    );

    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;

    if (mode === "firebase" && roomRef) {
      if (dayMode === "dual-lock") {
        roomRef.child(`days/${key}`).transaction((cur) => {
          const next = Object.assign({}, cur || {});
          if (role === "miguel") next.miguelSolved = true;
          else next.patriSolved = true;
          if (next.miguelSolved && next.patriSolved && decoded) {
            next.solved = true;
            next.discardId = decoded.discardId || null;
            next.forensicTag = decoded.forensicTag;
            next.conclusion = decoded.conclusion;
            next.solvedAt = next.solvedAt || Date.now();
          }
          return next;
        }, (err, committed, snap) => {
          if (err) {
            handleWriteError(err);
            return;
          }
          if (committed && snap) {
            const val = snap.val();
            const postPatch = {};
            if (val && val.solved && val.discardId) postPatch[`discardedMap/${val.discardId}`] = true;
            if (act) {
              postPatch[`lastActivity/${act.rk}`] = Object.assign({}, act.entry, {
                label: val && val.solved ? `Completó el Día ${numStr}` : `Validó su parte del Día ${numStr}`
              });
            }
            if (Object.keys(postPatch).length > 0) {
              roomRef.update(postPatch)
                .then(() => clearWriteOk(seq))
                .catch(handleWriteError);
            } else {
              clearWriteOk(seq);
            }
          }
        });
      } else if (decoded) {
        const patch = {};
        patch[`days/${key}`] = state.days[key];
        if (decoded.discardId) patch[`discardedMap/${decoded.discardId}`] = true;
        if (act) patch[`lastActivity/${act.rk}`] = act.entry;
        roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
      }
    }
    notify();
  }

  function unlockHint(dayNum, byRole) {
    const key = String(dayNum);
    const cur = Number(state.hintsUnlocked[key]) || 0;
    if (cur >= 4) return;
    state.hintsUnlocked[key] = cur + 1;
    const act = recordRoleActivity(byRole || activeRole, "day", `Consultó pista ${cur + 1} en el Día ${String(dayNum).padStart(2, "0")}`, { day: dayNum });
    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;

    if (mode === "firebase" && roomRef) {
      roomRef.child(`hintsUnlocked/${key}`).transaction((remoteCur) => {
        return Math.min(4, (Number(remoteCur) || 0) + 1);
      }, (err) => {
        if (err) handleWriteError(err);
        else if (act) {
          roomRef.child(`lastActivity/${act.rk}`).set(act.entry)
            .then(() => clearWriteOk(seq))
            .catch(handleWriteError);
        } else {
          clearWriteOk(seq);
        }
      });
    }
    notify();
  }

  function saveNotes(text, byRole) {
    const rk = byRole || activeRole || "";
    state.sharedNotes = text;
    state.notesMeta = { updatedBy: rk, updatedAt: Date.now() };
    const act = recordRoleActivity(rk, "notes", "Actualizó la Libreta Compartida");
    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;
    if (mode === "firebase" && roomRef) {
      const patch = {
        sharedNotes: text,
        notesMeta: state.notesMeta
      };
      if (act) patch[`lastActivity/${act.rk}`] = act.entry;
      roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
    }
    notify();
  }

  function sendFieldDispatch(dayNum, role, text) {
    const key = String(dayNum);
    if (!state.fieldDispatch[key]) state.fieldDispatch[key] = {};
    const entry = { text: String(text || "").trim(), at: Date.now() };
    state.fieldDispatch[key][role] = entry;
    const act = recordRoleActivity(role, "day", `Envió un dato en el Día ${String(dayNum).padStart(2, "0")}`, { day: dayNum });
    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;
    if (mode === "firebase" && roomRef) {
      const patch = {};
      patch[`fieldDispatch/${key}/${role}`] = entry;
      if (act) patch[`lastActivity/${act.rk}`] = act.entry;
      roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
    }
    notify();
  }

  function sendChatMessage(role, text, dayNum = null) {
    const rk = role === "miguel" || role === "patri" ? role : activeRole;
    const clean = String(text || "").trim().slice(0, 600);
    if ((rk !== "miguel" && rk !== "patri") || !clean) return null;
    if (!state.chatMessages || typeof state.chatMessages !== "object") state.chatMessages = {};
    const now = Date.now();
    const id = `m_${now}_${Math.random().toString(36).slice(2, 7)}`;
    const dNum = dayNum ? Number(dayNum) : null;
    const validDay = Number.isFinite(dNum) && dNum >= 1 && dNum <= 24 ? dNum : null;
    const entry = { id, byRole: rk, text: clean, day: validDay, at: now };
    state.chatMessages[id] = entry;
    const keys = Object.keys(state.chatMessages);
    if (keys.length > 150) {
      const sorted = Object.entries(state.chatMessages).sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0)).slice(-150);
      state.chatMessages = Object.fromEntries(sorted);
    }
    const actLabel = validDay
      ? `Escribió en el chat (Día ${String(validDay).padStart(2, "0")})`
      : "Envió un mensaje en el chat";
    const act = recordRoleActivity(rk, "chat", actLabel, { day: validDay });
    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;
    if (mode === "firebase" && roomRef) {
      const patch = {};
      patch[`chatMessages/${id}`] = entry;
      if (act) patch[`lastActivity/${act.rk}`] = act.entry;
      roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
    }
    notify();
    return entry;
  }

  function saveSuspectNote(suspectId, role, stance, note) {
    if (!state.suspectNotes[suspectId]) state.suspectNotes[suspectId] = {};
    const cleanNote = String(note || "").trim();
    const cleanStance = stance || "duda";
    const entry = { stance: cleanStance, note: cleanNote, at: Date.now() };
    state.suspectNotes[suspectId][role] = entry;
    const sp = Array.isArray(window.SUSPECTS_DATA) ? window.SUSPECTS_DATA.find((x) => x.id === suspectId) : null;
    const spTag = sp ? `Ficha #${sp.num}` : "una ficha";
    const stanceTxt = cleanStance === "sospecha" ? "Sospecha" : cleanStance === "inocente" ? "Inocente" : "Duda";
    const actLabel = cleanNote ? `Anotó en ${spTag}` : `Valoró ${spTag} (${stanceTxt})`;
    const act = recordRoleActivity(role, "suspect", actLabel, { suspectId });
    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;
    if (mode === "firebase" && roomRef) {
      const patch = {};
      patch[`suspectNotes/${suspectId}/${role}`] = entry;
      if (act) patch[`lastActivity/${act.rk}`] = act.entry;
      roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
    }
    notify();
  }

  function setFinalProposal(proposal) {
    state.finalProposal = proposal;
    const act = recordRoleActivity(proposal?.byRole || activeRole, "day", "Envió propuesta de acusación del Careo", { day: 24 });
    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;
    if (mode === "firebase" && roomRef) {
      const patch = { finalProposal: proposal };
      if (act) patch[`lastActivity/${act.rk}`] = act.entry;
      roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
    }
    notify();
  }

  function solveFinalVerdict(epilogue, innocentIdsToDiscard = [], byRole) {
    state.finalVerdictSolved = true;
    state.finalEpilogue = epilogue || null;
    state.finalProposal = null;
    (innocentIdsToDiscard || []).forEach((id) => {
      if (id && !state.discardedIds.includes(id)) state.discardedIds.push(id);
      if (id) state.discardedMap[id] = true;
    });
    const act = recordRoleActivity(byRole || activeRole, "day", "Cerró el Careo Final de Nochebuena", { day: 24 });
    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;

    if (mode === "firebase" && roomRef) {
      const patch = {
        finalVerdictSolved: true,
        finalEpilogue: state.finalEpilogue,
        finalProposal: null
      };
      (innocentIdsToDiscard || []).forEach((id) => {
        if (id) patch[`discardedMap/${id}`] = true;
      });
      if (act) patch[`lastActivity/${act.rk}`] = act.entry;
      roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
    }
    notify();
  }

  function pushUpdate(updaterFn) {
    updaterFn(state);
    state = normalizeState(state);
    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;
    if (mode === "firebase" && roomRef) {
      const patch = buildDeltaPatch(state);
      if (Object.keys(patch).length > 0) {
        roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
      } else {
        clearWriteOk(seq);
      }
    }
    notify();
  }

  function markPresence(role) {
    if (!role) return;
    if (activeRole && activeRole !== role && mode === "firebase" && roomRef) {
      roomRef.child(`presence/${activeRole}/connections/${connId}`).remove().catch(() => {});
    }
    activeRole = role;
    applyPresenceConnection();
  }

  function setViewingDay(dayNum) {
    activeViewingDay = dayNum || null;
    if (mode !== "firebase" || !roomRef || !activeRole || !connected) return;
    roomRef.child(`presence/${activeRole}/viewingDay`).set(activeViewingDay).catch(() => {});
  }

  function isRoleOnline(role) {
    const p = state.presence?.[role];
    if (!p || !p.connections || typeof p.connections !== "object") return false;
    return Object.keys(p.connections).length > 0;
  }

  function togglePinnedClue(clueId, byRole) {
    const clean = String(clueId || "").trim();
    if (!clean) return [];
    const cur = Array.isArray(state.pinnedClues) ? state.pinnedClues.slice() : [];
    const idx = cur.indexOf(clean);
    const added = idx < 0;
    if (idx >= 0) cur.splice(idx, 1);
    else cur.push(clean);
    state.pinnedClues = cur;
    state.pinnedCluesUpdatedAt = Date.now();
    let act = null;
    if (added) {
      if (clean.startsWith("day-")) {
        const dNum = Number(clean.replace("day-", ""));
        act = recordRoleActivity(byRole || activeRole, "day", `Fijó la conclusión del Día ${String(dNum).padStart(2, "0")}`, { day: dNum });
      } else if (clean.startsWith("suspect-")) {
        const sid = clean.replace("suspect-", "");
        const sp = Array.isArray(window.SUSPECTS_DATA) ? window.SUSPECTS_DATA.find((x) => x.id === sid) : null;
        act = recordRoleActivity(byRole || activeRole, "suspect", `Fijó ${sp ? `Ficha #${sp.num}` : "una ficha"} en el Careo`, { suspectId: sid });
      }
    }
    saveLocal();
    setDirty(true);
    const seq = ++writeSeq;
    if (mode === "firebase" && roomRef) {
      const patch = {
        pinnedClues: cur.length ? cur : null,
        pinnedCluesUpdatedAt: state.pinnedCluesUpdatedAt
      };
      if (act) patch[`lastActivity/${act.rk}`] = act.entry;
      roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
    }
    notify();
    return cur;
  }

  function sanitizePlainObject(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out = {};
    Object.keys(obj).forEach((k) => {
      if (k === "__proto__" || k === "constructor" || k === "prototype") return;
      const v = obj[k];
      if (Array.isArray(v)) {
        out[k] = v.map((item) => (item && typeof item === "object" && !Array.isArray(item)) ? sanitizePlainObject(item) : item);
      } else if (v && typeof v === "object") {
        out[k] = sanitizePlainObject(v);
      } else {
        out[k] = v;
      }
    });
    return out;
  }

  function importBackupState(rawState) {
    if (!rawState || typeof rawState !== "object" || Array.isArray(rawState)) {
      throw new Error("Formato de estado inválido.");
    }
    const clean = sanitizePlainObject(rawState);
    if (!clean.days || typeof clean.days !== "object" || Array.isArray(clean.days)) {
      throw new Error("El archivo no contiene datos válidos de los días.");
    }
    if (Array.isArray(clean.pinnedClues) && clean.pinnedClues.length && !clean.pinnedCluesUpdatedAt) {
      clean.pinnedClues = Array.from(new Set([...(state.pinnedClues || []), ...clean.pinnedClues]));
      clean.pinnedCluesUpdatedAt = Math.max(Date.now(), Number(state.pinnedCluesUpdatedAt || 0) + 1);
    }
    state = mergeMonotone(clean, state);
    saveLocal();
    setDirty(true);
    if (mode === "firebase" && roomRef) {
      const seq = ++writeSeq;
      const patch = buildDeltaPatch(state);
      if (Object.keys(patch).length > 0) {
        roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
      } else {
        clearWriteOk(seq);
      }
    }
    notify();
    return state;
  }

  function forceSyncNow() {
    if (mode === "local") {
      init();
      return;
    }
    if (mode === "firebase" && roomRef) {
      try { dbRef?.goOnline(); } catch (_) {}
      const seq = ++writeSeq;
      const patch = buildDeltaPatch(state);
      if (Object.keys(patch).length > 0) {
        roomRef.update(patch).then(() => clearWriteOk(seq)).catch(handleWriteError);
      } else {
        roomRef.once("value").then((snap) => {
          const remote = snap.val();
          if (remote && typeof remote === "object") {
            state = mergeMonotone(state, remote);
            saveLocal();
          }
          clearWriteOk(seq);
          notify();
        }).catch(handleWriteError);
      }
    }
  }

  function resetAll(forceConfirm = false) {
    if (!isAdminRoom() && forceConfirm !== true) {
      console.warn("Reset bloqueado fuera del Modo Test.");
      return false;
    }
    state = createDefaultState();
    saveLocal();
    if (mode === "firebase" && roomRef) {
      pendingReset = true;
      setDirty(true);
      const seq = ++writeSeq;
      roomRef.set(state).then(() => {
        pendingReset = false;
        clearWriteOk(seq);
        if (activeRole) applyPresenceConnection();
      }).catch((err) => {
        pendingReset = false;
        handleWriteError(err);
      });
    } else {
      setDirty(false);
    }
    notify();
    return true;
  }

  function forceReconnect() {
    init();
    if (activeRole) markPresence(activeRole);
  }

  function subscribe(cb) {
    listeners.push(cb);
    cb(state, mode);
  }

  function getState() {
    return state;
  }

  function getMode() {
    return mode;
  }

  function getStatus() {
    return {
      mode,
      connected,
      syncError,
      initialSynced,
      isAdminRoom: isAdminRoom(),
      roomId: activeRoomId,
      dirty: isDirty()
    };
  }

  return {
    init,
    subscribe,
    pushUpdate,
    solveDayPart,
    unlockHint,
    saveNotes,
    sendFieldDispatch,
    sendChatMessage,
    saveSuspectNote,
    togglePinnedClue,
    importBackupState,
    forceSyncNow,
    setFinalProposal,
    solveFinalVerdict,
    markPresence,
    setViewingDay,
    isRoleOnline,
    resetAll,
    forceReconnect,
    getState,
    getMode,
    getStatus
  };
})();
