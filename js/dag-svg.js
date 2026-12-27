(function (global) {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const AGENT_STYLE = {
    alice: { stroke: "#0369a1", fill: "#e0f2fe", text: "#0c4a6e" },
    bob: { stroke: "#b45309", fill: "#fef3c7", text: "#78350f" },
    carol: { stroke: "#6d28d9", fill: "#ede9fe", text: "#4c1d95" }
  };
  const DEFAULT_STYLE = { stroke: "#52525b", fill: "#f4f4f5", text: "#18181b" };

  function el(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      const keys = Object.keys(attrs);
      for (let i = 0; i < keys.length; i += 1) {
        node.setAttribute(keys[i], String(attrs[keys[i]]));
      }
    }
    return node;
  }

  function computeLayout(events) {
    const byId = new Map();
    for (let i = 0; i < events.length; i += 1) {
      byId.set(events[i].id, events[i]);
    }

    const depth = new Map();
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      let d = 0;
      for (let j = 0; j < ev.parents.length; j += 1) {
        const pd = depth.get(ev.parents[j]);
        if (pd !== undefined && pd + 1 > d) {
          d = pd + 1;
        }
      }
      depth.set(ev.id, d);
    }

    const childCount = new Map();
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      for (let j = 0; j < ev.parents.length; j += 1) {
        const pid = ev.parents[j];
        childCount.set(pid, (childCount.get(pid) || 0) + 1);
      }
    }

    const lanes = ["alice", "bob", "carol"];
    const positions = new Map();
    const occupied = new Map();
    const colW = 84;
    const laneH = 70;
    const padX = 48;
    const padY = 46;
    let maxCol = 0;
    let maxRow = 2;

    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      const col = depth.get(ev.id) || 0;
      let lane = lanes.indexOf(ev.agent);
      if (lane < 0) {
        lane = 0;
      }
      let row = lane;
      while (occupied.has(col + ":" + row)) {
        row += 1;
      }
      occupied.set(col + ":" + row, ev.id);
      if (col > maxCol) {
        maxCol = col;
      }
      if (row > maxRow) {
        maxRow = row;
      }
      positions.set(ev.id, {
        x: padX + col * colW,
        y: padY + row * laneH,
        col: col,
        row: row
      });
    }

    const width = Math.max(640, padX * 2 + maxCol * colW + 44);
    const height = Math.max(250, padY * 2 + maxRow * laneH + 20);
    return { positions: positions, byId: byId, childCount: childCount, width: width, height: height, lanes: lanes, padY: padY, laneH: laneH };
  }

  function renderDag(container, events, options) {
    container.replaceChildren();
    if (!events || events.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Digite em qualquer editor ou carregue um cenario concorrente para visualizar o grafo causal.";
      container.appendChild(empty);
      return;
    }

    const opts = options || {};
    const maxVisible = 64;
    const clipped = events.length > maxVisible;
    const visibleEvents = clipped ? events.slice(events.length - maxVisible) : events;
    const frontierSet = new Set(opts.frontier || []);
    const activeEventId = opts.activeEventId || null;
    const activeVpSet = new Set(opts.activeVp || []);
    const onSelect = typeof opts.onSelect === "function" ? opts.onSelect : null;

    const layout = computeLayout(visibleEvents);
    const svg = el("svg", {
      class: "dag-svg",
      width: layout.width,
      height: layout.height,
      viewBox: "0 0 " + layout.width + " " + layout.height,
      role: "img",
      "aria-label": "Grafo causal de eventos DAG"
    });

    const defs = el("defs");
    const marker = el("marker", {
      id: "dag-arrow",
      viewBox: "0 0 10 10",
      refX: "8",
      refY: "5",
      markerWidth: "5",
      markerHeight: "5",
      orient: "auto-start-reverse"
    });
    marker.appendChild(el("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: "#94a3b8" }));
    defs.appendChild(marker);
    svg.appendChild(defs);

    const laneColors = ["#e0f2fe", "#fef3c7", "#ede9fe"];
    const laneNames = ["Alice", "Bob", "Carol"];
    for (let i = 0; i < 3; i += 1) {
      const ly = layout.padY + i * layout.laneH;
      svg.appendChild(el("line", {
        x1: 12,
        y1: ly,
        x2: layout.width - 12,
        y2: ly,
        stroke: laneColors[i],
        "stroke-width": 2
      }));
      const lbl = el("text", {
        x: 12,
        y: ly - 24,
        fill: "#78716c",
        "font-size": 10,
        "font-family": "ui-monospace, monospace",
        "font-weight": 700
      });
      lbl.textContent = laneNames[i];
      svg.appendChild(lbl);
    }

    const edgeGroup = el("g");
    const nodeW = 66;
    const nodeH = 38;
    for (let i = 0; i < visibleEvents.length; i += 1) {
      const ev = visibleEvents[i];
      const to = layout.positions.get(ev.id);
      for (let j = 0; j < ev.parents.length; j += 1) {
        const pid = ev.parents[j];
        const from = layout.positions.get(pid);
        if (!from) {
          continue;
        }
        const x1 = from.x + nodeW / 2;
        const y1 = from.y;
        const x2 = to.x - nodeW / 2;
        const y2 = to.y;
        const midX = (x1 + x2) / 2;
        const isBranch = (layout.childCount.get(pid) || 0) > 1;
        const isMerge = ev.parents.length > 1;
        edgeGroup.appendChild(el("path", {
          d: "M " + x1 + " " + y1 + " C " + midX + " " + y1 + ", " + midX + " " + y2 + ", " + x2 + " " + y2,
          fill: "none",
          stroke: isMerge ? "#1d4ed8" : (isBranch ? "#be123c" : "#a8a29e"),
          "stroke-width": isMerge || isBranch ? 2 : 1.5,
          "stroke-dasharray": isBranch && !isMerge ? "4 3" : "none",
          "marker-end": "url(#dag-arrow)"
        }));
      }
    }
    svg.appendChild(edgeGroup);

    const nodeGroup = el("g");
    for (let i = 0; i < visibleEvents.length; i += 1) {
      const ev = visibleEvents[i];
      const pos = layout.positions.get(ev.id);
      const st = AGENT_STYLE[ev.agent] || DEFAULT_STYLE;
      const isFrontier = frontierSet.has(ev.id);
      const isActive = ev.id === activeEventId;
      const inVp = activeVpSet.has(ev.id);

      const g = el("g", { class: "dag-node", "data-event-id": ev.id });
      const rect = el("rect", {
        x: pos.x - nodeW / 2,
        y: pos.y - nodeH / 2,
        width: nodeW,
        height: nodeH,
        rx: 7,
        fill: inVp ? "#ccfbf1" : st.fill,
        stroke: isActive ? "#18181b" : (isFrontier ? "#15803d" : st.stroke),
        "stroke-width": isActive ? 3 : (isFrontier ? 2.4 : 1.4)
      });
      g.appendChild(rect);

      if (isFrontier) {
        g.appendChild(el("circle", {
          cx: pos.x + nodeW / 2 - 4,
          cy: pos.y - nodeH / 2 + 4,
          r: 4,
          fill: "#15803d"
        }));
      }

      const idText = el("text", {
        x: pos.x,
        y: pos.y - 4,
        "text-anchor": "middle",
        fill: st.text,
        "font-size": 10,
        "font-family": "ui-monospace, monospace",
        "font-weight": 700
      });
      idText.textContent = ev.id;
      g.appendChild(idText);

      const opText = el("text", {
        x: pos.x,
        y: pos.y + 11,
        "text-anchor": "middle",
        fill: "#3f3f46",
        "font-size": 10,
        "font-family": "ui-monospace, monospace"
      });
      opText.textContent = ev.op.type === "ins"
        ? "+" + global.EgWalker.formatChar(ev.op.ch) + "@" + ev.op.pos
        : "−@" + ev.op.pos;
      g.appendChild(opText);

      if (onSelect) {
        g.addEventListener("click", () => onSelect(ev));
      }
      nodeGroup.appendChild(g);
    }
    svg.appendChild(nodeGroup);

    if (clipped) {
      const note = document.createElement("div");
      note.className = "panel-meta dag-clipped-note";
      note.textContent = "Exibindo os ultimos " + maxVisible + " de " + events.length + " eventos no DAG.";
      container.appendChild(note);
    }
    container.appendChild(svg);
  }

  function renderMemoryChart(svgEl, metrics) {
    svgEl.replaceChildren();
    const width = 560;
    const height = 166;
    svgEl.setAttribute("viewBox", "0 0 " + width + " " + height);

    const rows = [
      {
        label: "Eg-walker (estacionario)",
        value: metrics.docBytes,
        unit: metrics.docBytes + " B (" + metrics.docBytes + " chars)",
        color: "#0f766e"
      },
      {
        label: "Pico temp. no merge (descartado)",
        value: metrics.tempMergeBytes,
        unit: metrics.tempMergeBytes + " B (" + metrics.peakTempItems + " itens)",
        color: "#1d4ed8"
      },
      {
        label: "CRDT c/ tombstones (permanente)",
        value: metrics.traditionalCrdtBytes,
        unit: metrics.traditionalCrdtBytes + " B (" + metrics.totalIns + " nos)",
        color: "#be123c"
      }
    ];

    const maxVal = Math.max(1, rows[0].value, rows[1].value, rows[2].value);
    const barStart = 212;
    const barMaxW = 225;

    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      const y = 26 + i * 48;
      const lbl = el("text", {
        x: 6,
        y: y + 16,
        fill: "#27272a",
        "font-size": 11.5,
        "font-family": "ui-sans-serif, system-ui, sans-serif",
        "font-weight": 600
      });
      lbl.textContent = r.label;
      svgEl.appendChild(lbl);

      svgEl.appendChild(el("rect", {
        x: barStart,
        y: y,
        width: barMaxW,
        height: 24,
        rx: 4,
        fill: "#eeeae1"
      }));

      const bw = r.value === 0 ? 0 : Math.max(4, Math.round((r.value / maxVal) * barMaxW));
      if (bw > 0) {
        svgEl.appendChild(el("rect", {
          x: barStart,
          y: y,
          width: bw,
          height: 24,
          rx: 4,
          fill: r.color
        }));
      }

      const valText = el("text", {
        x: barStart + barMaxW + 10,
        y: y + 16,
        fill: "#57534e",
        "font-size": 10.5,
        "font-family": "ui-monospace, monospace"
      });
      valText.textContent = r.unit;
      svgEl.appendChild(valText);
    }
  }

  global.EgWalkerSvg = {
    renderDag: renderDag,
    renderMemoryChart: renderMemoryChart
  };
})(window);
