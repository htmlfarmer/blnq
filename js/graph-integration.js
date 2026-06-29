// js/graph-integration.js — shared integration module for AI study graph features
// Loaded on both /space (overlay) and /graph (injection) pages

window.GraphIntegration = {

  // Entity type to color mapping
  ENTITY_COLORS: {
    skill: '#a855f7',
    experience: '#00e5ff',
    education: '#00b4d8',
    certification: '#00ff88',
    other: '#64748b'
  },

  // Transform API entity format to Cytoscape node/edge format
  formatEntitiesForGraph(entities, fileId, fileLabel) {
    const nodes = [];
    const edges = [];

    // Central document root node
    const docNodeId = `doc_root_${fileId}`;
    nodes.push({
      data: {
        id: docNodeId,
        label: fileLabel || 'Document',
        type: 'file',
        color: '#00e5ff',
        isStudyRoot: true
      }
    });

    for (const entity of entities) {
      const entityId = `ai_entity:${entity.type}:${entity.label}`;
      nodes.push({
        data: {
          id: entityId,
          label: entity.label,
          type: 'ai_entity',
          entityType: entity.type,
          color: this.ENTITY_COLORS[entity.type] || this.ENTITY_COLORS.other,
          weight: entity.weight || 0.5
        }
      });
      edges.push({
        data: {
          id: `edge_${docNodeId}_${entityId}`,
          source: docNodeId,
          target: entityId,
          type: 'ai_extracted_from'
        }
      });
    }
    return { nodes, edges };
  },

  // Create a mini Cytoscape instance for the overlay panel
  createOverlayCytoscape(container, nodes, edges) {
    const cy = cytoscape({
      container,
      elements: [...nodes, ...edges],
      style: [
        {
          selector: 'node',
          style: {
            'background-color': 'data(color)',
            'label': 'data(label)',
            'color': '#ffffff',
            'font-size': 10,
            'font-family': 'Inter, sans-serif',
            'text-valign': 'bottom',
            'text-margin-y': 4,
            'width': 20,
            'height': 20
          }
        },
        {
          selector: 'node[isStudyRoot]',
          style: {
            'width': 28,
            'height': 28,
            'shape': 'roundrectangle',
            'font-size': 11,
            'font-weight': 600
          }
        },
        {
          selector: 'edge',
          style: {
            'width': 1.5,
            'line-color': '#475569',
            'curve-style': 'bezier',
            'target-arrow-shape': 'triangle',
            'target-arrow-color': '#475569',
            'arrow-scale': 0.8
          }
        }
      ],
      layout: { name: 'cose', animate: true, animationDuration: 500 }
    });
    return cy;
  },

  // Inject entity nodes into an existing Cytoscape instance
  injectIntoCytoscape(cy, nodes, edges) {
    if (!cy) return;
    // Remove ghost placeholder nodes at the file boundary
    cy.nodes('[isGhost]').remove();

    // Add new nodes with pop animation
    cy.add([...nodes, ...edges]);

    // Animate new nodes
    const newNodes = cy.nodes().filter(n => n.data('isStudyRoot'));
    newNodes.once('layoutstop', () => {
      cy.nodes().not(newNodes).not('edge').filter((i, n) => {
        return nodes.some(node => node.data.id === n.id());
      }).animate({
        style: { 'width': n => n.data('width') || 20, 'height': n => n.data('height') || 20 },
        duration: 300,
        easing: 'ease-out-back'
      });
    });

    // Partial re-layout
    cy.layout({
      name: 'cose',
      animate: true,
      animationDuration: 800,
      nodeRepulsion: 8000,
      idealEdgeLength: 80
    }).run();
  },

  // Find suggested connections between a new entity node and existing graph nodes
  findSuggestedConnections(cy, entityNode) {
    if (!cy || !entityNode) return [];
    const entityLabel = entityNode.data('label') || '';
    const entityWords = entityLabel.toLowerCase().split(/\s+/);
    const suggestions = [];

    cy.nodes().not(entityNode).not('edge').forEach(existingNode => {
      const existingLabel = existingNode.data('label') || '';
      const existingWords = existingLabel.toLowerCase().split(/\s+/);

      // Jaccard-like keyword overlap
      const common = entityWords.filter(w => w.length > 2 && existingWords.includes(w));
      if (common.length === 0) return;

      const score = common.length / Math.max(entityWords.length, existingWords.length);
      if (score > 0.2) {
        suggestions.push({
          nodeId: existingNode.id(),
          label: existingLabel,
          type: existingNode.data('type'),
          color: existingNode.data('color'),
          score: Math.round(score * 100),
          commonWords: common
        });
      }
    });

    return suggestions.sort((a, b) => b.score - a.score).slice(0, 5);
  }
};
