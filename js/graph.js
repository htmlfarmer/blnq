// js/graph.js
const GraphModule = {
  cy: null,
  worker: null,
  currentView: 'force',
  selectedNode: null,
  keyNav: {
    currentIndex: -1,
    currentNodes: []
  },
  filters: {
    types: new Set(['user', 'submission', 'file', 'ai_study', 'ai_entity', 'comment', 'category']),
    minWeight: 0,
    depth: 2
  },
  NODE_COLORS: {
    user: '#00ff88',
    submission: '#a855f7',
    file: '#00e5ff',
    ai_study: '#00b4d8',
    question: '#fbbf24',
    answer: '#f97316',
    edit: '#f43f5e',
    vote: '#ec4899',
    comment: '#8b5cf6',
    category: '#64748b',
    tag: '#475569',
    ai_entity: '#a855f7'
  },

  async init() {
    this.setupCytoscape();
    this.bindEvents();
    this.buildLegend();
    this.buildTypeFilters();
    this.loadFromHash(); // <-- add this line
    await this.loadGraph();
    this.loadAIStudies();

    // Listen for STUDY_COMPLETE messages from space page
    window.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'STUDY_COMPLETE') {
        if (window.GraphIntegration) {
          this.injectStudyNodes(e.data.entities, e.data.fileId, e.data.fileName);
        }
      }
    });

    // Process queued STUDY_COMPLETE messages from sessionStorage (cross-tab)
    // Called after loadGraph so entities are injected after the graph is rendered
    window.addEventListener('storage', (e) => {
      if (e.key === 'study_complete_queue' && e.newValue) {
        this._processStudyQueue();
      }
    });

    // Re-process queue after graph loads (entities need graph to exist before injection)
    this._origLoadGraph = this.loadGraph;
    this.loadGraph = async (...args) => {
      await this._origLoadGraph.apply(this, args);
      // After graph loads with center node from hash, select it and process queued entities
      if (this.selectedNode) {
        const node = this.cy.getElementById(this.selectedNode);
        if (node.length > 0) {
          this.selectNode(node);
          this.cy.center(node);
        }
      }
      this._processStudyQueue();
    };

    // Handle hash changes (e.g., navigating to a different file center)
    window.addEventListener('hashchange', () => {
      const prev = this.selectedNode;
      this.loadFromHash();
      if (this.selectedNode && this.selectedNode !== prev) {
        this.loadGraph();
      }
    });
  },

  setupCytoscape() {
    this.cy = cytoscape({
      container: document.getElementById('graphCanvas'),
      style: [
        {
          selector: 'edge[type]',
          style: {
            'label': 'data(type)',
            'font-size': 9,
            'color': '#8b8b9a',
            'text-opacity': 0,
            'text-background-color': '#12121a',
            'text-background-shape': 'roundrectangle',
            'text-background-padding': '3px',
            'text-background-opacity': 0,
            'font-family': 'Inter, sans-serif'
          }
        },
        {
          selector: 'node',
          style: {
            'background-color': 'data(color)',
            'label': 'data(label)',
            'color': '#ffffff',
            'font-size': 11,
            'font-family': 'Inter, sans-serif',
            'text-valign': 'bottom',
            'text-margin-y': 6,
            'width': 'mapData(connections, 0, 20, 20, 60)',
            'height': 'mapData(connections, 0, 20, 20, 60)',
            'border-width': 2,
            'border-color': 'data(color)',
            'opacity': 0.9,
            'text-outline-color': '#0a0a0f',
            'text-outline-width': 2
          }
        },
        {
          selector: 'node:selected',
          style: {
            'border-width': 4,
            'border-color': '#ffffff',
            'opacity': 1
          }
        },
        {
          selector: 'edge',
          style: {
            'width': 'data(weight)',
            'line-color': '#2a2a3a',
            'opacity': 0.4,
            'curve-style': 'bezier'
          }
        },
        {
          selector: 'edge[type = "same_category"]',
          style: { 'line-style': 'dashed', 'opacity': 0.2 }
        },
        {
          selector: 'edge:selected',
          style: { 'line-color': '#00ff88', 'opacity': 1, 'width': 2 }
        }
      ],
      layout: { name: 'preset' },
      minZoom: 0.2,
      maxZoom: 4
    });

    // Auto-save pan/zoom on change
    this.cy.on('pan', () => this.saveToHash());
    this.cy.on('zoom', () => this.saveToHash());
  },

  async loadGraph() {
    const loading = document.getElementById('graphLoading');
    loading.style.display = 'flex';
    try {
      const params = new URLSearchParams();
      params.set('types', [...this.filters.types].join(','));
      params.set('depth', this.filters.depth);
      params.set('limit', '500');
      if (this.selectedNode) {
        params.set('center', this.selectedNode);
      }

      const res = await fetch(`/api/graph?${params}`);
      const data = await res.json();
      this.renderGraph(data);
    } catch (err) {
      this.showToast('Failed to load graph', 'error');
    } finally {
      loading.style.display = 'none';
    }
    this.saveToHash(); // <-- add this
  },

  injectStudyNodes(entities, fileId, fileName) {
    if (!entities || entities.length === 0) return;
    if (!window.GraphIntegration) return;

    const formatted = window.GraphIntegration.formatEntitiesForGraph(entities, fileId, fileName);

    // Check if nodes already exist (dedup)
    const existingIds = new Set(this.cy.nodes().map(n => n.id()));
    const newNodes = formatted.nodes.filter(n => !existingIds.has(n.data.id));
    const newEdges = formatted.edges.filter(e => !existingIds.has(e.data.source) && !existingIds.has(e.data.target));

    if (newNodes.length === 0) {
      this.showToast('Entities already in graph', 'success');
      return;
    }

    window.GraphIntegration.injectIntoCytoscape(this.cy, newNodes, newEdges);

    // Fit to show new nodes
    setTimeout(() => {
      const newNodeIds = newNodes.map(n => n.data.id);
      const newCyNodes = this.cy.nodes().filter(n => newNodeIds.includes(n.id()));
      if (newCyNodes.length > 0) {
        this.cy.animate({
          fit: { eles: newCyNodes, padding: 100 },
          duration: 400,
          easing: 'ease-out'
        });
      }
    }, 900);

    this.showToast(`+${newNodes.length} entity nodes injected`, 'success');
  },

  _processStudyQueue() {
    try {
      const queue = JSON.parse(sessionStorage.getItem('study_complete_queue') || '[]');
      if (!queue.length) return;
      sessionStorage.removeItem('study_complete_queue');
      if (!window.GraphIntegration) return;
      for (const msg of queue) {
        if (msg.type === 'STUDY_COMPLETE') {
          this.injectStudyNodes(msg.entities, msg.fileId, msg.fileName);
        }
      }
    } catch (e) {
      // ignore queue errors
    }
  },

  renderGraph(data) {
    if (!this.cy) return;

    this.cy.elements().remove();

    const nodes = data.nodes.map(n => ({
      data: {
        id: n.id,
        label: n.label.length > 20 ? n.label.substring(0, 18) + '…' : n.label,
        fullLabel: n.label,
        color: this.NODE_COLORS[n.type] || '#64748b',
        type: n.type,
        subtitle: n.subtitle || '',
        metadata: n.metadata || {},
        connections: 0
      }
    }));

    // Count connections per node
    const connCount = {};
    for (const edge of data.edges) {
      connCount[edge.source] = (connCount[edge.source] || 0) + 1;
      connCount[edge.target] = (connCount[edge.target] || 0) + 1;
    }
    nodes.forEach(n => {
      n.data.connections = connCount[n.data.id] || 0;
    });

    const edges = data.edges.map(e => ({
      data: {
        id: e.id,
        source: e.source,
        target: e.target,
        type: e.type,
        weight: Math.max(0.5, e.weight * 3)
      }
    }));

    this.cy.add([...nodes, ...edges]);

    // Run force-directed layout
    if (this.currentView === 'force') {
      // Use WebWorker layout for smooth 60fps
      this.runWorkerLayout();
    } else if (this.currentView === 'tree') {
      this.applyTreeLayout();
    } else if (this.currentView === 'timeline') {
      this.applyTimelineLayout(data.nodes);
    }

    this.cy.fit();
    // Add ghost nodes at boundary
    const totalCount = data.meta ? data.meta.totalNodes : 0;
    this.addGhostNodes(totalCount);
  },

  addGhostNodes(totalNodeCount) {
    if (!this.cy) return;

    // Remove existing ghost nodes
    this.cy.nodes().forEach(n => {
      if (n.data('isGhost')) {
        n.remove();
      }
    });

    // Find nodes with edges to non-existent nodes
    const visibleIds = new Set(this.cy.nodes().map(n => n.id()));
    const ghostCandidates = new Map(); // nodeId -> count of missing connections

    this.cy.edges().forEach(e => {
      const src = e.source().id();
      const tgt = e.target().id();

      // If source is visible but target is not, source has ghost connections
      if (visibleIds.has(src) && !visibleIds.has(tgt)) {
        ghostCandidates.set(src, (ghostCandidates.get(src) || 0) + 1);
      }
      if (visibleIds.has(tgt) && !visibleIds.has(src)) {
        ghostCandidates.set(tgt, (ghostCandidates.get(tgt) || 0) + 1);
      }
    });

    // Add ghost indicators to nodes with many missing connections
    ghostCandidates.forEach((count, nodeId) => {
      if (count < 2) return; // Only show for nodes with 2+ ghost connections

      const node = this.cy.getElementById(nodeId);
      if (node.length === 0) return;

      // Add a small ghost indicator node connected to the main node
      const ghostId = `ghost_${nodeId}`;
      if (this.cy.getElementById(ghostId).length > 0) return;

      const pos = node.position();
      const ghostNode = {
        data: {
          id: ghostId,
          label: `+${count}`,
          fullLabel: `${count} more connections`,
          color: '#475569',
          type: 'ghost',
          isGhost: true,
          connections: count,
          ghostFor: nodeId
        },
        position: {
          x: pos.x + 40,
          y: pos.y - 20
        },
        group: 'nodes'
      };

      this.cy.add([ghostNode]);
      this.cy.add({
        data: {
          id: `ghost_edge_${nodeId}`,
          source: nodeId,
          target: ghostId,
          type: 'ghost_connection',
          weight: 0.5
        },
        group: 'edges'
      });
    });

    // Style ghost nodes
    this.cy.style()
      .selector('node[isGhost]')
      .style({
        'background-color': '#475569',
        'border-style': 'dashed',
        'border-width': 2,
        'border-color': '#64748b',
        'font-size': 10,
        'font-weight': 700,
        'color': '#8b8b9a',
        'text-outline-color': '#0a0a0f',
        'text-outline-width': 2,
        'width': 24,
        'height': 24,
        'shape': 'diamond'
      })
      .selector('edge[type = "ghost_connection"]')
      .style({
        'line-style': 'dashed',
        'line-color': '#475569',
        'opacity': 0.4,
        'width': 1
      })
      .update();
  },

  applyTreeLayout() {
    const nodes = this.cy.nodes();
    if (nodes.length === 0) return;

    // Store current positions
    const currentPositions = {};
    nodes.forEach(n => {
      currentPositions[n.id()] = { ...n.position() };
    });

    // Compute new tree positions
    const adj = {};
    nodes.forEach(n => adj[n.id()] = []);
    this.cy.edges().forEach(e => {
      const src = e.source().id();
      const tgt = e.target().id();
      if (adj[src]) adj[src].push(tgt);
      if (adj[tgt]) adj[tgt].push(src);
    });

    let rootId = nodes[0].id();
    let maxDegree = 0;
    nodes.forEach(n => {
      const d = n.degree();
      if (d > maxDegree) {
        maxDegree = d;
        rootId = n.id();
      }
    });

    const levels = {};
    const queue = [rootId];
    levels[rootId] = 0;

    while (queue.length > 0) {
      const curr = queue.shift();
      const level = levels[curr] + 1;
      const neighbors = adj[curr] || [];
      for (const nbr of neighbors) {
        if (levels[nbr] === undefined) {
          levels[nbr] = level;
          queue.push(nbr);
        }
      }
    }

    const byLevel = {};
    Object.entries(levels).forEach(([id, lvl]) => {
      if (!byLevel[lvl]) byLevel[lvl] = [];
      byLevel[lvl].push(id);
    });

    const levelHeight = 120;
    const centerX = this.cy.width() / 2;
    const newPositions = {};

    Object.entries(byLevel).forEach(([lvl, ids]) => {
      const y = parseInt(lvl) * levelHeight + 100;
      const totalWidth = ids.length * 120;
      ids.forEach((id, i) => {
        const x = centerX - totalWidth / 2 + i * 120 + 60;
        newPositions[id] = { x, y };
      });
    });

    // Animate nodes to new positions
    nodes.forEach(n => {
      const newPos = newPositions[n.id()];
      if (newPos) {
        n.animate({
          position: newPos,
          duration: 500,
          easing: 'ease-out-cubic'
        });
      }
    });

    this.cy.edges().style({ 'curve-style': 'straight' });
    this.cy.fit(50);
  },

  applyTimelineLayout(graphNodes) {
  // Sort by createdAt
  const sorted = [...graphNodes].sort((a, b) =>
    new Date(a.createdAt) - new Date(b.createdAt)
  );

  if (sorted.length === 0) return;

  const minTime = new Date(sorted[0].createdAt).getTime();
  const maxTime = new Date(sorted[sorted.length - 1].createdAt).getTime();
  const range = maxTime - minTime || 1;

  // Build edit chain adjacency (for edits with same tool_id, chain them)
  const chains = {};
  this.cy.edges().forEach(e => {
    const type = e.data('type');
    if (type === 'edited' || type === 'approved' || type === 'rejected') {
      const src = e.source().id();
      const tgt = e.target().id();
      // Group by some key to show chains
      const key = src.split('_').slice(0, 2).join('_'); // rough grouping
      if (!chains[key]) chains[key] = [];
      chains[key].push({ src, tgt, type });
    }
  });

  const nodeSpacing = 200;
  const bandHeight = 100;
  const lanes = 5;

  // Assign lanes to prevent overlap
  const laneAssignments = {};
  const laneEndTimes = new Array(lanes).fill(0);

  sorted.forEach((n, i) => {
    const node = this.cy.getElementById(n.id);
    if (node.length === 0) return;

    const time = new Date(n.createdAt).getTime();
    const x = 100 + ((time - minTime) / range) * (sorted.length * nodeSpacing * 0.5);

    // Find best lane (one with earliest end time that doesn't overlap)
    let bestLane = 0;
    let earliestEnd = laneEndTimes[0];
    for (let l = 1; l < lanes; l++) {
      if (laneEndTimes[l] < earliestEnd) {
        earliestEnd = laneEndTimes[l];
        bestLane = l;
      }
    }

    // Check if this would overlap with previous node in same lane
    const wouldOverlap = laneEndTimes[bestLane] > x - 80;
    if (wouldOverlap && lanes > 1) {
      // Try next available lane
      for (let l = 0; l < lanes; l++) {
        if (laneEndTimes[l] < x - 80) {
          bestLane = l;
          break;
        }
      }
    }

    const y = bestLane * bandHeight + 80;
    laneAssignments[n.id] = bestLane;
    laneEndTimes[bestLane] = x + 100;

    node.animate({
      position: { x, y },
      duration: 500,
      easing: 'ease-out-cubic'
    });
  });

  // Style edges for timeline (horizontal for same-user chains)
  this.cy.edges().animate({
    style: {
      'curve-style': 'straight',
      'line-style': 'dashed',
      'opacity': 0.3,
      'width': 1
    },
    duration: 300,
    fit: true
  });

  // Add time axis labels (create SVG overlay if needed, or just fit)
  this.cy.fit(50);
},

  bindEvents() {
    // Node click → open detail panel
    this.cy.on('tap', 'node', evt => {
      const node = evt.target;
      this.selectNode(node);
    });

    // Ghost node click → expand
    this.cy.on('tap', 'node[isGhost]', evt => {
      const ghost = evt.target;
      const targetId = ghost.data('ghostFor');
      const targetNode = this.cy.getElementById(targetId);
      if (targetNode.length > 0) {
        this.expandNode(targetNode);
      }
    });

    // Background tap → deselect
    this.cy.on('tap', evt => {
      if (evt.target === this.cy) {
        this.deselectNode();
      }
    });

    // Double-click node → expand
    this.cy.on('dbltap', 'node', evt => {
      this.expandNode(evt.target);
    });

    // Edge hover → show label
    this.cy.on('mouseover', 'edge', evt => {
      evt.target.style('text-opacity', 1);
      evt.target.style('text-background-opacity', 1);
    });

    this.cy.on('mouseout', 'edge', evt => {
      evt.target.style('text-opacity', 0);
      evt.target.style('text-background-opacity', 0);
    });

    // Search
    const searchInput = document.getElementById('graphSearch');
    const dropdown = document.getElementById('searchDropdown');
    let searchTimeout;
    searchInput.addEventListener('input', () => {
      clearTimeout(searchTimeout);
      const q = searchInput.value.trim();
      if (q.length < 2) {
        dropdown.innerHTML = '';
        dropdown.style.display = 'none';
        return;
      }
      searchTimeout = setTimeout(async () => {
        const res = await fetch(`/api/graph/search?q=${encodeURIComponent(q)}&limit=10`);
        const data = await res.json();
        this.renderSearchDropdown(data.results);
      }, 200);
    });

    searchInput.addEventListener('focus', () => {
      if (dropdown.children.length > 0) dropdown.style.display = 'block';
    });

    document.addEventListener('click', e => {
      if (!e.target.closest('.graph-search-container')) {
        dropdown.style.display = 'none';
      }
    });

    // View toggle
    document.querySelectorAll('.view-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.currentView = btn.dataset.view;
        if (this.currentView === 'tree') this.applyTreeLayout();
        else if (this.currentView === 'timeline') this.loadGraph(); // reload with timeline
        else this.applyForceLayout();
      });
    });

    // Reset button
    document.getElementById('resetBtn').addEventListener('click', () => {
      this.selectedNode = null;
      this.loadGraph();
    });

    // Expand button
    document.getElementById('expandBtn').addEventListener('click', () => {
      if (this.selectedNode) this.expandNode(this.cy.getElementById(this.selectedNode));
    });

    // Node panel close
    document.getElementById('nodePanelClose').addEventListener('click', () => {
      this.deselectNode();
    });

    // Mobile sidebar toggle
    const sidebarToggle = document.getElementById('sidebarToggle');
    const graphSidebar = document.getElementById('graphSidebar');
    if (sidebarToggle && graphSidebar) {
      sidebarToggle.addEventListener('click', () => {
        graphSidebar.classList.toggle('expanded');
      });
    }

    // Share button
    const shareBtn = document.getElementById('shareBtn');
    if (shareBtn) {
      shareBtn.addEventListener('click', () => {
        this.saveToHash();
        const url = window.location.href;
        navigator.clipboard.writeText(url).then(() => {
          this.showToast('Link copied to clipboard!', 'success');
        }).catch(() => {
          // Fallback
          const input = document.createElement('input');
          input.value = url;
          document.body.appendChild(input);
          input.select();
          document.execCommand('copy');
          input.remove();
          this.showToast('Link copied!', 'success');
        });
      });
    }

    // Depth buttons
    document.querySelectorAll('.depth-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.depth-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.filters.depth = parseInt(btn.dataset.depth);
        this.loadGraph();
      });
    });

    // Weight slider
    const weightSlider = document.getElementById('weightSlider');
    weightSlider.addEventListener('input', () => {
      this.filters.minWeight = parseFloat(weightSlider.value);
      document.getElementById('weightValue').textContent = weightSlider.value;
    });
    weightSlider.addEventListener('change', () => this.loadGraph());

    // Keyboard navigation
    document.addEventListener('keydown', evt => {
      if (!this.cy) return;

      // Escape → deselect
      if (evt.key === 'Escape') {
        this.deselectNode();
        this.keyNav.currentIndex = -1;
        this.keyNav.currentNodes = [];
        return;
      }

      // Only handle arrow navigation when graph has nodes
      const visibleNodes = this.cy.nodes();
      if (visibleNodes.length === 0) return;

      if (evt.key === 'ArrowRight' || evt.key === 'ArrowDown') {
        // Move to next connected node
        evt.preventDefault();
        if (this.keyNav.currentIndex === -1) {
          this.keyNav.currentIndex = 0;
          this.keyNav.currentNodes = visibleNodes;
        } else {
          this.keyNav.currentIndex = (this.keyNav.currentIndex + 1) % this.keyNav.currentNodes.length;
        }
        const nextNode = this.keyNav.currentNodes[this.keyNav.currentIndex];
        if (nextNode) {
          this.cy.nodes().unselect();
          this.selectNode(nextNode);
          this.cy.center(nextNode);
        }
      } else if (evt.key === 'ArrowLeft' || evt.key === 'ArrowUp') {
        // Move to previous connected node
        evt.preventDefault();
        if (this.keyNav.currentIndex === -1) {
          this.keyNav.currentIndex = this.keyNav.currentNodes.length - 1;
          this.keyNav.currentNodes = visibleNodes;
        } else {
          this.keyNav.currentIndex = this.keyNav.currentIndex === 0
            ? this.keyNav.currentNodes.length - 1
            : this.keyNav.currentIndex - 1;
        }
        const prevNode = this.keyNav.currentNodes[this.keyNav.currentIndex];
        if (prevNode) {
          this.cy.nodes().unselect();
          this.selectNode(prevNode);
          this.cy.center(prevNode);
        }
      }
    });
  },

  selectNode(node) {
    this.selectedNode = node.id();
    node.select();

    // Highlight connected edges
    node.connectedEdges().addClass('highlighted');

    // Populate panel
    const panel = document.getElementById('nodePanel');
    document.getElementById('nodeTitle').textContent = node.data('fullLabel');
    document.getElementById('nodeSubtitle').textContent = node.data('subtitle');
    document.getElementById('nodeTypeBadge').textContent = node.data('type').replace('_', ' ');
    document.getElementById('nodeTypeBadge').style.background = node.data('color');

    // Load connections (skip for ghost boundary nodes)
    if (!node.data('isGhost')) {
      this.loadNodeConnections(node.id(), node.data('type'));
    }

    panel.classList.remove('hidden');
    document.getElementById('expandBtn').disabled = false;
    this.saveToHash(); // <-- add this
  },

  deselectNode() {
    if (this.selectedNode) {
      this.cy.getElementById(this.selectedNode).unselect();
    }
    this.selectedNode = null;
    document.getElementById('nodePanel').classList.add('hidden');
    document.getElementById('expandBtn').disabled = true;
  },

  async expandNode(node) {
    const nodeId = node.id();
    try {
      const res = await fetch(`/api/graph?center=${encodeURIComponent(nodeId)}&depth=${this.filters.depth + 1}&limit=500`);
      const data = await res.json();

      // Filter out nodes that are already in the graph
      const existingIds = new Set(this.cy.nodes().map(n => n.id()));
      const newNodes = data.nodes.filter(n => !existingIds.has(n.id));
      const newEdges = data.edges.filter(e =>
        !existingIds.has(e.source) && !existingIds.has(e.target)
      );

      // Add new nodes
      const nodesToAdd = newNodes.map(n => ({
        data: {
          id: n.id,
          label: n.label.length > 20 ? n.label.substring(0, 18) + '…' : n.label,
          fullLabel: n.label,
          color: this.NODE_COLORS[n.type] || '#64748b',
          type: n.type,
          subtitle: n.subtitle || '',
          metadata: n.metadata || {},
          connections: 0
        }
      }));

      // Count connections for new nodes
      const connCount = {};
      for (const edge of [...data.edges]) {
        connCount[edge.source] = (connCount[edge.source] || 0) + 1;
        connCount[edge.target] = (connCount[edge.target] || 0) + 1;
      }
      nodesToAdd.forEach(n => {
        n.data.connections = connCount[n.data.id] || 0;
      });

      // Add new edges (only those connecting already-existing nodes)
      const existingEdges = new Set(this.cy.edges().map(e => e.id()));
      const edgesToAdd = data.edges
        .filter(e => existingIds.has(e.source) && existingIds.has(e.target) && !existingEdges.has(e.id))
        .map(e => ({
          data: {
            id: e.id,
            source: e.source,
            target: e.target,
            type: e.type,
            weight: Math.max(0.5, e.weight * 3)
          }
        }));

      if (nodesToAdd.length > 0) {
        this.cy.add(nodesToAdd);
      }
      if (edgesToAdd.length > 0) {
        this.cy.add(edgesToAdd);
      }

      // Run layout to reposition new nodes
      if (nodesToAdd.length > 0) {
        // Use WebWorker layout for smooth 60fps
        this.runWorkerLayout();
      }

      this.showToast(`Added ${nodesToAdd.length} new nodes`, 'success');
      this.saveToHash();
    } catch (err) {
      this.showToast('Failed to expand', 'error');
    }
  },

  async loadNodeConnections(nodeId, nodeType) {
    try {
      const res = await fetch(`/api/graph/node/${encodeURIComponent(nodeId)}`);
      const data = await res.json();
      const list = document.getElementById('connectionsList');
      const typeNames = {
        user: 'Users', submission: 'Tools', file: 'Files',
        ai_study: 'AI Studies', comment: 'Comments', category: 'Categories'
      };
      let html = '';
      for (const [type, count] of Object.entries(data.neighborCounts || {})) {
        html += `<div class="connection-item">
          <span class="connection-dot" style="background:${this.NODE_COLORS[type] || '#64748b'}"></span>
          <span class="connection-type">${typeNames[type] || type}</span>
          <span class="connection-count">${count}</span>
        </div>`;
      }
      list.innerHTML = html || '<p style="color:#8b8b9a;font-size:13px">No connections yet</p>';

      // Suggested connections for ai_entity nodes
      if (nodeType === 'ai_entity' && window.GraphIntegration) {
        const entityNode = this.cy.$('#' + CSS.escape(nodeId));
        const suggestions = window.GraphIntegration.findSuggestedConnections(this.cy, entityNode);
        if (suggestions && suggestions.length > 0) {
          const suggestionHtml = `
            <div class="node-panel-suggestions">
              <h3>Suggested Links</h3>
              <div class="suggestions-list">
                ${suggestions.map(s => `
                  <div class="suggestion-item">
                    <span class="suggestion-label" style="color:${s.color}">${s.label}</span>
                    <span class="suggestion-type">${s.type}</span>
                    <span class="suggestion-score">${s.score}%</span>
                    <button class="connect-btn" data-target="${s.nodeId}">Connect</button>
                  </div>
                `).join('')}
              </div>
            </div>
          `;
          list.insertAdjacentHTML('afterend', suggestionHtml);

          // Wire up connect buttons
          list.closest('.node-panel')?.querySelectorAll('.connect-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
              const targetId = btn.dataset.target;
              try {
                await fetch('/api/graph/relate', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    sourceId: nodeId,
                    targetId: targetId,
                    relationshipType: 'related_to'
                  })
                });
                btn.textContent = 'Connected';
                btn.disabled = true;
                this.loadGraph();
              } catch (err) {
                console.error('Failed to create connection:', err);
              }
            });
          });
        }
      }
    } catch (err) {
      document.getElementById('connectionsList').innerHTML = '<p style="color:#ff6b35">Failed to load</p>';
    }
  },

  renderSearchDropdown(results) {
    const dropdown = document.getElementById('searchDropdown');
    if (results.length === 0) {
      dropdown.innerHTML = '<div class="search-no-results">No results</div>';
      dropdown.style.display = 'block';
      return;
    }
    dropdown.innerHTML = results.map(r => `
      <div class="search-result" data-id="${r.id}" data-type="${r.type}">
        <span class="result-dot" style="background:${this.NODE_COLORS[r.type] || '#64748b'}"></span>
        <span class="result-label">${r.label}</span>
        <span class="result-type">${r.type}</span>
      </div>
    `).join('');
    dropdown.style.display = 'block';

    dropdown.querySelectorAll('.search-result').forEach(el => {
      el.addEventListener('click', () => {
        const id = el.dataset.id;
        const node = this.cy.getElementById(id);
        if (node.length > 0) {
          this.cy.center(node);
          this.cy.nodes().unselect();
          this.selectNode(node);
        }
        dropdown.style.display = 'none';
      });
    });
  },

  buildLegend() {
    const legend = document.getElementById('graphLegend');
    const types = ['user', 'submission', 'file', 'ai_study', 'comment', 'category'];
    const labels = ['User', 'Tool/Submission', 'File', 'AI Study', 'Comment', 'Category'];
    legend.innerHTML = types.map((t, i) => `
      <div class="legend-item">
        <span class="legend-dot" style="background:${this.NODE_COLORS[t]}"></span>
        <span class="legend-label">${labels[i]}</span>
      </div>
    `).join('');
  },

  buildTypeFilters() {
    const container = document.getElementById('typeFilters');
    const types = ['user', 'submission', 'file', 'ai_study', 'comment', 'category'];
    const labels = ['Users', 'Tools', 'Files', 'AI Studies', 'Comments', 'Categories'];
    container.innerHTML = types.map((t, i) => `
      <label class="filter-checkbox">
        <input type="checkbox" data-type="${t}" ${this.filters.types.has(t) ? 'checked' : ''}>
        <span class="legend-dot small" style="background:${this.NODE_COLORS[t]}"></span>
        <span>${labels[i]}</span>
      </label>
    `).join('');

    container.querySelectorAll('input').forEach(cb => {
      cb.addEventListener('change', () => {
        if (cb.checked) this.filters.types.add(cb.dataset.type);
        else this.filters.types.delete(cb.dataset.type);
        this.loadGraph();
      });
    });
  },

  async loadStats() {
    try {
      const res = await fetch('/api/graph/stats');
      const data = await res.json();
      const { stats } = data;
      document.getElementById('statUsers').textContent = stats.users || 0;
      document.getElementById('statSubmissions').textContent = stats.submissions || 0;
      document.getElementById('statFiles').textContent = stats.files || 0;
      document.getElementById('statAIStudies').textContent = stats.ai_study || 0;
      document.getElementById('statComments').textContent = stats.comment || 0;
      document.getElementById('statCategories').textContent = stats.category || 0;
    } catch (err) {
      // silently fail - stats are non-critical
    }
  },

  async loadAIStudies() {
    const section = document.getElementById('aiStudiesSection');
    const list = document.getElementById('aiStudiesList');
    if (!section || !list) return;

    section.style.display = 'block';

    try {
      const res = await fetch('/api/graph/studies/anonymous');
      const data = await res.json();
      const studies = data.studies || [];

      if (!studies || studies.length === 0) {
        list.innerHTML = '<div class="sidebar-empty">No studies yet. Study a file to see it here.</div>';
        return;
      }

      list.innerHTML = studies.map(study => `
        <div class="ai-study-item" data-file-id="${study.fileId}">
          <div class="ai-study-header">
            <span class="ai-study-label">${study.entities[0]?.label || 'Document'}</span>
            <span class="ai-study-count">${study.entities.length} entities</span>
          </div>
          <div class="ai-study-entities hidden">
            ${study.entities.map(e => `
              <span class="ai-entity-chip">${e.label}</span>
            `).join('')}
          </div>
        </div>
      `).join('');

      // Wire up expand/collapse
      list.querySelectorAll('.ai-study-header').forEach(header => {
        header.addEventListener('click', () => {
          const entities = header.nextElementSibling;
          entities.classList.toggle('hidden');
          header.classList.toggle('expanded');
        });
      });

      // Wire up click to inject
      list.querySelectorAll('.ai-study-item').forEach(item => {
        item.addEventListener('click', async (e) => {
          if (e.target.classList.contains('ai-entity-chip')) return;
          const fileId = item.dataset.fileId;
          const study = studies.find(s => s.fileId === fileId);
          if (study && window.GraphIntegration) {
            this.injectStudyNodes(study.entities, fileId, fileId);
          }
        });
      });
    } catch (err) {
      list.innerHTML = '<div class="sidebar-empty">Failed to load studies</div>';
    }
  },

  applyForceLayout() {
    if (this.currentView !== 'force') return;
    if (this.worker) {
      this.runWorkerLayout();
    } else {
      // Fallback to cose
      this.cy.layout({
        name: 'cose',
        animate: true,
        animationDuration: 500,
        animationEasing: 'ease-out-cubic',
        nodeRepulsion: 8000,
        idealEdgeLength: 100,
        edgeElasticity: 100,
        fit: true,
        padding: 50
      }).run();
    }
  },

  setupWorkerLayout() {
    if (this.worker) {
      this.worker.terminate();
    }

    this.worker = new Worker('/js/graph.worker.js');

    this.worker.onmessage = (e) => {
      const { type, positions, progress } = e.data;

      if (type === 'tick' || type === 'done') {
        // Apply positions to nodes
        positions.forEach(pos => {
          const node = this.cy.getElementById(pos.id);
          if (node.length > 0) {
            node.position(pos);
          }
        });

        if (type === 'done') {
          this.cy.fit(50);
          this.saveToHash();
        }
      }
    };

    this.worker.onerror = (err) => {
      console.error('Worker error:', err);
      // Fallback to regular layout
      this.applyForceLayout();
    };
  },

  runWorkerLayout() {
    if (!this.worker) this.setupWorkerLayout();

    const nodes = this.cy.nodes().map(n => ({
      id: n.id(),
      x: n.position().x,
      y: n.position().y,
      w: n.width() || 30,
      h: n.height() || 30
    }));

    const edges = this.cy.edges().map(e => ({
      id: e.id(),
      source: e.source().id(),
      target: e.target().id()
    }));

    this.worker.postMessage({
      type: 'init',
      data: {
        nodes,
        edges,
        config: {
          nodeRepulsion: 8000,
          idealEdgeLength: 100,
          edgeElasticity: 100,
          gravity: 0.25,
          numIter: 250
        }
      }
    });
  },

  showToast(message, type = 'info') {
    const container = document.getElementById('toastContainer');
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.animation = 'toast-in 0.3s ease reverse forwards';
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  },

  saveToHash() {
    if (!this.cy) return;
    const pan = this.cy.pan();
    const state = {
      types: [...this.filters.types],
      depth: this.filters.depth,
      minWeight: this.filters.minWeight,
      center: this.selectedNode,
      zoom: this.cy.zoom(),
      pan: { x: pan.x, y: pan.y },
      view: this.currentView
    };
    const hash = '#' + encodeURIComponent(JSON.stringify(state));
    history.replaceState(null, '', hash);
  },

  loadFromHash() {
    try {
      const hash = window.location.hash.slice(1);
      if (!hash) return;
      const state = JSON.parse(decodeURIComponent(hash));

      if (state.types) {
        this.filters.types = new Set(state.types);
        this.buildTypeFilters();
      }
      if (state.depth) {
        this.filters.depth = state.depth;
        // Update depth button UI
        document.querySelectorAll('.depth-btn').forEach(b => {
          b.classList.toggle('active', parseInt(b.dataset.depth) === state.depth);
        });
      }
      if (state.minWeight !== undefined) {
        this.filters.minWeight = state.minWeight;
        document.getElementById('weightSlider').value = state.minWeight;
        document.getElementById('weightValue').textContent = state.minWeight;
      }
      if (state.center) this.selectedNode = state.center;
      if (state.view) {
        this.currentView = state.view;
        // Update view toggle buttons
        document.querySelectorAll('.view-btn').forEach(b => {
          b.classList.toggle('active', b.dataset.view === state.view);
        });
      }
      if (state.zoom && this.cy) this.cy.zoom(state.zoom);
      if (state.pan && this.cy) this.cy.pan(state.pan);
    } catch (e) {
      // Invalid hash, ignore
    }
  }
};

document.addEventListener('DOMContentLoaded', () => {
  GraphModule.init();
});
