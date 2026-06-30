/**
 * SpaceModule - Upload Zone & File Management
 * Handles drag-drop uploads, file list rendering, study modal, and API interactions
 */

const SpaceModule = {
  files: [],
  lastStudyUsername: '',
  lastStudyFilename: '',

  init() {
    this.setupDropZone();
    this.loadFiles();
  },

  setupDropZone() {
    const zone = document.querySelector('.space-upload-zone');
    const input = document.querySelector('.space-file-input');

    if (!zone || !input) return;

    // Click handler to trigger file input
    zone.addEventListener('click', () => {
      input.click();
    });

    // Dragover handler
    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.classList.add('dragover');
    });

    // Dragleave handler
    zone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      zone.classList.remove('dragover');
    });

    // Drop handler
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      zone.classList.remove('dragover');
      const files = e.dataTransfer.files;
      if (files.length > 0) {
        this.uploadFiles(files);
      }
    });

    // File input change handler
    input.addEventListener('change', (e) => {
      const files = e.target.files;
      if (files.length > 0) {
        this.uploadFiles(files);
        input.value = ''; // Reset for same file selection
      }
    });
  },

  async uploadFiles(files) {
    const zone = document.querySelector('.space-upload-zone');
    const progress = document.querySelector('.space-progress');
    const progressBar = document.querySelector('.space-progress-bar');

    if (!zone || !progress || !progressBar) return;

    // Show uploading state
    zone.classList.add('uploading');
    progress.style.display = 'block';
    progressBar.style.width = '0%';

    const totalFiles = files.length;
    let completedFiles = 0;

    for (const file of files) {
      const formData = new FormData();
      formData.append('file', file);

      try {
        await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();

          xhr.upload.addEventListener('progress', (e) => {
            if (e.lengthComputable) {
              const fileProgress = (e.loaded / e.total) * 100;
              const overallProgress = ((completedFiles + (fileProgress / 100)) / totalFiles) * 100;
              progressBar.style.width = `${overallProgress}%`;
            }
          });

          xhr.addEventListener('load', () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              try {
                const response = JSON.parse(xhr.responseText);
                this.files.push(response.file || response);
                completedFiles++;
                progressBar.style.width = `${(completedFiles / totalFiles) * 100}%`;

                // Trigger background analysis for knowledge graph
                const uploadedFile = response.file || response;
                if (uploadedFile && uploadedFile.id) {
                  this.triggerGraphAnalysis(uploadedFile.id, uploadedFile.username || '', uploadedFile.filename || uploadedFile.name);
                }

                resolve();
              } catch (e) {
                completedFiles++;
                progressBar.style.width = `${(completedFiles / totalFiles) * 100}%`;
                resolve(); // Treat as success if response isn't JSON
              }
            } else {
              reject(new Error(`Upload failed: ${xhr.status}`));
            }
          });

          xhr.addEventListener('error', () => {
            reject(new Error('Network error during upload'));
          });

          xhr.addEventListener('timeout', () => {
            reject(new Error('Upload timed out'));
          });

          xhr.open('POST', '/api/space/upload');
          xhr.send(formData);
        });
      } catch (error) {
        this.showToast(`Failed to upload ${file.name}: ${error.message}`, 'error');
        zone.classList.add('error');
        setTimeout(() => zone.classList.remove('error'), 2000);
      }
    }

    // Reset state
    zone.classList.remove('uploading');
    setTimeout(() => {
      progress.style.display = 'none';
    }, 500);

    this.renderFileList();

    if (completedFiles > 0) {
      this.showToast('File uploaded!', 'success');
    }
  },

  async triggerGraphAnalysis(fileId, username, filename) {
    // Show "mapping" toast
    this.showToast('Mapping connections...', 'info');

    try {
      // Fetch file content
      const contentRes = await fetch(`/api/space/${encodeURIComponent(username)}/${encodeURIComponent(filename)}/study`);
      if (!contentRes.ok) throw new Error('Failed to fetch content');

      const contentData = await contentRes.json();
      const content = contentData.content || '';

      // Send to analysis endpoint
      const analyzeRes = await fetch('/api/study/analyze-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId, username, filename, content })
      });

      if (!analyzeRes.ok) throw new Error('Analysis failed');

      const result = await analyzeRes.json();

      // Show success with link to view graph
      this.showToast(`Analysis complete! Found ${result.entities?.length || 0} entities and ${result.connections?.length || 0} connections`, 'success');

      // If entities found, trigger graph injection
      if (result.entities && result.entities.length > 0) {
        // Queue for graph page to pick up
        const msg = {
          type: 'STUDY_COMPLETE',
          entities: result.entities,
          fileId: result.nodeId || `file_${fileId}`,
          fileName: filename
        };
        const queue = JSON.parse(sessionStorage.getItem('study_complete_queue') || '[]');
        queue.push(msg);
        sessionStorage.setItem('study_complete_queue', JSON.stringify(queue));
        window.dispatchEvent(new StorageEvent('storage', { key: 'study_complete_queue', newValue: JSON.stringify(queue) }));
        window.postMessage(msg, '*');
      }
    } catch (err) {
      console.warn('Graph analysis failed:', err);
      // Silent failure - don't interrupt user experience
    }
  },

  async loadFiles() {
    try {
      const response = await fetch('/api/space/files');

      if (!response.ok) {
        throw new Error(`Failed to load files: ${response.status}`);
      }

      const data = await response.json();
      this.files = Array.isArray(data) ? data : (data.files || []);
      this.renderFileList();
    } catch (error) {
      this.showToast('Failed to load files', 'error');
      this.renderFileList(); // Show empty state
    }
  },

  renderFileList() {
    const container = document.querySelector('.space-file-list');
    if (!container) return;

    if (this.files.length === 0) {
      container.innerHTML = `
        <div class="space-empty-message" style="text-align: center; padding: 40px 20px; color: var(--text-secondary, #8b8b9a);">
          No files uploaded yet. Drag and drop files or click to upload.
        </div>
      `;
      return;
    }

    const html = this.files.map(file => {
      const icon = this.getFileIcon(file.filename || file.name);
      const name = this.escapeHtml(file.filename || file.name);
      const size = this.formatSize(file.size || 0);
      const isPublic = file.is_public;
      const id = file.id;

      return `
        <div class="space-file-card" data-id="${id}">
          <span class="space-file-icon">${icon}</span>
          <div class="space-file-info">
            <a href="/api/space/files/${id}/download" class="space-file-name" target="_blank">${name}</a>
            <span class="space-file-meta" style="color: var(--text-secondary, #8b8b9a); font-size: 12px;">
              ${size}
            </span>
            <span class="space-file-badge ${isPublic ? 'public' : 'private'}">
              ${isPublic ? 'Public' : 'Private'}
            </span>
          </div>
          <div class="space-file-actions">
            <button class="space-btn toggle" onclick="SpaceModule.togglePublic(${id}, ${!isPublic})">
              ${isPublic ? 'Make Private' : 'Make Public'}
            </button>
            <button class="space-btn study" onclick="SpaceModule.studyFile('${this.escapeHtml(file.username || '')}', '${name}')">
              Study
            </button>
            <button class="space-btn delete" onclick="SpaceModule.deleteFile(${id})">
              Delete
            </button>
          </div>
        </div>
      `;
    }).join('');

    container.innerHTML = html;
  },

  getFileIcon(filename) {
    const ext = (filename || '').split('.').pop().toLowerCase();
    const icons = {
      pdf: '📄',
      doc: '📝', docx: '📝',
      txt: '📃',
      md: '📋',
      jpg: '🖼️', jpeg: '🖼️', png: '🖼️', gif: '🖼️', webp: '🖼️',
      mp3: '🎵', wav: '🎵', ogg: '🎵',
      mp4: '🎬', mov: '🎬', avi: '🎬',
      zip: '📦', tar: '📦', gz: '📦', rar: '📦',
      js: '📜', ts: '📜', py: '🐍', rb: '💎', go: '🔧',
      html: '🌐', css: '🎨', json: '📋'
    };
    return icons[ext] || '📁';
  },

  async togglePublic(id, makePublic) {
    try {
      const response = await fetch(`/api/space/files/${id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ is_public: makePublic })
      });

      if (!response.ok) {
        throw new Error(`Failed to update: ${response.status}`);
      }

      // Update local file
      const file = this.files.find(f => f.id === id);
      if (file) {
        file.is_public = makePublic;
      }

      this.renderFileList();
      this.showToast(`File is now ${makePublic ? 'public' : 'private'}`, 'success');
    } catch (error) {
      this.showToast('Failed to update visibility', 'error');
    }
  },

  async studyFile(username, filename) {
    this.lastStudyUsername = username;
    this.lastStudyFilename = filename;
    const modal = document.querySelector('.space-modal-overlay');
    if (!modal) return;

    // Show modal with loading state
    modal.classList.add('active');
    this.showStudyLoading();

    try {
      // Get file content
      const response = await fetch(`/api/space/${encodeURIComponent(username)}/${encodeURIComponent(filename)}/study`);

      if (!response.ok) {
        throw new Error(`Failed to load file: ${response.status}`);
      }

      const data = await response.json();
      const content = data.content || data;

      // Display content preview
      this.showStudyContent(content);

      // Send to AI analysis via streaming Ollama endpoint
      try {
        let fullResponse = '';
        const streamResponse = await fetch('/api/study/stream', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ content, filename, username })
        });

        if (!streamResponse.ok) {
          throw new Error('Stream request failed');
        }

        const reader = streamResponse.body.getReader();
        const decoder = new TextDecoder();

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          const lines = chunk.split('\n').filter(l => l.trim());

          for (const line of lines) {
            try {
              const parsed = JSON.parse(line);
              if (parsed.text) {
                fullResponse += parsed.text;
                // Live update placeholder with accumulating text
                const placeholder = document.getElementById('study-result-placeholder');
                if (placeholder) {
                  placeholder.innerHTML = `<strong>AI Analysis:</strong>\n\n${this.escapeHtml(fullResponse)}`;
                }
              }
              if (parsed.error) {
                console.warn('Stream error:', parsed.error);
              }
            } catch (e) {
              // Skip malformed JSON lines
            }
          }
        }

        // Extract entities from fullResponse - more robust regex that handles code blocks
        let entities = [];
        // Try multiple patterns: plain JSON, JSON in code blocks, or JSON after text
        const patterns = [
          /\{"entities":\[[\s\S]*?\]\}/,  // Plain JSON
          /```(?:json)?\s*\n?(\{"entities":\[[\s\S]*?\]\})\n?```/,  // JSON in code block
          /entities\s*:\s*(\[[\s\S]*?\])/  // Just the entities array
        ];
        for (const pattern of patterns) {
          const match = fullResponse.match(pattern);
          if (match) {
            try {
              const jsonStr = match[1] || match[0];
              // Try to parse the full match or the captured group
              let parsed = null;
              try {
                parsed = JSON.parse(jsonStr);
              } catch {
                // Try wrapping in braces if we only got the array
                if (jsonStr.startsWith('[')) {
                  parsed = JSON.parse(`{"entities":${jsonStr}}`);
                }
              }
              if (parsed && parsed.entities) {
                entities = parsed.entities;
                console.log('Extracted entities:', entities.length);
                break;
              } else if (parsed && Array.isArray(parsed)) {
                entities = parsed;
                console.log('Extracted entities from array:', entities.length);
                break;
              }
            } catch (e) {
              console.warn('Entity parse attempt failed:', e);
            }
          }
        }
        if (entities.length === 0) {
          console.log('No entities extracted. Response preview:', fullResponse.slice(-500));
        }
        this.lastStudyEntities = entities;
        this.lastStudyFileId = data.id || null;

        this.showStudyResult(fullResponse);
      } catch (aiError) {
        this.showStudyError('AI analysis failed. Content is still displayed above.');
      }
    } catch (error) {
      this.showStudyError(this.escapeHtml(error.message));
    }
  },

  showStudyLoading() {
    const body = document.querySelector('.space-modal-body');
    if (body) {
      body.innerHTML = `
        <div class="space-study-loading">Loading file content and analyzing<span>.</span><span>.</span><span>.</span></div>
      `;
    }
  },

  showStudyContent(content) {
    const body = document.querySelector('.space-modal-body');
    if (body) {
      const preview = content.length > 2000 ? content.substring(0, 2000) + '...' : content;
      body.innerHTML = `
        <div class="space-study-layout">
          <div class="space-study-main">
            <h3 style="color: var(--text-primary, #fff); margin-bottom: 12px;">File Content Preview</h3>
            <div class="space-study-content">${this.escapeHtml(preview)}</div>
            <div class="space-study-result" id="study-result-placeholder">Waiting for AI analysis...</div>
          </div>
          <div class="space-study-graph-panel hidden" id="studyGraphPanel">
            <div class="study-graph-header">
              <span>Knowledge Graph</span>
              <button class="study-graph-toggle" id="studyGraphToggle">−</button>
            </div>
            <div class="study-graph-canvas" id="studyGraphCanvas"></div>
            <div class="study-graph-actions">
              <button class="space-btn" id="viewOnGraphBtn">View on Main Map</button>
            </div>
          </div>
        </div>
      `;
    }
  },

  showStudyResult(result) {
    const placeholder = document.getElementById('study-result-placeholder');
    if (placeholder) {
      placeholder.innerHTML = `<strong>AI Analysis:</strong>\n\n${this.escapeHtml(typeof result === 'string' ? result : JSON.stringify(result, null, 2))}`;
      placeholder.classList.add('space-study-result');
      placeholder.style.display = 'block';
    }
    this.showToast('Study complete', 'success');

    // Show knowledge graph overlay if entities were extracted
    if (this.lastStudyEntities && this.lastStudyEntities.length > 0) {
      const panel = document.getElementById('studyGraphPanel');
      const canvas = document.getElementById('studyGraphCanvas');
      if (panel && canvas) {
        if (!window.GraphIntegration && !this._graphIntegrationLoading) {
          // Load the integration script only once
          this._graphIntegrationLoading = true;
          const script = document.createElement('script');
          script.src = '/js/graph-integration.js';
          script.onload = () => {
            this._graphIntegrationLoading = false;
            this._renderStudyOverlay();
          };
          script.onerror = () => {
            this._graphIntegrationLoading = false;
            console.warn('Failed to load graph-integration.js');
          };
          document.head.appendChild(script);
        } else if (window.GraphIntegration) {
          this._renderStudyOverlay();
        }
      }

      // Wire up collapse toggle (once per modal open)
      const toggleBtn = document.getElementById('studyGraphToggle');
      if (toggleBtn && !this._toggleBtnBound) {
        this._toggleBtnBound = true;
        toggleBtn.addEventListener('click', () => {
          const panel = document.getElementById('studyGraphPanel');
          const canvas = document.getElementById('studyGraphCanvas');
          if (!panel) return;
          const isCollapsed = panel.classList.contains('collapsed');
          if (isCollapsed) {
            panel.classList.remove('collapsed');
            if (canvas) canvas.style.display = 'block';
            toggleBtn.textContent = '−';
          } else {
            panel.classList.add('collapsed');
            if (canvas) canvas.style.display = 'none';
            toggleBtn.textContent = '+';
          }
        });
      }
    }

    if (this.lastStudyEntities && this.lastStudyEntities.length > 0) {
      const msg = {
        type: 'STUDY_COMPLETE',
        entities: this.lastStudyEntities,
        fileId: this.lastStudyFileId || null,
        fileName: this.lastStudyFilename || ''
      };
      // Queue for cross-tab delivery
      const queue = JSON.parse(sessionStorage.getItem('study_complete_queue') || '[]');
      queue.push(msg);
      sessionStorage.setItem('study_complete_queue', JSON.stringify(queue));
      window.dispatchEvent(new StorageEvent('storage', { key: 'study_complete_queue', newValue: JSON.stringify(queue) }));
      window.postMessage(msg, '*');
    }
  },

  retryStudy() {
    if (this.lastStudyUsername && this.lastStudyFilename) {
      this.studyFile(this.lastStudyUsername, this.lastStudyFilename);
    }
  },

  _renderStudyOverlay() {
    const panel = document.getElementById('studyGraphPanel');
    const canvas = document.getElementById('studyGraphCanvas');
    if (!panel || !canvas || !this.lastStudyEntities) return;

    panel.classList.remove('hidden');
    const formatted = window.GraphIntegration.formatEntitiesForGraph(
      this.lastStudyEntities,
      this.lastStudyFileId || 'unknown',
      this.lastStudyFilename || 'Document'
    );
    window._studyOverlayCy = window.GraphIntegration.createOverlayCytoscape(canvas, formatted.nodes, formatted.edges);

    // Persist entities to graph_relations
    if (this.lastStudyFileId) {
      fetch('/api/graph/study-entities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileId: this.lastStudyFileId,
          fileName: this.lastStudyFilename,
          username: this.lastStudyUsername,
          entities: this.lastStudyEntities
        })
      }).catch(err => console.warn('Failed to persist study entities:', err));
    }

    const viewBtn = document.getElementById('viewOnGraphBtn');
    if (viewBtn) {
      viewBtn.addEventListener('click', () => {
        const fileId = this.lastStudyFileId;
        if (!fileId) return;

        // Build the graph node ID (file IDs are stored as 'file_<id>' in graph)
        const graphNodeId = fileId.startsWith('file_') ? fileId : `file_${fileId}`;

        // Queue entities in sessionStorage for the graph page to process on load
        const msg = {
          type: 'STUDY_COMPLETE',
          entities: this.lastStudyEntities,
          fileId: graphNodeId,
          fileName: this.lastStudyFilename
        };
        const queue = JSON.parse(sessionStorage.getItem('study_complete_queue') || '[]');
        queue.push(msg);
        sessionStorage.setItem('study_complete_queue', JSON.stringify(queue));

        // Navigate to /graph centered on this file, with entities queued for injection
        window.open(`/graph#${encodeURIComponent(JSON.stringify({ center: graphNodeId }))}`, '_blank');
      });
    }
  },

  showStudyError(message) {
    const body = document.querySelector('.space-modal-body');
    if (body) {
      body.innerHTML = `
        <div class="space-study-error">
          <strong>Error:</strong> ${message}
        </div>
        <button class="space-btn retry" onclick="SpaceModule.retryStudy()">Retry</button>
      `;
    }
  },

  async deleteFile(id) {
    if (!confirm('Are you sure you want to delete this file?')) {
      return;
    }

    try {
      const response = await fetch(`/api/space/files/${id}`, {
        method: 'DELETE'
      });

      if (!response.ok) {
        throw new Error(`Failed to delete: ${response.status}`);
      }

      // Remove from local files
      this.files = this.files.filter(f => f.id !== id);
      this.renderFileList();
      this.showToast('File deleted successfully', 'success');
    } catch (error) {
      this.showToast('Failed to delete file', 'error');
    }
  },

  formatSize(bytes) {
    if (bytes === 0 || bytes === undefined) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return parseFloat((bytes / Math.pow(1024, i)).toFixed(2)) + ' ' + units[i];
  },

  escapeHtml(text) {
    if (text === null || text === undefined) return '';
    const div = document.createElement('div');
    div.textContent = String(text);
    return div.innerHTML;
  },

  showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    document.body.appendChild(toast);

    setTimeout(() => {
      toast.style.animation = 'toast-in 0.3s ease reverse forwards';
      setTimeout(() => {
        toast.remove();
      }, 300);
    }, 3000);
  },

  closeModal() {
    const modal = document.querySelector('.space-modal-overlay');
    if (modal) {
      modal.classList.remove('active');
    }
  }
};

// Initialize on DOM ready
document.addEventListener('DOMContentLoaded', () => {
  // Setup modal close handlers
  const modal = document.querySelector('.space-modal-overlay');
  if (modal) {
    const closeBtn = modal.querySelector('.space-modal-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        SpaceModule.closeModal();
      });
    }

    // Close on overlay click
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        SpaceModule.closeModal();
      }
    });

    // Close on Escape key
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modal.classList.contains('active')) {
        SpaceModule.closeModal();
      }
    });
  }

  // Initialize SpaceModule
  SpaceModule.init();
});