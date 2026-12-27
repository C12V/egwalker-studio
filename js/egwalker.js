(function (global) {
  "use strict";

  const NOT_YET_INSERTED = 0;
  const PRESENT = 1;
  const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
  const MAX_EVENTS = 5000;
  const MAX_TRACE_ENTRIES = 600;
  const BYTES_PER_CRDT_NODE = 48;

  function compareEvents(a, b) {
    if (a.lamport !== b.lamport) {
      return a.lamport - b.lamport;
    }
    if (a.agent !== b.agent) {
      return a.agent < b.agent ? -1 : 1;
    }
    return a.seq - b.seq;
  }

  // Higher Lamport sorts first so reverse typing at the same origin preserves intent.
  function compareItemPriority(a, b) {
    if (a.lamport !== b.lamport) {
      return a.lamport > b.lamport ? 1 : -1;
    }
    if (a.agent !== b.agent) {
      return a.agent < b.agent ? 1 : -1;
    }
    if (a.seq !== b.seq) {
      return a.seq < b.seq ? 1 : -1;
    }
    return 0;
  }

  function makeEventId(agent, seq) {
    return agent + ":" + seq;
  }

  function cloneEvent(ev) {
    return {
      id: ev.id,
      agent: ev.agent,
      seq: ev.seq,
      lamport: ev.lamport,
      parents: ev.parents.slice(),
      op: ev.op.type === "ins"
        ? { type: "ins", pos: ev.op.pos, ch: ev.op.ch }
        : { type: "del", pos: ev.op.pos }
    };
  }

  function computeFrontier(eventMap) {
    const heads = new Set(eventMap.keys());
    eventMap.forEach((ev) => {
      for (let i = 0; i < ev.parents.length; i += 1) {
        heads.delete(ev.parents[i]);
      }
    });
    return Array.from(heads).sort();
  }

  function collectAncestors(startIds, eventMap) {
    const visited = new Set();
    const stack = startIds.slice();
    while (stack.length > 0) {
      const id = stack.pop();
      if (visited.has(id)) {
        continue;
      }
      const ev = eventMap.get(id);
      if (!ev) {
        continue;
      }
      visited.add(id);
      for (let i = 0; i < ev.parents.length; i += 1) {
        const pid = ev.parents[i];
        if (!visited.has(pid)) {
          stack.push(pid);
        }
      }
    }
    return visited;
  }

  function topoSortEvents(eventMap) {
    const list = Array.from(eventMap.values());
    list.sort(compareEvents);
    return list;
  }

  function isLinearFastForward(frontier, incomingParents) {
    if (frontier.length !== incomingParents.length) {
      return false;
    }
    for (let i = 0; i < frontier.length; i += 1) {
      if (frontier[i] !== incomingParents[i]) {
        return false;
      }
    }
    return true;
  }

  function findItemByPreparePos(items, pos) {
    let seen = 0;
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].prepareState === PRESENT) {
        if (seen === pos) {
          return { index: i, item: items[i] };
        }
        seen += 1;
      }
    }
    return null;
  }

  function countEffectVisibleBefore(items, limitIndex) {
    let count = 0;
    for (let i = 0; i < limitIndex; i += 1) {
      if (items[i].effectState === 1) {
        count += 1;
      }
    }
    return count;
  }

  function walkEventGraph(eventMap, options) {
    const recordTrace = !options || options.recordTrace !== false;
    const sorted = topoSortEvents(eventMap);
    const items = [];
    const itemById = new Map();
    const targetByDelEvent = new Map();
    const docChars = [];
    const currentVp = new Set();
    const trace = [];
    let appliedCount = 0;
    let retreatCount = 0;
    let advanceCount = 0;
    let idempotentDeletes = 0;
    let totalIns = 0;
    let totalDel = 0;
    let maxVpDelta = 0;

    function pushTrace(entry) {
      if (recordTrace && trace.length < MAX_TRACE_ENTRIES) {
        trace.push(entry);
      }
    }

    function snapshotVp() {
      const arr = Array.from(currentVp);
      arr.sort();
      return arr;
    }

    function retreat(ev) {
      retreatCount += 1;
      if (ev.op.type === "ins") {
        const item = itemById.get(ev.id);
        if (item) {
          item.prepareState = NOT_YET_INSERTED;
        }
      } else {
        const targetId = targetByDelEvent.get(ev.id);
        if (targetId !== undefined) {
          const target = itemById.get(targetId);
          if (target && target.prepareState > PRESENT) {
            target.prepareState -= 1;
          }
        }
      }
      currentVp.delete(ev.id);
      pushTrace({
        phase: "retreat",
        eventId: ev.id,
        agent: ev.agent,
        opType: ev.op.type,
        detail: ev.op.type === "ins"
          ? "oculta '" + formatChar(ev.op.ch) + "' em Vp"
          : "desfaz tombstone em Vp",
        vpSize: currentVp.size,
        veSize: appliedCount,
        vp: recordTrace && trace.length < 180 ? snapshotVp() : [],
        doc: recordTrace && trace.length < 180 ? docChars.join("") : ""
      });
    }

    function advance(ev) {
      advanceCount += 1;
      if (ev.op.type === "ins") {
        const item = itemById.get(ev.id);
        if (item) {
          item.prepareState = PRESENT;
        }
      } else {
        const targetId = targetByDelEvent.get(ev.id);
        if (targetId !== undefined) {
          const target = itemById.get(targetId);
          if (target && target.prepareState >= PRESENT) {
            target.prepareState += 1;
          }
        }
      }
      currentVp.add(ev.id);
      pushTrace({
        phase: "advance",
        eventId: ev.id,
        agent: ev.agent,
        opType: ev.op.type,
        detail: ev.op.type === "ins"
          ? "reativa '" + formatChar(ev.op.ch) + "' em Vp"
          : "reaplica tombstone em Vp",
        vpSize: currentVp.size,
        veSize: appliedCount,
        vp: recordTrace && trace.length < 180 ? snapshotVp() : [],
        doc: recordTrace && trace.length < 180 ? docChars.join("") : ""
      });
    }

    function apply(ev) {
      appliedCount += 1;
      if (ev.op.type === "ins") {
        totalIns += 1;
        const leftRef = ev.op.pos > 0 ? findItemByPreparePos(items, ev.op.pos - 1) : null;
        const rightRef = findItemByPreparePos(items, ev.op.pos);
        const originLeftId = leftRef ? leftRef.item.id : null;
        const originRightId = rightRef ? rightRef.item.id : null;
        const leftIdx = leftRef ? leftRef.index : -1;

        const newItem = {
          id: ev.id,
          agent: ev.agent,
          seq: ev.seq,
          lamport: ev.lamport,
          ch: ev.op.ch,
          originLeft: originLeftId,
          originRight: originRightId,
          prepareState: PRESENT,
          effectState: 1
        };

        // Preserve RGA subtree contiguity so convergence holds for every merge order.
        let insertIdx = leftIdx + 1;
        while (insertIdx < items.length) {
          const other = items[insertIdx];
          const otherLeftIdx = other.originLeft === null
            ? -1
            : items.findIndex((it) => it.id === other.originLeft);
          if (otherLeftIdx < leftIdx) {
            break;
          }
          if (otherLeftIdx === leftIdx && compareItemPriority(other, newItem) < 0) {
            break;
          }
          insertIdx += 1;
        }

        const effectPos = countEffectVisibleBefore(items, insertIdx);
        items.splice(insertIdx, 0, newItem);
        itemById.set(newItem.id, newItem);
        docChars.splice(effectPos, 0, newItem.ch);
        currentVp.add(ev.id);

        pushTrace({
          phase: "apply",
          eventId: ev.id,
          agent: ev.agent,
          opType: "ins",
          preparePos: ev.op.pos,
          effectPos: effectPos,
          originLeft: originLeftId || "START",
          originRight: originRightId || "END",
          detail: "ins '" + formatChar(ev.op.ch) + "' Vp[" + ev.op.pos + "] -> Ve[" + effectPos + "]",
          vpSize: currentVp.size,
          veSize: appliedCount,
          vp: recordTrace && trace.length < 180 ? snapshotVp() : [],
          doc: recordTrace && trace.length < 180 ? docChars.join("") : ""
        });
      } else {
        totalDel += 1;
        const targetRef = findItemByPreparePos(items, ev.op.pos);
        if (!targetRef) {
          currentVp.add(ev.id);
          pushTrace({
            phase: "apply",
            eventId: ev.id,
            agent: ev.agent,
            opType: "del",
            preparePos: ev.op.pos,
            effectPos: -1,
            detail: "del ignorado (alvo ausente em Vp)",
            vpSize: currentVp.size,
            veSize: appliedCount,
            vp: recordTrace && trace.length < 180 ? snapshotVp() : [],
            doc: recordTrace && trace.length < 180 ? docChars.join("") : ""
          });
          return;
        }
        const target = targetRef.item;
        const effectPos = countEffectVisibleBefore(items, targetRef.index);
        targetByDelEvent.set(ev.id, target.id);
        target.prepareState += 1;
        let detail = "";
        if (target.effectState === 1) {
          target.effectState = 0;
          docChars.splice(effectPos, 1);
          detail = "del '" + formatChar(target.ch) + "' Vp[" + ev.op.pos + "] -> Ve[" + effectPos + "]";
        } else {
          idempotentDeletes += 1;
          detail = "del idempotente '" + formatChar(target.ch) + "' (ja removido)";
        }
        currentVp.add(ev.id);
        pushTrace({
          phase: "apply",
          eventId: ev.id,
          agent: ev.agent,
          opType: "del",
          preparePos: ev.op.pos,
          effectPos: effectPos,
          detail: detail,
          vpSize: currentVp.size,
          veSize: appliedCount,
          vp: recordTrace && trace.length < 180 ? snapshotVp() : [],
          doc: recordTrace && trace.length < 180 ? docChars.join("") : ""
        });
      }
    }

    for (let i = 0; i < sorted.length; i += 1) {
      const ev = sorted[i];
      const targetVp = collectAncestors(ev.parents, eventMap);
      const toRetreat = [];
      currentVp.forEach((id) => {
        if (!targetVp.has(id)) {
          toRetreat.push(eventMap.get(id));
        }
      });
      toRetreat.sort((a, b) => compareEvents(b, a));

      const toAdvance = [];
      targetVp.forEach((id) => {
        if (!currentVp.has(id)) {
          toAdvance.push(eventMap.get(id));
        }
      });
      toAdvance.sort(compareEvents);

      const delta = toRetreat.length + toAdvance.length;
      if (delta > maxVpDelta) {
        maxVpDelta = delta;
      }

      for (let r = 0; r < toRetreat.length; r += 1) {
        retreat(toRetreat[r]);
      }
      for (let a = 0; a < toAdvance.length; a += 1) {
        advance(toAdvance[a]);
      }
      apply(ev);
    }

    const doc = docChars.join("");
    const peakTempItems = items.length;
    const frontier = computeFrontier(eventMap);

    return {
      doc: doc,
      frontier: frontier,
      trace: trace,
      traceTruncated: recordTrace && trace.length >= MAX_TRACE_ENTRIES,
      stats: {
        events: sorted.length,
        totalIns: totalIns,
        totalDel: totalDel,
        retreats: retreatCount,
        advances: advanceCount,
        applies: appliedCount,
        idempotentDeletes: idempotentDeletes,
        maxVpDelta: maxVpDelta,
        peakTempItems: peakTempItems,
        steadyDocBytes: doc.length,
        tombstonesAvoided: Math.max(0, totalIns - doc.length),
        traditionalCrdtBytes: totalIns * BYTES_PER_CRDT_NODE,
        tempMergeBytes: peakTempItems * BYTES_PER_CRDT_NODE
      }
    };
  }

  function formatChar(ch) {
    if (ch === "\n") {
      return "\\n";
    }
    if (ch === "\t") {
      return "\\t";
    }
    if (ch === " ") {
      return "␣";
    }
    return ch;
  }

  class EgWalkerReplica {
    constructor(agent) {
      this.agent = agent;
      this.seq = 0;
      this.lamport = 0;
      this.events = new Map();
      this.frontier = [];
      this.doc = "";
      this.online = true;
      this.lastMergeTrace = [];
      this.lastMergeStats = null;
    }

    reset() {
      this.seq = 0;
      this.lamport = 0;
      this.events.clear();
      this.frontier = [];
      this.doc = "";
      this.lastMergeTrace = [];
      this.lastMergeStats = null;
    }

    nextLamport(parents) {
      let maxL = this.lamport;
      for (let i = 0; i < parents.length; i += 1) {
        const p = this.events.get(parents[i]);
        if (p && p.lamport > maxL) {
          maxL = p.lamport;
        }
      }
      return maxL + 1;
    }

    localInsert(pos, ch) {
      const clampedPos = Math.max(0, Math.min(pos, this.doc.length));
      const parents = this.frontier.slice().sort();
      const lamport = this.nextLamport(parents);
      const id = makeEventId(this.agent, this.seq);
      const ev = {
        id: id,
        agent: this.agent,
        seq: this.seq,
        lamport: lamport,
        parents: parents,
        op: { type: "ins", pos: clampedPos, ch: ch }
      };
      this.seq += 1;
      this.lamport = lamport;
      this.events.set(ev.id, ev);
      this.frontier = [ev.id];
      this.doc = this.doc.slice(0, clampedPos) + ch + this.doc.slice(clampedPos);
      return ev;
    }

    localDelete(pos) {
      if (pos < 0 || pos >= this.doc.length) {
        return null;
      }
      const parents = this.frontier.slice().sort();
      const lamport = this.nextLamport(parents);
      const id = makeEventId(this.agent, this.seq);
      const ev = {
        id: id,
        agent: this.agent,
        seq: this.seq,
        lamport: lamport,
        parents: parents,
        op: { type: "del", pos: pos }
      };
      this.seq += 1;
      this.lamport = lamport;
      this.events.set(ev.id, ev);
      this.frontier = [ev.id];
      this.doc = this.doc.slice(0, pos) + this.doc.slice(pos + 1);
      return ev;
    }

    applyTextDiff(newText) {
      const oldText = this.doc;
      if (newText === oldText) {
        return [];
      }
      let prefix = 0;
      const minLen = Math.min(oldText.length, newText.length);
      while (prefix < minLen && oldText[prefix] === newText[prefix]) {
        prefix += 1;
      }
      let oldSuffix = oldText.length;
      let newSuffix = newText.length;
      while (oldSuffix > prefix && newSuffix > prefix && oldText[oldSuffix - 1] === newText[newSuffix - 1]) {
        oldSuffix -= 1;
        newSuffix -= 1;
      }

      const generated = [];
      for (let i = oldSuffix - 1; i >= prefix; i -= 1) {
        const ev = this.localDelete(i);
        if (ev) {
          generated.push(ev);
        }
      }
      for (let i = prefix; i < newSuffix; i += 1) {
        generated.push(this.localInsert(i, newText[i]));
      }
      return generated;
    }

    merge(remoteEvents, options) {
      const recordTrace = !options || options.recordTrace !== false;
      const incoming = [];
      for (let i = 0; i < remoteEvents.length; i += 1) {
        const ev = remoteEvents[i];
        if (!this.events.has(ev.id)) {
          incoming.push(cloneEvent(ev));
        }
      }
      if (incoming.length === 0) {
        return { merged: false, fastForward: false, added: 0, stats: this.lastMergeStats, trace: this.lastMergeTrace };
      }

      incoming.sort(compareEvents);
      let allLinear = true;
      let tempFrontier = this.frontier.slice().sort();
      for (let i = 0; i < incoming.length; i += 1) {
        const ev = incoming[i];
        const evParents = ev.parents.slice().sort();
        if (!isLinearFastForward(tempFrontier, evParents)) {
          allLinear = false;
          break;
        }
        tempFrontier = [ev.id];
      }

      for (let i = 0; i < incoming.length; i += 1) {
        const ev = incoming[i];
        this.events.set(ev.id, ev);
        if (ev.lamport > this.lamport) {
          this.lamport = ev.lamport;
        }
        if (ev.agent === this.agent && ev.seq >= this.seq) {
          this.seq = ev.seq + 1;
        }
      }

      if (allLinear) {
        for (let i = 0; i < incoming.length; i += 1) {
          const ev = incoming[i];
          if (ev.op.type === "ins") {
            this.doc = this.doc.slice(0, ev.op.pos) + ev.op.ch + this.doc.slice(ev.op.pos);
          } else {
            this.doc = this.doc.slice(0, ev.op.pos) + this.doc.slice(ev.op.pos + 1);
          }
        }
        this.frontier = tempFrontier;
        const totalIns = this.countInserts();
        const stats = {
          events: this.events.size,
          totalIns: totalIns,
          totalDel: this.events.size - totalIns,
          retreats: 0,
          advances: 0,
          applies: incoming.length,
          idempotentDeletes: 0,
          maxVpDelta: 0,
          peakTempItems: 0,
          steadyDocBytes: this.doc.length,
          tombstonesAvoided: Math.max(0, totalIns - this.doc.length),
          traditionalCrdtBytes: totalIns * BYTES_PER_CRDT_NODE,
          tempMergeBytes: 0
        };
        this.lastMergeStats = stats;
        this.lastMergeTrace = incoming.map((ev) => ({
          phase: "apply",
          eventId: ev.id,
          agent: ev.agent,
          opType: ev.op.type,
          preparePos: ev.op.pos,
          effectPos: ev.op.pos,
          detail: "fast-forward " + (ev.op.type === "ins" ? "ins '" + formatChar(ev.op.ch) + "'" : "del") + " @" + ev.op.pos,
          vpSize: this.events.size,
          veSize: this.events.size,
          vp: [],
          doc: this.doc
        }));
        return { merged: true, fastForward: true, added: incoming.length, stats: stats, trace: this.lastMergeTrace };
      }

      const result = walkEventGraph(this.events, { recordTrace: recordTrace });
      this.doc = result.doc;
      this.frontier = result.frontier;
      this.lastMergeTrace = result.trace;
      this.lastMergeStats = result.stats;
      return {
        merged: true,
        fastForward: false,
        added: incoming.length,
        stats: result.stats,
        trace: result.trace
      };
    }

    countInserts() {
      let count = 0;
      this.events.forEach((ev) => {
        if (ev.op.type === "ins") {
          count += 1;
        }
      });
      return count;
    }

    getEventsArray() {
      return topoSortEvents(this.events);
    }

    getMemoryMetrics() {
      const totalIns = this.countInserts();
      const peakTempItems = this.lastMergeStats ? this.lastMergeStats.peakTempItems : 0;
      return {
        docBytes: this.doc.length,
        totalIns: totalIns,
        totalEvents: this.events.size,
        tombstonesAvoided: Math.max(0, totalIns - this.doc.length),
        traditionalCrdtBytes: totalIns * BYTES_PER_CRDT_NODE,
        tempMergeBytes: peakTempItems * BYTES_PER_CRDT_NODE,
        peakTempItems: peakTempItems
      };
    }
  }

  function exportEventGraphJson(eventMap) {
    const events = topoSortEvents(eventMap).map(cloneEvent);
    return JSON.stringify({
      format: "egwalker-event-graph-v1",
      exportedAt: new Date().toISOString(),
      events: events
    }, null, 2);
  }

  function validateAndParseEventGraphJson(rawText) {
    if (typeof rawText !== "string") {
      throw new Error("Conteudo JSON invalido.");
    }
    if (rawText.length > MAX_IMPORT_BYTES) {
      throw new Error("Arquivo excede o limite de 2 MB.");
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new Error("JSON malformado: " + err.message);
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.events)) {
      throw new Error("Estrutura invalida: esperado campo 'events' (array).");
    }
    if (parsed.events.length > MAX_EVENTS) {
      throw new Error("Limite excedido: maximo de " + MAX_EVENTS + " eventos.");
    }

    const seenIds = new Set();
    const validated = [];
    for (let i = 0; i < parsed.events.length; i += 1) {
      const ev = parsed.events[i];
      if (!ev || typeof ev !== "object") {
        throw new Error("Evento invalido no indice " + i + ".");
      }
      if (typeof ev.id !== "string" || !ev.id.length || seenIds.has(ev.id)) {
        throw new Error("ID de evento ausente ou duplicado no indice " + i + ".");
      }
      if (typeof ev.agent !== "string" || !/^[a-zA-Z0-9_-]{1,24}$/.test(ev.agent)) {
        throw new Error("Agent invalido no evento " + ev.id + ".");
      }
      if (!Number.isInteger(ev.seq) || ev.seq < 0) {
        throw new Error("Seq invalido no evento " + ev.id + ".");
      }
      if (!Number.isInteger(ev.lamport) || ev.lamport < 1) {
        throw new Error("Lamport invalido no evento " + ev.id + ".");
      }
      if (!Array.isArray(ev.parents) || ev.parents.some((p) => typeof p !== "string")) {
        throw new Error("Lista parents invalida no evento " + ev.id + ".");
      }
      if (!ev.op || (ev.op.type !== "ins" && ev.op.type !== "del")) {
        throw new Error("Operacao invalida no evento " + ev.id + ".");
      }
      if (!Number.isInteger(ev.op.pos) || ev.op.pos < 0) {
        throw new Error("Posicao invalida no evento " + ev.id + ".");
      }
      if (ev.op.type === "ins" && (typeof ev.op.ch !== "string" || ev.op.ch.length !== 1)) {
        throw new Error("Caractere invalido no evento " + ev.id + ".");
      }
      seenIds.add(ev.id);
      validated.push(cloneEvent(ev));
    }

    for (let i = 0; i < validated.length; i += 1) {
      const ev = validated[i];
      for (let j = 0; j < ev.parents.length; j += 1) {
        if (!seenIds.has(ev.parents[j])) {
          throw new Error("Parent inexistente '" + ev.parents[j] + "' referenciado por " + ev.id + ".");
        }
      }
    }

    return validated;
  }

  global.EgWalker = {
    EgWalkerReplica: EgWalkerReplica,
    walkEventGraph: walkEventGraph,
    computeFrontier: computeFrontier,
    collectAncestors: collectAncestors,
    topoSortEvents: topoSortEvents,
    compareEvents: compareEvents,
    exportEventGraphJson: exportEventGraphJson,
    validateAndParseEventGraphJson: validateAndParseEventGraphJson,
    formatChar: formatChar,
    BYTES_PER_CRDT_NODE: BYTES_PER_CRDT_NODE,
    MAX_IMPORT_BYTES: MAX_IMPORT_BYTES
  };
})(window);
