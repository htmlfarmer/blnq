// js/graph.worker.js
// WebWorker for Cytoscape force-directed layout physics

let nodes = [];
let edges = [];
let config = {
  nodeRepulsion: 8000,
  idealEdgeLength: 100,
  edgeElasticity: 100,
  gravity: 0.25,
  numIter: 250,
  animate: true
};

self.onmessage = function(e) {
  const { type, data } = e.data;

  if (type === 'init') {
    nodes = data.nodes.map(n => ({
      id: n.id,
      x: Math.random() * 800,
      y: Math.random() * 600,
      vx: 0,
      vy: 0,
      w: n.w || 30,
      h: n.h || 30,
      fixed: false
    }));
    edges = data.edges.map(e => ({
      id: e.id,
      source: e.source,
      target: e.target,
      length: data.idealEdgeLength || 100
    }));
    config = { ...config, ...data.config };
    runSimulation();
  }

  if (type === 'update') {
    // Apply position updates from main thread (user drags)
    data.updates.forEach(u => {
      const node = nodes.find(n => n.id === u.id);
      if (node) {
        node.x = u.x;
        node.y = u.y;
        node.fixed = u.fixed;
      }
    });
  }

  if (type === 'stop') {
    // Return final positions
    self.postMessage({ type: 'done', positions: nodes.map(n => ({ id: n.id, x: n.x, y: n.y })) });
  }
};

function runSimulation() {
  const iterations = config.numIter;

  for (let iter = 0; iter < iterations; iter++) {
    // Repulsion between all nodes
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const n1 = nodes[i];
        const n2 = nodes[j];
        const dx = n2.x - n1.x;
        const dy = n2.y - n1.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const force = config.nodeRepulsion / (dist * dist);

        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;

        n1.vx -= fx;
        n1.vy -= fy;
        n2.vx += fx;
        n2.vy += fy;
      }
    }

    // Attraction along edges
    edges.forEach(e => {
      const n1 = nodes.find(n => n.id === e.source);
      const n2 = nodes.find(n => n.id === e.target);
      if (!n1 || !n2) return;

      const dx = n2.x - n1.x;
      const dy = n2.y - n1.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const force = (dist - e.length) / dist * config.edgeElasticity;

      const fx = dx * force;
      const fy = dy * force;

      n1.vx += fx;
      n1.vy += fy;
      n2.vx -= fx;
      n2.vy -= fy;
    });

    // Gravity toward center
    const centerX = 400;
    const centerY = 300;
    nodes.forEach(n => {
      if (n.fixed) return;
      n.vx += (centerX - n.x) * config.gravity * 0.001;
      n.vy += (centerY - n.y) * config.gravity * 0.001;
    });

    // Apply velocities
    nodes.forEach(n => {
      if (n.fixed) return;
      n.vx *= 0.85; // damping
      n.vy *= 0.85;
      n.x += n.vx;
      n.y += n.vy;

      // Bounds
      n.x = Math.max(50, Math.min(750, n.x));
      n.y = Math.max(50, Math.min(550, n.y));
    });

    // Report progress every 50 iterations
    if (iter % 50 === 0 || iter === iterations - 1) {
      self.postMessage({
        type: 'tick',
        positions: nodes.map(n => ({ id: n.id, x: n.x, y: n.y })),
        progress: iter / iterations
      });
    }
  }

  self.postMessage({
    type: 'done',
    positions: nodes.map(n => ({ id: n.id, x: n.x, y: n.y }))
  });
}