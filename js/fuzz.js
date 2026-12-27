(function (global) {
  "use strict";

  const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789 ";

  function mulberry32(seed) {
    let state = seed >>> 0;
    return function () {
      state += 0x6d2b79f5;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle(arr, rng) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  function runChaosFuzz(options) {
    const totalOps = Math.max(10, Math.min(600, (options && options.ops) || 200));
    const seed = (options && options.seed) || (Date.now() & 0xfffffff);
    const rng = mulberry32(seed);
    const { EgWalkerReplica } = global.EgWalker;

    const peers = [
      new EgWalkerReplica("alice"),
      new EgWalkerReplica("bob"),
      new EgWalkerReplica("carol")
    ];

    const seedText = "local-first";
    for (let i = 0; i < seedText.length; i += 1) {
      peers[0].localInsert(i, seedText[i]);
    }
    const baseEvents = peers[0].getEventsArray();
    peers[1].merge(baseEvents, { recordTrace: false });
    peers[2].merge(baseEvents, { recordTrace: false });

    const startTime = performance.now();
    let syncRounds = 0;

    for (let step = 0; step < totalOps; step += 1) {
      const p = peers[Math.floor(rng() * peers.length)];
      const doDelete = p.doc.length > 0 && rng() < 0.32;
      if (doDelete) {
        const pos = Math.floor(rng() * p.doc.length);
        p.localDelete(pos);
      } else {
        const pos = Math.floor(rng() * (p.doc.length + 1));
        const ch = ALPHABET[Math.floor(rng() * ALPHABET.length)];
        p.localInsert(pos, ch);
      }

      if (rng() < 0.14) {
        const src = peers[Math.floor(rng() * peers.length)];
        const dst = peers[Math.floor(rng() * peers.length)];
        if (src !== dst) {
          dst.merge(src.getEventsArray(), { recordTrace: false });
          syncRounds += 1;
        }
      }
    }

    const orders = [
      [0, 1, 2],
      [2, 1, 0],
      [1, 0, 2]
    ];
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < orders.length; i += 1) {
        const [a, b, c] = orders[i];
        peers[a].merge(peers[b].getEventsArray(), { recordTrace: false });
        peers[a].merge(peers[c].getEventsArray(), { recordTrace: false });
      }
    }

    const allEvents = peers[0].getEventsArray();
    const orderChecks = [];
    let permutationsOk = true;
    for (let k = 0; k < 3; k += 1) {
      const probe = new EgWalkerReplica("probe");
      const shuffled = shuffle(allEvents, rng);
      const res = probe.merge(shuffled, { recordTrace: false });
      const same = res.merged ? probe.doc === peers[0].doc : allEvents.length === 0;
      if (!same) {
        permutationsOk = false;
      }
      orderChecks.push(same);
    }

    const elapsedMs = performance.now() - startTime;
    const converged = peers[0].doc === peers[1].doc && peers[1].doc === peers[2].doc;
    const pass = converged && permutationsOk;

    return {
      pass: pass,
      converged: converged,
      permutationsOk: permutationsOk,
      seed: seed,
      ops: totalOps,
      syncRounds: syncRounds,
      totalEvents: allEvents.length,
      docLength: peers[0].doc.length,
      docSample: peers[0].doc.slice(0, 80),
      elapsedMs: Math.round(elapsedMs * 100) / 100,
      peers: peers,
      orderChecks: orderChecks
    };
  }

  global.EgWalkerFuzz = {
    runChaosFuzz: runChaosFuzz
  };
})(window);
