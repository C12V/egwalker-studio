(function () {
  "use strict";

  const { EgWalkerReplica, exportEventGraphJson, validateAndParseEventGraphJson, topoSortEvents, computeFrontier } = window.EgWalker;
  const { renderDag, renderMemoryChart } = window.EgWalkerSvg;
  const { runChaosFuzz } = window.EgWalkerFuzz;

  const AGENTS = ["alice", "bob", "carol"];
  const state = {
    replicas: {
      alice: new EgWalkerReplica("alice"),
      bob: new EgWalkerReplica("bob"),
      carol: new EgWalkerReplica("carol")
    },
    trace: [],
    stepIndex: -1,
    playTimer: null,
    selectedEvent: null,
    lastStats: null
  };

  const els = {
    convergenceBadge: document.getElementById("convergence-badge"),
    metricEvents: document.getElementById("metric-events"),
    metricTombstones: document.getElementById("metric-tombstones"),
    metricTempPeak: document.getElementById("metric-temp-peak"),
    noticeBar: document.getElementById("notice-bar"),
    btnMergeAll: document.getElementById("btn-merge-all"),
    btnDemoConflict: document.getElementById("btn-demo-conflict"),
    btnRunFuzzTop: document.getElementById("btn-run-fuzz-top"),
    btnExportJson: document.getElementById("btn-export-json"),
    inputImportJson: document.getElementById("input-import-json"),
    btnReset: document.getElementById("btn-reset"),
    dagContainer: document.getElementById("dag-container"),
    dagMeta: document.getElementById("dag-meta"),
    dagDetail: document.getElementById("dag-detail"),
    btnStepPrev: document.getElementById("btn-step-prev"),
    btnStepPlay: document.getElementById("btn-step-play"),
    btnStepNext: document.getElementById("btn-step-next"),
    stepCounter: document.getElementById("step-counter"),
    traceCurrent: document.getElementById("trace-current"),
    traceList: document.getElementById("trace-list"),
    memorySvg: document.getElementById("memory-svg"),
    memoryNotes: document.getElementById("memory-notes"),
    fuzzOpsInput: document.getElementById("fuzz-ops"),
    btnRunFuzz: document.getElementById("btn-run-fuzz"),
    fuzzResult: document.getElementById("fuzz-result")
  };

  function showNotice(msg, kind) {
    els.noticeBar.textContent = msg;
    els.noticeBar.className = "notice-bar visible " + (kind || "");
  }

  function stopPlayback() {
    if (state.playTimer !== null) {
      window.clearInterval(state.playTimer);
      state.playTimer = null;
    }
    els.btnStepPlay.textContent = "Play";
  }

  function getUnionEventMap() {
    const union = new Map();
    for (let i = 0; i < AGENTS.length; i += 1) {
      const r = state.replicas[AGENTS[i]];
      r.events.forEach((ev, id) => {
        if (!union.has(id)) {
          union.set(id, ev);
        }
      });
    }
    return union;
  }

  function broadcastFromOnlinePeer(sourceAgent) {
    const src = state.replicas[sourceAgent];
    if (!src.online) {
      return;
    }
    const events = src.getEventsArray();
    for (let i = 0; i < AGENTS.length; i += 1) {
      const targetAgent = AGENTS[i];
      if (targetAgent === sourceAgent) {
        continue;
      }
      const dst = state.replicas[targetAgent];
      if (dst.online) {
        const res = dst.merge(events);
        if (res.merged) {
          recordTraceResult(res);
        }
      }
    }
  }

  function recordTraceResult(res) {
    if (res && Array.isArray(res.trace) && res.trace.length > 0) {
      state.trace = res.trace;
      state.stepIndex = res.trace.length - 1;
      state.lastStats = res.stats;
      stopPlayback();
    }
  }

  function syncPairToOnlinePeers(agent) {
    const target = state.replicas[agent];
    const events = new Map();
    for (let i = 0; i < AGENTS.length; i += 1) {
      const peer = state.replicas[AGENTS[i]];
      if (peer.online || peer === target) {
        peer.events.forEach((ev, id) => {
          events.set(id, ev);
        });
      }
    }
    const list = Array.from(events.values());
    let lastRes = null;
    const resTarget = target.merge(list);
    if (resTarget.merged) {
      lastRes = resTarget;
    }
    for (let i = 0; i < AGENTS.length; i += 1) {
      const peer = state.replicas[AGENTS[i]];
      if (peer.online && peer !== target) {
        const r = peer.merge(target.getEventsArray());
        if (r.merged) {
          lastRes = r;
        }
      }
    }
    if (lastRes) {
      recordTraceResult(lastRes);
      showNotice(
        "Sincronizado " + agent + " (" + lastRes.added + " eventos mesclados, " +
        (lastRes.fastForward ? "fast-forward" : "Eg-walker walk") + ").",
        "ok"
      );
    } else {
      showNotice("Peer " + agent + " ja estava atualizado com os pares online.", "");
    }
    renderAll();
  }

  function mergeAllPeers() {
    const union = getUnionEventMap();
    const list = topoSortEvents(union);
    let lastRes = null;
    let totalMerged = 0;
    for (let i = 0; i < AGENTS.length; i += 1) {
      const r = state.replicas[AGENTS[i]];
      const res = r.merge(list);
      if (res.merged) {
        totalMerged += res.added;
        lastRes = res;
      }
    }
    if (lastRes) {
      recordTraceResult(lastRes);
      showNotice(
        "Merge global concluido: " + totalMerged + " entregas aplicadas. " +
        (lastRes.fastForward
          ? "Sem concorrencia (fast-forward em texto plano)."
          : "Walk Eg-walker: " + lastRes.stats.retreats + " retreat, " + lastRes.stats.advances + " advance, " + lastRes.stats.applies + " apply."),
        "ok"
      );
    } else {
      showNotice("Todos os 3 peers ja estao convergidos.", "");
    }
    renderAll();
  }

  function loadConcurrentScenario() {
    stopPlayback();
    for (let i = 0; i < AGENTS.length; i += 1) {
      state.replicas[AGENTS[i]].reset();
      state.replicas[AGENTS[i]].online = true;
    }

    const alice = state.replicas.alice;
    const bob = state.replicas.bob;
    const carol = state.replicas.carol;

    const base = "Ola!";
    for (let i = 0; i < base.length; i += 1) {
      alice.localInsert(i, base[i]);
    }
    const baseEvents = alice.getEventsArray();
    bob.merge(baseEvents, { recordTrace: false });
    carol.merge(baseEvents, { recordTrace: false });

    alice.online = false;
    bob.online = false;
    carol.online = false;

    alice.applyTextDiff("Ola Eg!");
    bob.applyTextDiff("Ola local!");
    carol.applyTextDiff("Oi!");

    state.selectedEvent = null;
    state.trace = [];
    state.stepIndex = -1;
    state.lastStats = null;
    showNotice(
      "Cenario concorrente carregado: Alice, Bob e Carol editaram offline a partir da mesma base. Clique em 'Mesclar Todos' para inspecionar retreat/advance/apply.",
      ""
    );
    renderAll();
  }

  function resetAll() {
    stopPlayback();
    for (let i = 0; i < AGENTS.length; i += 1) {
      state.replicas[AGENTS[i]].reset();
      state.replicas[AGENTS[i]].online = true;
    }
    state.trace = [];
    state.stepIndex = -1;
    state.selectedEvent = null;
    state.lastStats = null;
    els.fuzzResult.className = "fuzz-result";
    els.fuzzResult.textContent = "Aguardando execucao do fuzzer.";
    showNotice("Workspace reiniciado.", "");
    renderAll();
  }

  function runAndDisplayFuzz() {
    const requested = parseInt(els.fuzzOpsInput.value, 10);
    const ops = Number.isFinite(requested) ? requested : 200;
    const report = runChaosFuzz({ ops: ops });

    for (let i = 0; i < AGENTS.length; i += 1) {
      state.replicas[AGENTS[i]] = report.peers[i];
      state.replicas[AGENTS[i]].online = true;
    }
    const unionRes = state.replicas.alice.lastMergeStats;
    state.lastStats = unionRes;
    state.trace = state.replicas.alice.lastMergeTrace || [];
    state.stepIndex = state.trace.length - 1;

    els.fuzzResult.className = "fuzz-result " + (report.pass ? "pass" : "fail");
    const lines = [
      (report.pass ? "PASS" : "FAIL") + " | seed=" + report.seed + " | ops=" + report.ops + " | tempo=" + report.elapsedMs + " ms",
      "Eventos no DAG: " + report.totalEvents + " | Syncs aleatorios: " + report.syncRounds,
      "Convergencia Alice == Bob == Carol: " + (report.converged ? "SIM" : "NAO"),
      "Permutacoes aleatorias de entrega (3/3): " + (report.permutationsOk ? "IDENTICAS" : "DIVERGIRAM"),
      "Texto final (" + report.docLength + " chars): \"" + report.docSample + (report.docLength > 80 ? "..." : "") + "\""
    ];
    els.fuzzResult.textContent = lines.join("\n");
    renderAll();
  }

  function handleExportJson() {
    const union = getUnionEventMap();
    const jsonText = exportEventGraphJson(union);
    const blob = new Blob([jsonText], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "egwalker-event-graph.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showNotice("Grafo exportado com " + union.size + " eventos.", "ok");
  }

  function handleImportJson(file) {
    if (!file) {
      return;
    }
    if (file.size > window.EgWalker.MAX_IMPORT_BYTES) {
      showNotice("Importacao bloqueada: arquivo excede 2 MB.", "error");
      return;
    }
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      try {
        const events = validateAndParseEventGraphJson(String(reader.result || ""));
        for (let i = 0; i < AGENTS.length; i += 1) {
          state.replicas[AGENTS[i]].reset();
          state.replicas[AGENTS[i]].online = true;
        }
        let lastRes = null;
        for (let i = 0; i < AGENTS.length; i += 1) {
          lastRes = state.replicas[AGENTS[i]].merge(events);
        }
        if (lastRes) {
          recordTraceResult(lastRes);
        }
        showNotice("Importados e convergidos " + events.length + " eventos.", "ok");
        renderAll();
      } catch (err) {
        showNotice(err.message, "error");
      }
    });
    reader.readAsText(file);
  }

  function renderPeers() {
    for (let i = 0; i < AGENTS.length; i += 1) {
      const agent = AGENTS[i];
      const replica = state.replicas[agent];
      const card = document.querySelector('.peer-card[data-agent="' + agent + '"]');
      const editor = document.getElementById("editor-" + agent);
      const toggle = document.getElementById("toggle-" + agent);
      const lenEl = document.getElementById("len-" + agent);
      const frontierEl = document.getElementById("frontier-" + agent);

      card.classList.toggle("offline", !replica.online);
      toggle.className = "net-toggle " + (replica.online ? "online" : "offline");
      toggle.textContent = replica.online ? "ONLINE" : "OFFLINE";

      if (editor.value !== replica.doc) {
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        editor.value = replica.doc;
        if (document.activeElement === editor) {
          editor.setSelectionRange(Math.min(start, editor.value.length), Math.min(end, editor.value.length));
        }
      }

      lenEl.textContent = replica.doc.length + " chars | " + replica.events.size + " ev";
      frontierEl.replaceChildren();
      const label = document.createElement("span");
      label.textContent = "frontier:";
      frontierEl.appendChild(label);
      if (replica.frontier.length === 0) {
        const chip = document.createElement("span");
        chip.className = "chip";
        chip.textContent = "∅";
        frontierEl.appendChild(chip);
      } else {
        for (let f = 0; f < replica.frontier.length; f += 1) {
          const chip = document.createElement("span");
          chip.className = "chip";
          chip.textContent = replica.frontier[f];
          frontierEl.appendChild(chip);
        }
      }
    }
  }

  function renderStatusBar(unionEvents) {
    const a = state.replicas.alice.doc;
    const b = state.replicas.bob.doc;
    const c = state.replicas.carol.doc;
    const synced = a === b && b === c &&
      state.replicas.alice.events.size === unionEvents.size &&
      state.replicas.bob.events.size === unionEvents.size &&
      state.replicas.carol.events.size === unionEvents.size;

    els.convergenceBadge.className = "convergence-badge " + (synced ? "synced" : "diverged");
    els.convergenceBadge.textContent = synced ? "CONVERGIDO (SEC OK)" : "DIVERGENTE (MERGE PENDENTE)";

    let totalIns = 0;
    unionEvents.forEach((ev) => {
      if (ev.op.type === "ins") {
        totalIns += 1;
      }
    });
    const avgDocLen = state.replicas.alice.doc.length;
    const avoided = Math.max(0, totalIns - avgDocLen);
    const peakTemp = state.lastStats ? state.lastStats.peakTempItems : 0;

    els.metricEvents.textContent = String(unionEvents.size);
    els.metricTombstones.textContent = String(avoided);
    els.metricTempPeak.textContent = String(peakTemp);
  }

  function renderInspector() {
    const total = state.trace.length;
    const hasSteps = total > 0;
    els.btnStepPrev.disabled = !hasSteps || state.stepIndex <= 0;
    els.btnStepNext.disabled = !hasSteps || state.stepIndex >= total - 1;
    els.btnStepPlay.disabled = !hasSteps;
    els.stepCounter.textContent = hasSteps ? (state.stepIndex + 1) + " / " + total : "0 / 0";

    if (!hasSteps) {
      els.traceCurrent.textContent = "Nenhum merge concorrente executado ainda.";
      els.traceList.replaceChildren();
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Crie divergencias offline e clique em Mesclar Todos.";
      els.traceList.appendChild(empty);
      return;
    }

    const active = state.trace[Math.max(0, Math.min(state.stepIndex, total - 1))];
    els.traceCurrent.textContent =
      "[" + active.phase.toUpperCase() + "] " + active.eventId + " | " + active.detail +
      " | |Vp|=" + active.vpSize + " | |Ve|=" + active.veSize +
      (active.doc ? " | doc=\"" + active.doc + "\"" : "");

    els.traceList.replaceChildren();
    for (let i = 0; i < total; i += 1) {
      const entry = state.trace[i];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "trace-row" + (i === state.stepIndex ? " active" : "");

      const badge = document.createElement("span");
      badge.className = "phase-badge " + entry.phase;
      badge.textContent = entry.phase;

      const evSpan = document.createElement("span");
      evSpan.textContent = entry.eventId;

      const desc = document.createElement("span");
      desc.className = "trace-desc";
      desc.textContent = entry.detail;

      btn.appendChild(badge);
      btn.appendChild(evSpan);
      btn.appendChild(desc);

      btn.addEventListener("click", () => {
        stopPlayback();
        state.stepIndex = i;
        renderInspector();
        renderDagPanel(getUnionEventMap());
      });
      els.traceList.appendChild(btn);
    }

    const activeRow = els.traceList.children[state.stepIndex];
    if (activeRow && typeof activeRow.scrollIntoView === "function") {
      activeRow.scrollIntoView({ block: "nearest" });
    }
  }

  function renderDagPanel(unionEvents) {
    const sorted = topoSortEvents(unionEvents);
    const frontier = computeFrontier(unionEvents);
    const active = state.stepIndex >= 0 && state.stepIndex < state.trace.length
      ? state.trace[state.stepIndex]
      : null;

    els.dagMeta.textContent = sorted.length + " nos | frontier: " + (frontier.length ? frontier.join(", ") : "∅");
    renderDag(els.dagContainer, sorted, {
      frontier: frontier,
      activeEventId: active ? active.eventId : (state.selectedEvent ? state.selectedEvent.id : null),
      activeVp: active ? active.vp : [],
      onSelect: (ev) => {
        state.selectedEvent = ev;
        els.dagDetail.textContent =
          "Evento " + ev.id + " | agent=" + ev.agent + " | lamport=" + ev.lamport +
          " | parents=[" + (ev.parents.join(", ") || "∅") + "] | op=" +
          (ev.op.type === "ins" ? "ins('" + ev.op.ch + "', " + ev.op.pos + ")" : "del(" + ev.op.pos + ")");
        renderDagPanel(getUnionEventMap());
      }
    });
  }

  function renderMemory(unionEvents) {
    let totalIns = 0;
    unionEvents.forEach((ev) => {
      if (ev.op.type === "ins") {
        totalIns += 1;
      }
    });
    const docBytes = state.replicas.alice.doc.length;
    const peakTempItems = state.lastStats ? state.lastStats.peakTempItems : 0;
    const metrics = {
      docBytes: docBytes,
      totalIns: totalIns,
      tempMergeBytes: peakTempItems * window.EgWalker.BYTES_PER_CRDT_NODE,
      peakTempItems: peakTempItems,
      traditionalCrdtBytes: totalIns * window.EgWalker.BYTES_PER_CRDT_NODE
    };
    renderMemoryChart(els.memorySvg, metrics);
    const ratio = metrics.docBytes > 0
      ? (metrics.traditionalCrdtBytes / metrics.docBytes).toFixed(1)
      : "0.0";
    els.memoryNotes.textContent =
      "Em regime estacionario o Eg-walker mantem apenas " + docBytes +
      " B de texto plano (zero tombstones permanentes). Um CRDT tradicional manteria " +
      totalIns + " nos (~" + metrics.traditionalCrdtBytes + " B, " + ratio + "x maior). " +
      "Os metadados de merge sao liberados imediatamente apos o walk.";
  }

  function renderAll() {
    const unionEvents = getUnionEventMap();
    renderPeers();
    renderStatusBar(unionEvents);
    renderDagPanel(unionEvents);
    renderInspector();
    renderMemory(unionEvents);
  }

  function bindEvents() {
    for (let i = 0; i < AGENTS.length; i += 1) {
      const agent = AGENTS[i];
      const editor = document.getElementById("editor-" + agent);
      const toggle = document.getElementById("toggle-" + agent);
      const syncBtn = document.getElementById("sync-" + agent);

      editor.addEventListener("input", () => {
        const replica = state.replicas[agent];
        const created = replica.applyTextDiff(editor.value);
        if (created.length > 0 && replica.online) {
          broadcastFromOnlinePeer(agent);
        }
        renderAll();
      });

      toggle.addEventListener("click", () => {
        const replica = state.replicas[agent];
        replica.online = !replica.online;
        if (replica.online) {
          syncPairToOnlinePeers(agent);
        } else {
          showNotice("Peer " + agent + " entrou em modo offline.", "");
          renderAll();
        }
      });

      syncBtn.addEventListener("click", () => {
        syncPairToOnlinePeers(agent);
      });
    }

    els.btnMergeAll.addEventListener("click", mergeAllPeers);
    els.btnDemoConflict.addEventListener("click", loadConcurrentScenario);
    els.btnRunFuzzTop.addEventListener("click", runAndDisplayFuzz);
    els.btnRunFuzz.addEventListener("click", runAndDisplayFuzz);
    els.btnExportJson.addEventListener("click", handleExportJson);
    els.inputImportJson.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      handleImportJson(file);
      e.target.value = "";
    });
    els.btnReset.addEventListener("click", resetAll);

    els.btnStepPrev.addEventListener("click", () => {
      stopPlayback();
      if (state.stepIndex > 0) {
        state.stepIndex -= 1;
        renderInspector();
        renderDagPanel(getUnionEventMap());
      }
    });
    els.btnStepNext.addEventListener("click", () => {
      stopPlayback();
      if (state.stepIndex < state.trace.length - 1) {
        state.stepIndex += 1;
        renderInspector();
        renderDagPanel(getUnionEventMap());
      }
    });
    els.btnStepPlay.addEventListener("click", () => {
      if (state.playTimer !== null) {
        stopPlayback();
        return;
      }
      if (state.trace.length === 0) {
        return;
      }
      if (state.stepIndex >= state.trace.length - 1) {
        state.stepIndex = 0;
      }
      els.btnStepPlay.textContent = "Pause";
      renderInspector();
      renderDagPanel(getUnionEventMap());
      state.playTimer = window.setInterval(() => {
        if (state.stepIndex >= state.trace.length - 1) {
          stopPlayback();
          return;
        }
        state.stepIndex += 1;
        renderInspector();
        renderDagPanel(getUnionEventMap());
      }, 360);
    });
  }

  bindEvents();
  loadConcurrentScenario();
})();
