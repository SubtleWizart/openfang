// OpenFang Chat Page — Agent chat with markdown + streaming
'use strict';

function chatPage() {
  var msgId = 0;
  return {
    currentAgent: null,
    messages: [],
    inputText: '',
    sending: false,
    activeTurn: null,    // { turnId, messageId, cron } for the current chat turn
    cronTurns: {},       // turnId -> { turnId, messageId, cron, jobId }
    messageQueue: [],    // Queue for messages sent while streaming
    thinkingMode: 'off', // 'off' | 'on' | 'stream'
    _wsAgent: null,
    showSlashMenu: false,
    slashFilter: '',
    slashIdx: 0,
    attachments: [],
    dragOver: false,
    contextPressure: 'low', // green/yellow/orange/red indicator
    _typingTimeout: null,
    // Multi-session state
    sessions: [],
    sessionsOpen: false,
    searchOpen: false,
    searchQuery: '',
    // Voice recording state
    recording: false,
    _mediaRecorder: null,
    _audioChunks: [],
    recordingTime: 0,
    _recordingTimer: null,
    // Model autocomplete state
    showModelPicker: false,
    modelPickerList: [],
    modelPickerFilter: '',
    modelPickerIdx: 0,
    // Model switcher dropdown
    showModelSwitcher: false,
    modelSwitcherFilter: '',
    modelSwitcherProviderFilter: '',
    modelSwitcherIdx: 0,
    modelSwitching: false,
    _modelCache: null,
    _modelCacheTime: 0,
    slashCommands: [], // Loaded dynamically with i18n in init()
    _slashCommandsLoaded: false,
    tokenCount: 0,

    // ── Tip Bar ──
    tipIndex: 0,
    tips: [],
    _tipsInitialized: false,
    tipTimer: null,
    get currentTip() {
      if (localStorage.getItem('of-tips-off') === 'true') return '';
      if (!this._tipsInitialized) {
        var t = typeof window.t === 'function' ? window.t : function(s) { return s; };
        this.tips = [
          t('tips.commands'),
          t('tips.think'),
          t('tips.focus'),
          'Drag files to attach',
          '/model to switch models',
          '/context to check usage',
          '/verbose off to hide tool details'
        ];
        this._tipsInitialized = true;
      }
      return this.tips[this.tipIndex % this.tips.length] || '';
    },
    dismissTips: function() { localStorage.setItem('of-tips-off', 'true'); },
    startTipCycle: function() {
      var self = this;
      if (this.tipTimer) clearInterval(this.tipTimer);
      this.tipTimer = setInterval(function() {
        self.tipIndex = (self.tipIndex + 1) % self.tips.length;
      }, 30000);
    },

    // ── Turn routing ──
    _newTurnId: function() {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
      return 'turn-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    },

    _findMessageById: function(id) {
      if (id === null || id === undefined) return null;
      for (var i = 0; i < this.messages.length; i++) {
        if (this.messages[i].id === id) return this.messages[i];
      }
      return null;
    },

    _turnForEvent: function(data) {
      if (data && data.source === 'cron') {
        var tid = data.turn_id || ('cron-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
        if (!this.cronTurns[tid]) {
          this.cronTurns[tid] = { turnId: tid, messageId: null, cron: true, jobId: data.job_id };
        }
        return this.cronTurns[tid];
      }
      if (!this.activeTurn) {
        this.activeTurn = {
          turnId: (data && data.turn_id) || this._newTurnId(),
          messageId: null,
          cron: false
        };
      }
      return this.activeTurn;
    },

    _ensureTurnMessage: function(turn, text, thinking) {
      var msg = this._findMessageById(turn.messageId);
      if (msg) return msg;
      var id = ++msgId;
      msg = {
        id: id,
        role: 'agent',
        text: text || '',
        meta: '',
        thinking: !!thinking,
        streaming: true,
        tools: [],
        ts: Date.now(),
        _turnId: turn.turnId
      };
      this.messages.push(msg);
      turn.messageId = id;
      // Scheduled (cron) turns must not yank the user's view while they are
      // reading or chatting; they still append when the user scrolls down.
      if (!turn.cron) this.scrollToBottom();
      return msg;
    },

    _turnMessages: function(turn) {
      var out = [];
      for (var i = 0; i < this.messages.length; i++) {
        var m = this.messages[i];
        if (m.role === 'agent' && m._turnId === turn.turnId) out.push(m);
      }
      return out;
    },

    _removeTurnTransients: function(turn, keepId) {
      for (var i = this.messages.length - 1; i >= 0; i--) {
        var m = this.messages[i];
        if (m.id === keepId) continue;
        if (m._turnId === turn.turnId && (m.thinking || m.streaming)) {
          this.messages.splice(i, 1);
        }
      }
    },

    _clearTurn: function(turn) {
      if (!turn) return;
      if (turn.cron) {
        delete this.cronTurns[turn.turnId];
      } else if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
    },

    _findTool: function(msg, data) {
      if (!msg || !msg.tools) return -1;
      var id = data && data.id ? String(data.id) : '';
      if (id) {
        for (var i = 0; i < msg.tools.length; i++) {
          if (msg.tools[i]._serverId === id) return i;
        }
      }
      for (var j = msg.tools.length - 1; j >= 0; j--) {
        if (msg.tools[j].name === data.tool && msg.tools[j].running) return j;
      }
      return -1;
    },

    // Backward compat helper
    get thinkingEnabled() { return this.thinkingMode !== 'off'; },

    // Context pressure dot color
    get contextDotColor() {
      switch (this.contextPressure) {
        case 'critical': return '#ef4444';
        case 'high': return '#f97316';
        case 'medium': return '#eab308';
        default: return '#22c55e';
      }
    },

    get modelDisplayName() {
      if (!this.currentAgent) return '';
      var name = this.currentAgent.model_name || '';
      var short = name.replace(/-\d{8}$/, '');
      return short.length > 24 ? short.substring(0, 22) + '\u2026' : short;
    },

    get switcherProviders() {
      var seen = {};
      (this._modelCache || []).forEach(function(m) { seen[m.provider] = true; });
      return Object.keys(seen).sort();
    },

    get filteredSwitcherModels() {
      var models = this._modelCache || [];
      var provFilter = this.modelSwitcherProviderFilter;
      var textFilter = this.modelSwitcherFilter ? this.modelSwitcherFilter.toLowerCase() : '';
      if (!provFilter && !textFilter) return models;
      return models.filter(function(m) {
        if (provFilter && m.provider !== provFilter) return false;
        if (textFilter) {
          return m.id.toLowerCase().indexOf(textFilter) !== -1 ||
                 (m.display_name || '').toLowerCase().indexOf(textFilter) !== -1 ||
                 m.provider.toLowerCase().indexOf(textFilter) !== -1;
        }
        return true;
      });
    },

    get groupedSwitcherModels() {
      var filtered = this.filteredSwitcherModels;
      var groups = {}, order = [];
      filtered.forEach(function(m) {
        if (!groups[m.provider]) { groups[m.provider] = []; order.push(m.provider); }
        groups[m.provider].push(m);
      });
      return order.map(function(p) {
        return { provider: p.charAt(0).toUpperCase() + p.slice(1), models: groups[p] };
      });
    },

    init() {
      var self = this;

      // Initialize slash commands with i18n
      this.initSlashCommands();

      // Start tip cycle
      this.startTipCycle();

      // Fetch dynamic commands from server
      this.fetchCommands();

      // Observe DOM for new messages and render LaTeX
      this._latexObserver = new MutationObserver(function(mutations) {
        mutations.forEach(function(mutation) {
          mutation.addedNodes.forEach(function(node) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              var bubbles = node.querySelector ? node.querySelectorAll('.message-bubble') : [];
              if (node.classList && node.classList.contains('message-bubble')) {
                bubbles = [node];
              }
              bubbles.forEach(function(bubble) {
                if (bubble.textContent && hasLatexDelimiters(bubble.textContent)) {
                  renderLatex(bubble);
                }
              });
            }
          });
        });
      });
      this._latexObserver.observe(document.getElementById('messages') || document.body, {
        childList: true,
        subtree: true
      });

      // Ctrl+/ keyboard shortcut
      document.addEventListener('keydown', function(e) {
        if ((e.ctrlKey || e.metaKey) && e.key === '/') {
          e.preventDefault();
          var input = document.getElementById('msg-input');
          if (input) { input.focus(); self.inputText = '/'; }
        }
        // Ctrl+M for model switcher
        if ((e.ctrlKey || e.metaKey) && e.key === 'm' && self.currentAgent) {
          e.preventDefault();
          self.toggleModelSwitcher();
        }
        // Ctrl+F for chat search
        if ((e.ctrlKey || e.metaKey) && e.key === 'f' && self.currentAgent) {
          e.preventDefault();
          self.toggleSearch();
        }
      });

      // Load session + session list when agent changes
      this.$watch('currentAgent', function(agent) {
        if (agent) {
          self.loadSession(agent.id);
          self.loadSessions(agent.id);
        }
      });

      // Check for pending agent from Agents page (set before chat mounted)
      var store = Alpine.store('app');
      if (store.pendingAgent) {
        self.selectAgent(store.pendingAgent);
        store.pendingAgent = null;
      } else {
        // Restore previously active agent after page refresh (#1179).
        // The agent list may not be loaded yet, so resolve once it appears.
        self._restoreActiveAgent();
      }

      // Watch for future pending agent selections (e.g., user clicks agent while on chat)
      this.$watch('$store.app.pendingAgent', function(agent) {
        if (agent) {
          self.selectAgent(agent);
          Alpine.store('app').pendingAgent = null;
        }
      });

      // Re-attempt restore once the agent list arrives from the server
      this.$watch('$store.app.agents', function(agents) {
        if (!self.currentAgent && agents && agents.length) {
          self._restoreActiveAgent();
        }
      });

      // Watch for slash commands + model autocomplete
      this.$watch('inputText', function(val) {
        var modelMatch = val.match(/^\/model\s+(.*)$/i);
        if (modelMatch) {
          self.showSlashMenu = false;
          self.modelPickerFilter = modelMatch[1].toLowerCase();
          if (!self.modelPickerList.length) {
            OpenFangAPI.get('/api/models').then(function(data) {
              self.modelPickerList = (data.models || []).filter(function(m) { return m.available; });
              self.showModelPicker = true;
              self.modelPickerIdx = 0;
            }).catch(function() {});
          } else {
            self.showModelPicker = true;
          }
        } else if (val.startsWith('/')) {
          self.showModelPicker = false;
          self.slashFilter = val.slice(1).toLowerCase();
          self.showSlashMenu = true;
          self.slashIdx = 0;
        } else {
          self.showSlashMenu = false;
          self.showModelPicker = false;
        }
      });
    },

    get filteredModelPicker() {
      if (!this.modelPickerFilter) return this.modelPickerList.slice(0, 15);
      var f = this.modelPickerFilter;
      return this.modelPickerList.filter(function(m) {
        return m.id.toLowerCase().indexOf(f) !== -1 || (m.display_name || '').toLowerCase().indexOf(f) !== -1 || m.provider.toLowerCase().indexOf(f) !== -1;
      }).slice(0, 15);
    },

    pickModel(modelId) {
      this.showModelPicker = false;
      this.inputText = '/model ' + modelId;
      this.sendMessage();
    },

    toggleModelSwitcher() {
      if (this.showModelSwitcher) { this.showModelSwitcher = false; return; }
      var self = this;
      var now = Date.now();
      if (this._modelCache && (now - this._modelCacheTime) < 300000) {
        this.modelSwitcherFilter = '';
        this.modelSwitcherProviderFilter = '';
        this.modelSwitcherIdx = 0;
        this.showModelSwitcher = true;
        this.$nextTick(function() {
          var el = document.getElementById('model-switcher-search');
          if (el) el.focus();
        });
        return;
      }
      OpenFangAPI.get('/api/models').then(function(data) {
        var models = (data.models || []).filter(function(m) { return m.available; });
        self._modelCache = models;
        self._modelCacheTime = Date.now();
        self.modelPickerList = models;
        self.modelSwitcherFilter = '';
        self.modelSwitcherProviderFilter = '';
        self.modelSwitcherIdx = 0;
        self.showModelSwitcher = true;
        self.$nextTick(function() {
          var el = document.getElementById('model-switcher-search');
          if (el) el.focus();
        });
      }).catch(function(e) {
        OpenFangToast.error('Failed to load models: ' + e.message);
      });
    },

    switchModel(model) {
      if (!this.currentAgent) return;
      if (model.id === this.currentAgent.model_name) { this.showModelSwitcher = false; return; }
      var self = this;
      this.modelSwitching = true;
      var t = typeof window.t === 'function' ? window.t : function(s) { return s; };
      OpenFangAPI.put('/api/agents/' + this.currentAgent.id + '/model', { model: model.id }).then(function(resp) {
        // Use server-resolved model/provider to stay in sync (fixes #387/#466)
        self.currentAgent.model_name = (resp && resp.model) || model.id;
        self.currentAgent.model_provider = (resp && resp.provider) || model.provider;
        OpenFangToast.success(t('chat.model_switched') + ' ' + (model.display_name || model.id));
        self.showModelSwitcher = false;
        self.modelSwitching = false;
      }).catch(function(e) {
        OpenFangToast.error(t('chat.model_switch_failed') + ': ' + e.message);
        self.modelSwitching = false;
      });
    },

    // Initialize slash commands with i18n translations
    initSlashCommands: function() {
      if (this._slashCommandsLoaded) return;
      var t = typeof window.t === 'function' ? window.t : function(s) { return s; };
      this.slashCommands = [
        { cmd: '/help', desc: t('chat.slash.help') },
        { cmd: '/agents', desc: t('chat.slash.agents') },
        { cmd: '/new', desc: t('chat.slash.new') },
        { cmd: '/compact', desc: t('chat.slash.compact') },
        { cmd: '/model', desc: t('chat.slash.model') },
        { cmd: '/stop', desc: t('chat.slash.stop') },
        { cmd: '/usage', desc: t('chat.slash.usage') },
        { cmd: '/think', desc: t('chat.slash.think') },
        { cmd: '/context', desc: t('chat.slash.context') },
        { cmd: '/verbose', desc: t('chat.slash.verbose') },
        { cmd: '/queue', desc: t('chat.slash.queue') },
        { cmd: '/status', desc: t('chat.slash.status') },
        { cmd: '/clear', desc: t('chat.slash.clear') },
        { cmd: '/exit', desc: t('chat.slash.exit') },
        { cmd: '/budget', desc: t('chat.slash.budget') },
        { cmd: '/peers', desc: t('chat.slash.peers') },
        { cmd: '/a2a', desc: t('chat.slash.a2a') }
      ];
      this._slashCommandsLoaded = true;
    },

    // Fetch slash commands from the unified registry (/api/commands?surface=web).
    // Replaces the hardcoded initSlashCommands() list once loaded — ensures
    // the help panel and autocomplete stay in sync with the backend registry.
    fetchCommands: function() {
      var self = this;
      OpenFangAPI.get('/api/commands?surface=web').then(function(data) {
        var cmds = (data && data.commands) || [];
        if (!cmds.length) return;
        self.slashCommands = cmds.map(function(c) {
          // Prefer unified-registry shape { name, aliases, description, category, requires_agent }.
          // Fall back to legacy { cmd, desc } shape so older shims keep working.
          if (c.name) {
            return {
              cmd: '/' + c.name,
              desc: c.description || '',
              category: c.category || 'general',
              aliases: c.aliases || [],
              requires_agent: !!c.requires_agent,
              source: 'registry'
            };
          }
          return {
            cmd: c.cmd,
            desc: c.desc || '',
            category: c.category || 'general',
            aliases: c.aliases || [],
            requires_agent: !!c.requires_agent,
            source: c.source || 'server'
          };
        });
        self._slashCommandsLoaded = true;
      }).catch(function() { /* silent — keep hardcoded fallback list */ });
    },

    get filteredSlashCommands() {
      if (!this.slashFilter) return this.slashCommands;
      var f = this.slashFilter;
      return this.slashCommands.filter(function(c) {
        return c.cmd.toLowerCase().indexOf(f) !== -1 || c.desc.toLowerCase().indexOf(f) !== -1;
      });
    },

    // Render `/help` output grouped by category, mirroring the
    // backend's render_help(Surfaces::WEB). Falls back to a flat list if
    // categories are not populated (pre-fetch hardcoded list).
    renderHelpText: function() {
      var order = ['general', 'session', 'model', 'control', 'memory', 'info', 'automation', 'monitoring'];
      var labels = {
        general: 'General', session: 'Session', model: 'Model', control: 'Control',
        memory: 'Memory', info: 'Info', automation: 'Automation', monitoring: 'Monitoring'
      };
      var anyCategorised = this.slashCommands.some(function(c) { return c.category; });
      if (!anyCategorised) {
        return this.slashCommands.map(function(c) {
          return '`' + c.cmd + '` \u2014 ' + c.desc;
        }).join('\n');
      }
      var groups = {};
      this.slashCommands.forEach(function(c) {
        var cat = c.category || 'general';
        if (!groups[cat]) groups[cat] = [];
        groups[cat].push(c);
      });
      var lines = ['**Available commands:**'];
      order.forEach(function(cat) {
        var list = groups[cat];
        if (!list || !list.length) return;
        lines.push('');
        lines.push('**' + (labels[cat] || cat) + '**');
        list.forEach(function(c) {
          var aliasText = '';
          if (c.aliases && c.aliases.length) {
            aliasText = ' (aliases: ' + c.aliases.map(function(a) { return '/' + a; }).join(', ') + ')';
          }
          lines.push('- `' + c.cmd + '`' + aliasText + ' \u2014 ' + c.desc);
        });
      });
      return lines.join('\n');
    },

    // Clear any stuck typing indicator after 120s
    _resetTypingTimeout: function() {
      var self = this;
      if (self._typingTimeout) clearTimeout(self._typingTimeout);
      self._typingTimeout = setTimeout(function() {
        // Auto-clear stuck typing indicators
        self.messages = self.messages.filter(function(m) { return !m.thinking; });
        self.sending = false;
      }, 120000);
    },

    _clearTypingTimeout: function() {
      if (this._typingTimeout) {
        clearTimeout(this._typingTimeout);
        this._typingTimeout = null;
      }
    },

    executeSlashCommand(cmd, cmdArgs) {
      this.showSlashMenu = false;
      this.inputText = '';
      var self = this;
      cmdArgs = cmdArgs || '';
      switch (cmd) {
        case '/help':
          self.messages.push({ id: ++msgId, role: 'system', text: self.renderHelpText(), meta: '', tools: [] });
          self.scrollToBottom();
          break;
        case '/agents':
          location.hash = 'agents';
          break;
        case '/new':
          if (self.currentAgent) {
            OpenFangAPI.post('/api/agents/' + self.currentAgent.id + '/session/reset', {}).then(function() {
              self.messages = [];
              OpenFangToast.success('Session reset');
            }).catch(function(e) { OpenFangToast.error('Reset failed: ' + e.message); });
          }
          break;
        case '/compact':
          if (self.currentAgent) {
            self.messages.push({ id: ++msgId, role: 'system', text: 'Compacting session...', meta: '', tools: [] });
            OpenFangAPI.post('/api/agents/' + self.currentAgent.id + '/session/compact', {}).then(function(res) {
              self.messages.push({ id: ++msgId, role: 'system', text: res.message || 'Compaction complete', meta: '', tools: [] });
              self.scrollToBottom();
            }).catch(function(e) { OpenFangToast.error('Compaction failed: ' + e.message); });
          }
          break;
        case '/stop':
          if (self.currentAgent) {
            OpenFangAPI.post('/api/agents/' + self.currentAgent.id + '/stop', {}).then(function(res) {
              self.messages.push({ id: ++msgId, role: 'system', text: res.message || 'Run cancelled', meta: '', tools: [] });
              self.sending = false;
              self.scrollToBottom();
            }).catch(function(e) { OpenFangToast.error('Stop failed: ' + e.message); });
          }
          break;
        case '/usage':
          if (self.currentAgent) {
            var approxTokens = self.messages.reduce(function(sum, m) { return sum + Math.round((m.text || '').length / 4); }, 0);
            self.messages.push({ id: ++msgId, role: 'system', text: '**Session Usage**\n- Messages: ' + self.messages.length + '\n- Approx tokens: ~' + approxTokens, meta: '', tools: [] });
            self.scrollToBottom();
          }
          break;
        case '/think':
          if (cmdArgs === 'on') {
            self.thinkingMode = 'on';
          } else if (cmdArgs === 'off') {
            self.thinkingMode = 'off';
          } else if (cmdArgs === 'stream') {
            self.thinkingMode = 'stream';
          } else {
            // Cycle: off -> on -> stream -> off
            if (self.thinkingMode === 'off') self.thinkingMode = 'on';
            else if (self.thinkingMode === 'on') self.thinkingMode = 'stream';
            else self.thinkingMode = 'off';
          }
          var modeLabel = self.thinkingMode === 'stream' ? 'enabled (streaming reasoning)' : (self.thinkingMode === 'on' ? 'enabled' : 'disabled');
          self.messages.push({ id: ++msgId, role: 'system', text: 'Extended thinking **' + modeLabel + '**. ' +
            (self.thinkingMode === 'stream' ? 'Reasoning tokens will appear in a collapsible panel.' :
             self.thinkingMode === 'on' ? 'The agent will show its reasoning when supported by the model.' :
             'Normal response mode.'), meta: '', tools: [] });
          self.scrollToBottom();
          break;
        case '/context':
          // Send via WS command
          if (self.currentAgent && OpenFangAPI.isWsConnected()) {
            OpenFangAPI.wsSend({ type: 'command', command: 'context', args: '' });
          } else {
            self.messages.push({ id: ++msgId, role: 'system', text: 'Not connected (' + (OpenFangAPI.getConnectionState ? OpenFangAPI.getConnectionState() : 'unknown') + '). Pick an agent or check that your session is still valid.', meta: '', tools: [] });
            self.scrollToBottom();
          }
          break;
        case '/verbose':
          if (self.currentAgent && OpenFangAPI.isWsConnected()) {
            OpenFangAPI.wsSend({ type: 'command', command: 'verbose', args: cmdArgs });
          } else {
            self.messages.push({ id: ++msgId, role: 'system', text: 'Not connected (' + (OpenFangAPI.getConnectionState ? OpenFangAPI.getConnectionState() : 'unknown') + '). Pick an agent or check that your session is still valid.', meta: '', tools: [] });
            self.scrollToBottom();
          }
          break;
        case '/queue':
          if (self.currentAgent && OpenFangAPI.isWsConnected()) {
            OpenFangAPI.wsSend({ type: 'command', command: 'queue', args: '' });
          } else {
            self.messages.push({ id: ++msgId, role: 'system', text: 'Not connected (' + (OpenFangAPI.getConnectionState ? OpenFangAPI.getConnectionState() : 'unknown') + ').', meta: '', tools: [] });
            self.scrollToBottom();
          }
          break;
        case '/status':
          OpenFangAPI.get('/api/status').then(function(s) {
            self.messages.push({ id: ++msgId, role: 'system', text: '**System Status**\n- Agents: ' + (s.agent_count || 0) + '\n- Uptime: ' + (s.uptime_seconds || 0) + 's\n- Version: ' + (s.version || '?'), meta: '', tools: [] });
            self.scrollToBottom();
          }).catch(function() {});
          break;
        case '/model':
          if (self.currentAgent) {
            if (cmdArgs) {
              OpenFangAPI.put('/api/agents/' + self.currentAgent.id + '/model', { model: cmdArgs }).then(function(resp) {
                // Use server-resolved model/provider (fixes #387/#466)
                var resolvedModel = (resp && resp.model) || cmdArgs;
                var resolvedProvider = (resp && resp.provider) || '';
                self.currentAgent.model_name = resolvedModel;
                if (resolvedProvider) { self.currentAgent.model_provider = resolvedProvider; }
                self.messages.push({ id: ++msgId, role: 'system', text: 'Model switched to: `' + resolvedModel + '`' + (resolvedProvider ? ' (provider: `' + resolvedProvider + '`)' : ''), meta: '', tools: [] });
                self.scrollToBottom();
              }).catch(function(e) { OpenFangToast.error('Model switch failed: ' + e.message); });
            } else {
              self.messages.push({ id: ++msgId, role: 'system', text: '**Current Model**\n- Provider: `' + (self.currentAgent.model_provider || '?') + '`\n- Model: `' + (self.currentAgent.model_name || '?') + '`', meta: '', tools: [] });
              self.scrollToBottom();
            }
          } else {
            self.messages.push({ id: ++msgId, role: 'system', text: 'No agent selected.', meta: '', tools: [] });
            self.scrollToBottom();
          }
          break;
        case '/clear':
          self.messages = [];
          break;
        case '/exit':
          OpenFangAPI.wsDisconnect();
          self._wsAgent = null;
          self.currentAgent = null;
          self.messages = [];
          try { localStorage.removeItem('of-active-agent'); } catch(e) { /* ignore */ }
          window.dispatchEvent(new Event('close-chat'));
          break;
        case '/budget':
          OpenFangAPI.get('/api/budget').then(function(b) {
            var fmt = function(v) { return v > 0 ? '$' + v.toFixed(2) : 'unlimited'; };
            self.messages.push({ id: ++msgId, role: 'system', text: '**Budget Status**\n' +
              '- Hourly: $' + (b.hourly_spend||0).toFixed(4) + ' / ' + fmt(b.hourly_limit) + '\n' +
              '- Daily: $' + (b.daily_spend||0).toFixed(4) + ' / ' + fmt(b.daily_limit) + '\n' +
              '- Monthly: $' + (b.monthly_spend||0).toFixed(4) + ' / ' + fmt(b.monthly_limit), meta: '', tools: [] });
            self.scrollToBottom();
          }).catch(function() {});
          break;
        case '/peers':
          OpenFangAPI.get('/api/network/status').then(function(ns) {
            self.messages.push({ id: ++msgId, role: 'system', text: '**OFP Network**\n' +
              '- Status: ' + (ns.enabled ? 'Enabled' : 'Disabled') + '\n' +
              '- Connected peers: ' + (ns.connected_peers||0) + ' / ' + (ns.total_peers||0), meta: '', tools: [] });
            self.scrollToBottom();
          }).catch(function() {});
          break;
        case '/a2a':
          OpenFangAPI.get('/api/a2a/agents').then(function(res) {
            var agents = res.agents || [];
            if (!agents.length) {
              self.messages.push({ id: ++msgId, role: 'system', text: 'No external A2A agents discovered.', meta: '', tools: [] });
            } else {
              var lines = agents.map(function(a) { return '- **' + a.name + '** — ' + a.url; });
              self.messages.push({ id: ++msgId, role: 'system', text: '**A2A Agents (' + agents.length + ')**\n' + lines.join('\n'), meta: '', tools: [] });
            }
            self.scrollToBottom();
          }).catch(function() {});
          break;
      }
    },

    // Restore the previously-active agent (set in selectAgent) after a page
    // refresh, so the WebSocket re-attaches to the same session and any
    // in-flight tool output streams back into the chat (#1179).
    _restoreActiveAgent: function() {
      var storedId = null;
      try { storedId = localStorage.getItem('of-active-agent'); } catch(e) { /* ignore */ }
      if (!storedId) return;
      var agents = (Alpine.store('app') && Alpine.store('app').agents) || [];
      var match = null;
      for (var i = 0; i < agents.length; i++) {
        if (agents[i] && agents[i].id === storedId) { match = agents[i]; break; }
      }
      if (match) {
        this.selectAgent(match);
      }
    },

    selectAgent(agent) {
      this.currentAgent = agent;
      this.messages = [];
      try { localStorage.setItem('of-active-agent', agent.id); } catch(e) { /* ignore */ }
      this.connectWs(agent.id);
      var t = typeof window.t === 'function' ? window.t : function(s) { return s; };
      // Show welcome tips on first use
      if (!localStorage.getItem('of-chat-tips-seen')) {
        this.messages.push({
          id: ++msgId,
          role: 'system',
          text: t('chat.welcome_message'),
          meta: '',
          tools: []
        });
        localStorage.setItem('of-chat-tips-seen', 'true');
      }
      // Focus input after agent selection
      var self = this;
      this.$nextTick(function() {
        var el = document.getElementById('msg-input');
        if (el) el.focus();
      });
    },

    async loadSession(agentId) {
      var self = this;
      this.activeTurn = null;
      this.cronTurns = {};
      try {
        var data = await OpenFangAPI.get('/api/agents/' + agentId + '/session');
        if (data.messages && data.messages.length) {
          // Defense-in-depth (#935): never render system-role messages in the
          // conversation history view, even if the backend somehow returns
          // one. The server already filters these out by default, but we
          // guard here too so a regression cannot leak the system prompt.
          var visible = data.messages.filter(function(m) {
            return m && m.role !== 'System' && m.role !== 'system';
          });
          self.messages = visible.map(function(m) {
            var role = m.role === 'User' ? 'user' : (m.role === 'System' ? 'system' : 'agent');
            var text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
            // Sanitize any raw function-call text from history
            text = self.sanitizeToolText(text);
            // Build tool cards from historical tool data
            var tools = (m.tools || []).map(function(t, idx) {
              var tool = {
                id: (t.name || 'tool') + '-hist-' + idx,
                name: t.name || 'unknown',
                running: false,
                expanded: true,
                input: t.input || '',
                result: t.result || '',
                is_error: !!t.is_error,
                _audioAutoplay: false
              };
              if (t.name === 'text_to_speech' && t.result) {
                try {
                  var tts = JSON.parse(t.result);
                  if (tts.saved_to) {
                    var audioName = String(tts.saved_to).split(/[\\/]/).pop();
                    tool._audioFile = tts.saved_to;
                    tool._audioDuration = tts.duration_estimate_ms;
                    if (audioName) {
                      tool._audioUrl = '/api/agents/' +
                        encodeURIComponent(agentId) +
                        '/output/' + encodeURIComponent(audioName);
                    }
                  }
                } catch(e) { /* not JSON */ }
              }
              return tool;
            });
            var images = (m.images || []).map(function(img) {
              return { file_id: img.file_id, filename: img.filename || 'image' };
            });
            return { id: ++msgId, role: role, text: text, meta: '', tools: tools, images: images };
          });
          self.$nextTick(function() { self.scrollToBottom(); });
        }
      } catch(e) { /* silent */ }
    },

    // Multi-session: load session list for current agent
    async loadSessions(agentId) {
      try {
        var data = await OpenFangAPI.get('/api/agents/' + agentId + '/sessions');
        this.sessions = data.sessions || [];
      } catch(e) { this.sessions = []; }
    },

    // Multi-session: create a new session
    async createSession() {
      if (!this.currentAgent) return;
      var t = typeof window.t === 'function' ? window.t : function(s) { return s; };
      var label = prompt(t('chat.session_name_prompt'));
      if (label === null) return; // cancelled
      try {
        await OpenFangAPI.post('/api/agents/' + this.currentAgent.id + '/sessions', {
          label: label.trim() || undefined
        });
        await this.loadSessions(this.currentAgent.id);
        await this.loadSession(this.currentAgent.id);
        this.messages = [];
        this.scrollToBottom();
        if (typeof OpenFangToast !== 'undefined') OpenFangToast.success(t('chat.session_created'));
      } catch(e) {
        if (typeof OpenFangToast !== 'undefined') OpenFangToast.error(t('chat.session_create_failed'));
      }
    },

    // Multi-session: switch to an existing session
    async switchSession(sessionId) {
      if (!this.currentAgent) return;
      try {
        await OpenFangAPI.post('/api/agents/' + this.currentAgent.id + '/sessions/' + sessionId + '/switch', {});
        this.messages = [];
        await this.loadSession(this.currentAgent.id);
        await this.loadSessions(this.currentAgent.id);
        // Reconnect WebSocket for new session
        this._wsAgent = null;
        this.connectWs(this.currentAgent.id);
      } catch(e) {
        if (typeof OpenFangToast !== 'undefined') OpenFangToast.error('Failed to switch session');
      }
    },

    connectWs(agentId) {
      if (this._wsAgent === agentId) return;
      this._wsAgent = agentId;
      var self = this;

      OpenFangAPI.wsConnect(agentId, {
        onOpen: function() {
          Alpine.store('app').wsConnected = true;
        },
        onMessage: function(data) { self.handleWsMessage(data); },
        onClose: function() {
          Alpine.store('app').wsConnected = false;
          self._wsAgent = null;
        },
        onError: function() {
          Alpine.store('app').wsConnected = false;
          self._wsAgent = null;
        }
      });
    },

    handleWsMessage(data) {
      // Ignore stale events from a previous chat turn. Cron events carry
      // source=cron and are routed separately via cronTurns.
      if (data && data.turn_id && data.source !== 'cron' &&
          this.activeTurn && data.turn_id !== this.activeTurn.turnId) {
        return;
      }
      switch (data.type) {
        case 'connected': break;

        // Incoming message from server (e.g., cron trigger) — display as user message
        case 'message':
          if (data.content) {
            var meta = data.source === 'cron' ? '[Scheduled: ' + (data.job_name || data.job_id || '') + ']' : '';
            this.messages.push({ id: ++msgId, role: 'user', text: data.content, meta: meta, tools: [], images: [], ts: Date.now() });
            if (data.source === 'cron' && data.turn_id && !this.cronTurns[data.turn_id]) {
              this.cronTurns[data.turn_id] = { turnId: data.turn_id, messageId: null, cron: true, jobId: data.job_id };
            }
            this.scrollToBottom();
          }
          break;

        // Legacy thinking event (backward compat)
        case 'thinking':
          var thinkTurn = this._turnForEvent(data);
          var thinkLabel = data.level ? 'Thinking (' + data.level + ')...' : 'Processing...';
          var thinkMsg = this._ensureTurnMessage(thinkTurn, thinkLabel, true);
          if (data.level) {
            thinkMsg.text = thinkLabel;
            var thinkIdx = this.messages.indexOf(thinkMsg);
            if (thinkIdx !== -1) this.messages.splice(thinkIdx, 1, thinkMsg);
          }
          if (!thinkTurn.cron) {
            this._resetTypingTimeout();
            this.scrollToBottom();
          }
          break;

        // New typing lifecycle
        case 'typing':
          var typTurn = this._turnForEvent(data);
          if (data.state === 'start') {
            this._ensureTurnMessage(typTurn, 'Processing...', true);
            if (!typTurn.cron) this._resetTypingTimeout();
          } else if (data.state === 'tool') {
            var typingMsg = this._ensureTurnMessage(
              typTurn,
              'Using ' + (data.tool || 'tool') + '...',
              true
            );
            if (typingMsg.thinking) {
              typingMsg.text = 'Using ' + (data.tool || 'tool') + '...';
              var toolTypIdx = this.messages.indexOf(typingMsg);
              if (toolTypIdx !== -1) this.messages.splice(toolTypIdx, 1, typingMsg);
            }
            if (!typTurn.cron) this._resetTypingTimeout();
          } else if (data.state === 'stop') {
            if (!typTurn.cron) this._clearTypingTimeout();
          }
          break;

        case 'phase':
          // Skip phases that have no user-meaningful display text.
          if (data.phase === 'streaming' || data.phase === 'done') {
            break;
          }

          var phaseTurn = this._turnForEvent(data);

          // Context warning: show prominently as a separate system message.
          if (data.phase === 'context_warning') {
            var cwDetail = data.detail || 'Context limit reached.';
            this.messages.push({ id: ++msgId, role: 'system', text: cwDetail, meta: '', tools: [], ts: Date.now() });
            if (!phaseTurn.cron) this.scrollToBottom();
            break;
          }

          var phaseMsg = this._ensureTurnMessage(phaseTurn, 'Working...', true);
          if (phaseMsg.thinking || phaseMsg.streaming) {
            if (data.phase === 'thinking' && this.thinkingMode === 'stream' && phaseMsg.thinking) {
              if (!phaseMsg._reasoning) phaseMsg._reasoning = '';
              phaseMsg._reasoning += (data.detail || '') + '\n';
              phaseMsg.text = '<details><summary>Reasoning...</summary>\n\n' + phaseMsg._reasoning + '</details>';
            } else if (phaseMsg.thinking) {
              var phaseDetail;
              if (data.phase === 'tool_use') {
                phaseDetail = 'Using ' + (data.detail || 'tool') + '...';
              } else if (data.phase === 'thinking') {
                phaseDetail = 'Thinking...';
              } else {
                phaseDetail = data.detail || 'Working...';
              }
              phaseMsg.text = phaseDetail;
            }
            var phaseIdx = this.messages.indexOf(phaseMsg);
            if (phaseIdx !== -1) this.messages.splice(phaseIdx, 1, phaseMsg);
          }
          if (!phaseTurn.cron) this.scrollToBottom();
          break;

        case 'text_delta':
          var tdTurn = this._turnForEvent(data);
          var tdMsg = this._ensureTurnMessage(tdTurn, '', false);
          if (tdMsg.thinking) { tdMsg.text = ''; tdMsg.thinking = false; }
          // If we already detected a text-based tool call, skip further text
          if (tdMsg._toolTextDetected) break;
          tdMsg.text += data.content || '';
          // Detect function-call patterns streamed as text and convert to tool cards
          var fcIdx = tdMsg.text.search(/\w+<\/function[=,>]/);
          if (fcIdx === -1) fcIdx = tdMsg.text.search(/<function=\w+>/);
          if (fcIdx !== -1) {
            var fcPart = tdMsg.text.substring(fcIdx);
            var toolMatch = fcPart.match(/^(\w+)<\/function/) || fcPart.match(/^<function=(\w+)>/);
            tdMsg.text = tdMsg.text.substring(0, fcIdx).trim();
            tdMsg._toolTextDetected = true;
            if (toolMatch) {
              if (!tdMsg.tools) tdMsg.tools = [];
              var inputMatch = fcPart.match(/[=,>]\s*(\{[\s\S]*)/);
              tdMsg.tools.push({
                id: toolMatch[1] + '-txt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
                _serverId: null,
                name: toolMatch[1],
                running: true,
                expanded: true,
                input: inputMatch ? inputMatch[1].replace(/<\/function>?\s*$/, '').trim() : '',
                result: '',
                is_error: false
              });
            }
          }
          if (!tdTurn.cron) this.tokenCount = Math.round(tdMsg.text.length / 4);
          // Force Alpine reactivity: splice-in-place so x-for re-renders
          // this item. Direct property mutation on array elements may not
          // trigger DOM updates from async WebSocket callbacks.
          var tdIdx = this.messages.indexOf(tdMsg);
          if (tdIdx !== -1) this.messages.splice(tdIdx, 1, tdMsg);
          if (!tdTurn.cron) this.scrollToBottom();
          break;

        case 'tool_start':
          var tsTurn = this._turnForEvent(data);
          var tsMsg = this._ensureTurnMessage(tsTurn, '', false);
          if (!tsMsg.tools) tsMsg.tools = [];
          var tsId = data.id
            ? String(data.id)
            : (data.tool + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7));
          var tsExisting = -1;
          if (data.id) {
            for (var tsi = 0; tsi < tsMsg.tools.length; tsi++) {
              if (tsMsg.tools[tsi]._serverId === tsId) { tsExisting = tsi; break; }
            }
          }
          if (tsExisting === -1) {
            tsMsg.tools.push({
              id: tsId,
              _serverId: data.id ? tsId : null,
              name: data.tool,
              running: true,
              expanded: true,
              input: '',
              result: '',
              is_error: false
            });
          }
          var tsIdx = this.messages.indexOf(tsMsg);
          if (tsIdx !== -1) this.messages.splice(tsIdx, 1, tsMsg);
          if (!tsTurn.cron) this.scrollToBottom();
          break;

        case 'tool_end':
          // Tool call parsed by LLM — update tool card with input params
          var teTurn = this._turnForEvent(data);
          var teMsg = this._findMessageById(teTurn.messageId) ||
            this._ensureTurnMessage(teTurn, '', false);
          if (teMsg && teMsg.tools) {
            var teTool = this._findTool(teMsg, data);
            if (teTool !== -1) {
              // Replace the tool object rather than mutating it so Alpine
              // reliably re-renders the input preview.
              var teUpdated = Object.assign({}, teMsg.tools[teTool], {
                input: data.input || ''
              });
              var teTools = teMsg.tools.slice();
              teTools.splice(teTool, 1, teUpdated);
              var teNewMsg = Object.assign({}, teMsg, { tools: teTools });
              var teIdx = this.messages.indexOf(teMsg);
              if (teIdx !== -1) this.messages.splice(teIdx, 1, teNewMsg);
            }
          }
          break;

        case 'tool_result':
          // Tool execution completed — update tool card with result
          var trTurn = this._turnForEvent(data);
          var trMsg = this._findMessageById(trTurn.messageId) ||
            this._ensureTurnMessage(trTurn, '', false);
          if (!trMsg.tools) trMsg.tools = [];
          var trIdx = this._findTool(trMsg, data);
          var toolBase = trIdx !== -1 ? trMsg.tools[trIdx] : {
            id: data.id ? String(data.id) : (data.tool + '-result-' + Date.now()),
            _serverId: data.id ? String(data.id) : null,
            name: data.tool,
            running: true,
            expanded: true,
            input: '',
            result: '',
            is_error: false
          };
          // Replace the nested tool object instead of mutating it.
          // Alpine does not reliably re-render x-if/x-for when a new
          // property (such as _audioUrl) is added to an existing tool
          // object, which made TTS players appear only after a reload.
          var updatedTool = Object.assign({}, toolBase, {
            running: false,
            result: data.result || '',
            is_error: !!data.is_error
          });

                // Extract image URLs from image_generate or browser_screenshot results
                if ((data.tool === 'image_generate' || data.tool === 'browser_screenshot') && !data.is_error) {
                  try {
                    var parsed = JSON.parse(data.result);
                    if (parsed.image_urls && parsed.image_urls.length) {
                      updatedTool._imageUrls = parsed.image_urls;
                    }
                  } catch(e) { /* not JSON */ }
                }

                // Extract audio file path from text_to_speech results
                if (data.tool === 'text_to_speech' && !data.is_error) {
                  try {
                    var ttsResult = JSON.parse(data.result);
                    if (ttsResult.saved_to) {
                      // Only the newest live TTS result autoplays. Pause any
                      // card audio already playing and clear older autoplay
                      // flags so re-renders cannot restart them.
                      for (var mi = 0; mi < this.messages.length; mi++) {
                        var mtools = this.messages[mi].tools || [];
                        for (var ti = 0; ti < mtools.length; ti++) {
                          mtools[ti]._audioAutoplay = false;
                        }
                      }
                      var playingAudio = document.querySelectorAll('audio');
                      for (var ai = 0; ai < playingAudio.length; ai++) {
                        try { playingAudio[ai].pause(); } catch(e) { /* ignore */ }
                      }

                      updatedTool._audioFile = ttsResult.saved_to;
                      updatedTool._audioDuration = ttsResult.duration_estimate_ms;
                      var audioName = String(ttsResult.saved_to).split(/[\\/]/).pop();
                      if (audioName && this.currentAgent) {
                        updatedTool._audioUrl = '/api/agents/' +
                          encodeURIComponent(this.currentAgent.id) +
                          '/output/' + encodeURIComponent(audioName);
                        updatedTool._audioAutoplay = true;
                      }
                    }
                  } catch(e) { /* not JSON */ }
                }

          // Change the key so x-for rebuilds the card and its x-if
          // blocks see the newly added URLs immediately.
          updatedTool.id = (updatedTool._serverId || updatedTool.id || updatedTool.name) + '-done';
          var newTools;
          if (trIdx !== -1) {
            newTools = trMsg.tools.slice();
            newTools.splice(trIdx, 1, updatedTool);
          } else {
            newTools = trMsg.tools.concat([updatedTool]);
          }
          var newMsg = Object.assign({}, trMsg, { tools: newTools });
          var trMsgIdx = this.messages.indexOf(trMsg);
          if (trMsgIdx !== -1) this.messages.splice(trMsgIdx, 1, newMsg);
          if (!trTurn.cron) this.scrollToBottom();
          break;

        case 'response':
          this._clearTypingTimeout();
          // Update context pressure from response
          if (data.context_pressure) {
            this.contextPressure = data.context_pressure;
          }

          var respTurn = this._turnForEvent(data);
          var turnMsgs = this._turnMessages(respTurn);
          var keep = this._findMessageById(respTurn.messageId);
          if (!keep && turnMsgs.length) keep = turnMsgs[turnMsgs.length - 1];
          if (!keep) keep = this._ensureTurnMessage(respTurn, '', false);

          var streamedText = '';
          turnMsgs.forEach(function(m) {
            if (m !== keep && !m.thinking) streamedText += m.text || '';
          });
          if (!streamedText && !keep.thinking) streamedText = keep.text || '';

          // Merge tool cards from any other messages in this turn into keep.
          if (!keep.tools) keep.tools = [];
          var keepIds = {};
          keep.tools.forEach(function(t) { keepIds[t.id] = true; });
          turnMsgs.forEach(function(m) {
            if (m === keep) return;
            (m.tools || []).forEach(function(t) {
              if (!keepIds[t.id]) {
                keep.tools.push(t);
                keepIds[t.id] = true;
              }
            });
          });

          keep.tools.forEach(function(t) {
            t.running = false;
            // The live TTS element already autoplayed when the result
            // arrived; clear the flag so a re-render cannot restart it.
            t._audioAutoplay = false;
            // Text-detected tool calls (model leaked as text) — mark as not executed
            if (t.id && t.id.indexOf('-txt-') !== -1 && !t.result) {
              t.result = 'Model attempted this call as text (not executed via tool system)';
              t.is_error = true;
            }
          });

          var meta = (data.input_tokens || 0) + ' in / ' + (data.output_tokens || 0) + ' out';
          if (data.cost_usd != null) meta += ' | $' + data.cost_usd.toFixed(4);
          if (data.iterations) meta += ' | ' + data.iterations + ' iter';
          if (data.fallback_model) meta += ' | fallback: ' + data.fallback_model;
          // Choose the final text. The server's content is the authoritative
          // final assistant message, but it does not include narration emitted
          // in earlier tool-use iterations of the same turn. If the streamed
          // buffer already ends with that final message (or the server content
          // is a synthetic "no summary" fallback), keep the fuller streamed
          // text so narration + tools + response stay in one bubble.
          var serverText = (data.content && data.content.trim()) ? data.content.trim() : '';
          var streamedKeep = keep.text || '';
          var finalText;
          if (serverText) {
            var streamedTrim = streamedKeep.trim();
            var syntheticFallback =
              serverText.indexOf('did not produce a text summary') !== -1 ||
              serverText.indexOf('returned no text response') !== -1 ||
              serverText.indexOf('returned an empty response') !== -1;
            if (streamedTrim && streamedTrim !== serverText &&
                (streamedTrim.endsWith(serverText) || syntheticFallback)) {
              finalText = streamedKeep;
            } else {
              finalText = data.content;
            }
          } else {
            finalText = streamedText || streamedKeep;
          }
          // Strip raw function-call JSON that some models leak as text
          finalText = this.sanitizeToolText(finalText);

          keep.text = finalText;
          keep.meta = meta;
          keep.thinking = false;
          keep.streaming = false;
          keep.ts = Date.now();
          keep._turnId = respTurn.turnId;

          this._removeTurnTransients(respTurn, keep.id);
          var keepIdx = this.messages.indexOf(keep);
          if (keepIdx !== -1) this.messages.splice(keepIdx, 1, keep);

          var isCronResponse = !!respTurn.cron;
          this._clearTurn(respTurn);
          if (!isCronResponse) {
            this.sending = false;
            this.tokenCount = 0;
            var self3 = this;
            this.$nextTick(function() {
              var el = document.getElementById('msg-input'); if (el) el.focus();
              self3._processQueue();
            });
          }
          this.scrollToBottom();
          break;

        case 'silent_complete':
          // Agent intentionally chose not to reply (NO_REPLY)
          this._clearTypingTimeout();
          var silentTurn = this._turnForEvent(data);
          var silentMsgs = this._turnMessages(silentTurn);
          var silentKeep = this._findMessageById(silentTurn.messageId);
          if (!silentKeep && silentMsgs.length) silentKeep = silentMsgs[silentMsgs.length - 1];

          // Preserve the turn message only if it holds tool cards. This keeps
          // a TTS <audio> element (and its playback) alive while suppressing
          // an empty chat bubble.
          if (silentKeep) {
            if (!silentKeep.tools) silentKeep.tools = [];
            var silentIds = {};
            silentKeep.tools.forEach(function(t) { silentIds[t.id] = true; });
            silentMsgs.forEach(function(m) {
              if (m === silentKeep) return;
              (m.tools || []).forEach(function(t) {
                if (!silentIds[t.id]) {
                  silentKeep.tools.push(t);
                  silentIds[t.id] = true;
                }
              });
            });
          }
          if (!silentKeep || !silentKeep.tools || !silentKeep.tools.length) {
            this._removeTurnTransients(silentTurn, null);
            silentKeep = null;
          } else {
            silentKeep.text = '';
            silentKeep.thinking = false;
            silentKeep.streaming = false;
            silentKeep.ts = Date.now();
            silentKeep._turnId = silentTurn.turnId;
            this._removeTurnTransients(silentTurn, silentKeep.id);
            var silentIdx = this.messages.indexOf(silentKeep);
            if (silentIdx !== -1) this.messages.splice(silentIdx, 1, silentKeep);
          }

          var isCronSilent = !!silentTurn.cron;
          this._clearTurn(silentTurn);
          if (!isCronSilent) {
            this.sending = false;
            this.tokenCount = 0;
            // No message bubble added — the agent was silent
            var selfSilent = this;
            this.$nextTick(function() { selfSilent._processQueue(); });
          }
          break;

        case 'error':
          this._clearTypingTimeout();
          var errTurn = null;
          if (data.source === 'cron') {
            errTurn = this._turnForEvent(data);
          } else if (this.activeTurn) {
            errTurn = this.activeTurn;
          }
          if (errTurn) {
            this._removeTurnTransients(errTurn, null);
            this._clearTurn(errTurn);
          }
          this.messages.push({
            id: ++msgId,
            role: 'system',
            text: 'Error: ' + data.content,
            meta: '',
            tools: [],
            ts: Date.now(),
            _turnId: errTurn ? errTurn.turnId : null
          });
          if (!errTurn || !errTurn.cron) {
            this.sending = false;
            this.tokenCount = 0;
            var self2 = this;
            this.$nextTick(function() {
              var el = document.getElementById('msg-input'); if (el) el.focus();
              self2._processQueue();
            });
          }
          this.scrollToBottom();
          break;

        case 'agents_updated':
          if (data.agents) {
            Alpine.store('app').agents = data.agents;
            Alpine.store('app').agentCount = data.agents.length;
          }
          break;

        case 'command_result':
          // Update context pressure if included in command result
          if (data.context_pressure) {
            this.contextPressure = data.context_pressure;
          }
          this.messages.push({ id: ++msgId, role: 'system', text: data.message || 'Command executed.', meta: '', tools: [] });
          this.scrollToBottom();
          break;

        case 'canvas':
          // Agent presented an interactive canvas — render it in an iframe sandbox
          var canvasHtml = '<div class="canvas-panel" style="border:1px solid var(--border);border-radius:8px;margin:8px 0;overflow:hidden;">';
          canvasHtml += '<div style="padding:6px 12px;background:var(--surface);border-bottom:1px solid var(--border);font-size:0.85em;display:flex;justify-content:space-between;align-items:center;">';
          canvasHtml += '<span>' + (data.title || 'Canvas') + '</span>';
          canvasHtml += '<span style="opacity:0.5;font-size:0.8em;">' + (data.canvas_id || '').substring(0, 8) + '</span></div>';
          canvasHtml += '<iframe sandbox="allow-scripts" srcdoc="' + (data.html || '').replace(/"/g, '&quot;') + '" ';
          canvasHtml += 'style="width:100%;min-height:300px;border:none;background:#fff;" loading="lazy"></iframe></div>';
          this.messages.push({
            id: ++msgId,
            role: 'agent',
            text: canvasHtml,
            meta: 'canvas',
            isHtml: true,
            tools: [],
            ts: Date.now(),
            _turnId: data.turn_id || (this.activeTurn ? this.activeTurn.turnId : null)
          });
          this.scrollToBottom();
          break;

        case 'pong': break;
      }
    },

    // Format timestamp for display
    formatTime: function(ts) {
      if (!ts) return '';
      var d = new Date(ts);
      var h = d.getHours();
      var m = d.getMinutes();
      var ampm = h >= 12 ? 'PM' : 'AM';
      h = h % 12 || 12;
      return h + ':' + (m < 10 ? '0' : '') + m + ' ' + ampm;
    },

    // Copy message text to clipboard
    copyMessage: function(msg) {
      var text = msg.text || '';
      navigator.clipboard.writeText(text).then(function() {
        msg._copied = true;
        setTimeout(function() { msg._copied = false; }, 2000);
      }).catch(function() {});
    },

    // Process queued messages after current response completes
    _processQueue: function() {
      if (!this.messageQueue.length || this.sending) return;
      var next = this.messageQueue.shift();
      this._sendPayload(next.text, next.files, next.images);
    },

    async sendMessage() {
      if (!this.currentAgent || (!this.inputText.trim() && !this.attachments.length)) return;
      var text = this.inputText.trim();

      // Handle slash commands
      if (text.startsWith('/') && !this.attachments.length) {
        var cmd = text.split(' ')[0].toLowerCase();
        var cmdArgs = text.substring(cmd.length).trim();
        var matched = this.slashCommands.find(function(c) { return c.cmd === cmd; });
        if (matched) {
          this.executeSlashCommand(matched.cmd, cmdArgs);
          return;
        }
      }

      this.inputText = '';

      // Reset textarea height to single line
      var ta = document.getElementById('msg-input');
      if (ta) ta.style.height = '';

      // Upload attachments first if any
      var fileRefs = [];
      var uploadedFiles = [];
      if (this.attachments.length) {
        for (var i = 0; i < this.attachments.length; i++) {
          var att = this.attachments[i];
          att.uploading = true;
          try {
            var uploadRes = await OpenFangAPI.upload(this.currentAgent.id, att.file);
            fileRefs.push('[File: ' + att.file.name + ']');
            uploadedFiles.push({ file_id: uploadRes.file_id, filename: uploadRes.filename, content_type: uploadRes.content_type });
          } catch(e) {
            OpenFangToast.error('Failed to upload ' + att.file.name);
            fileRefs.push('[File: ' + att.file.name + ' (upload failed)]');
          }
          att.uploading = false;
        }
        // Clean up previews
        for (var j = 0; j < this.attachments.length; j++) {
          if (this.attachments[j].preview) URL.revokeObjectURL(this.attachments[j].preview);
        }
        this.attachments = [];
      }

      // Build final message text
      var finalText = text;
      if (fileRefs.length) {
        finalText = (text ? text + '\n' : '') + fileRefs.join('\n');
      }

      // Collect image references for inline rendering
      var msgImages = uploadedFiles.filter(function(f) { return f.content_type && f.content_type.startsWith('image/'); });

      // Always show user message immediately
      this.messages.push({ id: ++msgId, role: 'user', text: finalText, meta: '', tools: [], images: msgImages, ts: Date.now() });
      this.scrollToBottom();
      localStorage.setItem('of-first-msg', 'true');

      // If already streaming, queue this message
      if (this.sending) {
        this.messageQueue.push({ text: finalText, files: uploadedFiles, images: msgImages });
        return;
      }

      this._sendPayload(finalText, uploadedFiles, msgImages);
    },

    async _sendPayload(finalText, uploadedFiles, msgImages) {
      this.sending = true;
      var turnId = this._newTurnId();
      this.activeTurn = { turnId: turnId, messageId: null, cron: false };

      // Try WebSocket first
      var wsPayload = { type: 'message', content: finalText, turn_id: turnId };
      if (uploadedFiles && uploadedFiles.length) wsPayload.attachments = uploadedFiles;
      if (OpenFangAPI.wsSend(wsPayload)) {
        var placeholder = {
          id: ++msgId,
          role: 'agent',
          text: '',
          meta: '',
          thinking: true,
          streaming: true,
          tools: [],
          ts: Date.now(),
          _turnId: turnId
        };
        this.messages.push(placeholder);
        this.activeTurn.messageId = placeholder.id;
        this.scrollToBottom();
        return;
      }

      // HTTP fallback
      var t = typeof window.t === 'function' ? window.t : function(s) { return s; };
      if (!OpenFangAPI.isWsConnected()) {
        OpenFangToast.info(t('chat.using_http_mode'));
      }
      var httpPlaceholder = {
        id: ++msgId,
        role: 'agent',
        text: '',
        meta: '',
        thinking: true,
        streaming: true,
        tools: [],
        ts: Date.now(),
        _turnId: turnId
      };
      this.messages.push(httpPlaceholder);
      this.activeTurn.messageId = httpPlaceholder.id;
      this.scrollToBottom();

      try {
        var httpBody = { message: finalText };
        if (uploadedFiles && uploadedFiles.length) httpBody.attachments = uploadedFiles;
        var res = await OpenFangAPI.post('/api/agents/' + this.currentAgent.id + '/message', httpBody);
        var httpMeta = (res.input_tokens || 0) + ' in / ' + (res.output_tokens || 0) + ' out';
        if (res.cost_usd != null) httpMeta += ' | $' + res.cost_usd.toFixed(4);
        if (res.iterations) httpMeta += ' | ' + res.iterations + ' iter';
        var httpKeep = this._findMessageById(this.activeTurn.messageId);
        if (httpKeep) {
          httpKeep.text = res.response;
          httpKeep.meta = httpMeta;
          httpKeep.thinking = false;
          httpKeep.streaming = false;
          httpKeep.ts = Date.now();
          var httpIdx = this.messages.indexOf(httpKeep);
          if (httpIdx !== -1) this.messages.splice(httpIdx, 1, httpKeep);
        } else {
          this.messages.push({
            id: ++msgId,
            role: 'agent',
            text: res.response,
            meta: httpMeta,
            tools: [],
            ts: Date.now(),
            _turnId: turnId
          });
        }
      } catch(e) {
        this._removeTurnTransients(this.activeTurn, null);
        this.messages.push({
          id: ++msgId,
          role: 'system',
          text: 'Error: ' + e.message,
          meta: '',
          tools: [],
          ts: Date.now(),
          _turnId: turnId
        });
      }
      this.activeTurn = null;
      this.sending = false;
      this.scrollToBottom();
      // Process next queued message
      var self = this;
      this.$nextTick(function() {
        var el = document.getElementById('msg-input'); if (el) el.focus();
        self._processQueue();
      });
    },

    // Stop the current agent run
    stopAgent: function() {
      if (!this.currentAgent) return;
      var self = this;
      OpenFangAPI.post('/api/agents/' + this.currentAgent.id + '/stop', {}).then(function(res) {
        self.messages.push({ id: ++msgId, role: 'system', text: res.message || 'Run cancelled', meta: '', tools: [], ts: Date.now() });
        self.sending = false;
        self.scrollToBottom();
        self.$nextTick(function() { self._processQueue(); });
      }).catch(function(e) { OpenFangToast.error('Stop failed: ' + e.message); });
    },

    killAgent() {
      if (!this.currentAgent) return;
      var self = this;
      var t = typeof window.t === 'function' ? window.t : function(s) { return s; };
      var name = this.currentAgent.name;
      OpenFangToast.confirm(t('chat.stop_agent_title'), t('chat.stop_agent_confirm') + ' "' + name + '"?', async function() {
        try {
          await OpenFangAPI.del('/api/agents/' + self.currentAgent.id);
          OpenFangAPI.wsDisconnect();
          self._wsAgent = null;
          self.currentAgent = null;
          self.messages = [];
          try { localStorage.removeItem('of-active-agent'); } catch(e) { /* ignore */ }
          OpenFangToast.success(t('chat.agent_stopped') + ' "' + name + '"');
          Alpine.store('app').refreshAgents();
        } catch(e) {
          OpenFangToast.error(t('chat.stop_agent_failed') + ': ' + e.message);
        }
      });
    },

    // Permanently uninstall the agent: kill + remove ~/.openfang/agents/<name>/
    // Issue #1163.
    uninstallAgent: function() {
      if (!this.currentAgent) return;
      var self = this;
      var name = this.currentAgent.name;
      var agentId = this.currentAgent.id;
      OpenFangToast.confirm(
        'Uninstall Agent',
        'Uninstall agent "' + name + '"? This stops the agent AND deletes its files from your workspace. This cannot be undone.',
        async function() {
          try {
            var res = await OpenFangAPI.del('/api/agents/' + agentId + '/uninstall');
            OpenFangAPI.wsDisconnect();
            self._wsAgent = null;
            self.currentAgent = null;
            self.messages = [];
            try { localStorage.removeItem('of-active-agent'); } catch(e) { /* ignore */ }
            var msg = 'Agent "' + name + '" uninstalled';
            if (res && res.dir_removed === false) {
              msg += ' (no on-disk files found)';
            }
            OpenFangToast.success(msg);
            Alpine.store('app').refreshAgents();
          } catch(e) {
            OpenFangToast.error('Failed to uninstall agent: ' + e.message);
          }
        }
      );
    },

    _latexTimer: null,
    scrollToBottom() {
      var self = this;
      var el = document.getElementById('messages');
      if (el) self.$nextTick(function() {
        el.scrollTop = el.scrollHeight;
        // Debounce LaTeX rendering to avoid running on every streaming token
        if (self._latexTimer) clearTimeout(self._latexTimer);
        self._latexTimer = setTimeout(function() { renderLatex(el); }, 150);
      });
    },

    addFiles(files) {
      var self = this;
      var allowed = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain', 'application/pdf',
                      'text/markdown', 'application/json', 'text/csv'];
      var allowedExts = ['.txt', '.pdf', '.md', '.json', '.csv'];
      for (var i = 0; i < files.length; i++) {
        var file = files[i];
        if (file.size > 10 * 1024 * 1024) {
          OpenFangToast.warn('File "' + file.name + '" exceeds 10MB limit');
          continue;
        }
        var typeOk = allowed.indexOf(file.type) !== -1;
        if (!typeOk) {
          var ext = file.name.lastIndexOf('.') !== -1 ? file.name.substring(file.name.lastIndexOf('.')).toLowerCase() : '';
          typeOk = allowedExts.indexOf(ext) !== -1 || file.type.startsWith('image/');
        }
        if (!typeOk) {
          OpenFangToast.warn('File type not supported: ' + file.name);
          continue;
        }
        var preview = null;
        if (file.type.startsWith('image/')) {
          preview = URL.createObjectURL(file);
        }
        self.attachments.push({ file: file, preview: preview, uploading: false });
      }
    },

    removeAttachment(idx) {
      var att = this.attachments[idx];
      if (att && att.preview) URL.revokeObjectURL(att.preview);
      this.attachments.splice(idx, 1);
    },

    handleDrop(e) {
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        this.addFiles(e.dataTransfer.files);
      }
    },

    isGrouped(idx) {
      if (idx === 0) return false;
      var prev = this.messages[idx - 1];
      var curr = this.messages[idx];
      return prev && curr && prev.role === curr.role && !curr.thinking && !prev.thinking;
    },

    // Strip raw function-call text that some models (Llama, Groq, etc.) leak into output.
    // These models don't use proper tool_use blocks — they output function calls as plain text.
    sanitizeToolText: function(text) {
      if (!text) return text;
      // Pattern: tool_name</function={"key":"value"} or tool_name</function,{...}
      text = text.replace(/\s*\w+<\/function[=,]?\s*\{[\s\S]*$/gm, '');
      // Pattern: <function=tool_name>{...}</function>
      text = text.replace(/<function=\w+>[\s\S]*?<\/function>/g, '');
      // Pattern: tool_name{"type":"function",...}
      text = text.replace(/\s*\w+\{"type"\s*:\s*"function"[\s\S]*$/gm, '');
      // Pattern: lone </function...> tags
      text = text.replace(/<\/function[^>]*>/g, '');
      // Pattern: <|python_tag|> or similar special tokens
      text = text.replace(/<\|[\w_]+\|>/g, '');
      return text.trim();
    },

    formatToolJson: function(text) {
      if (!text) return '';
      if (typeof text === 'object') {
        return JSON.stringify(text, null, 2);
      }
      try { return JSON.stringify(JSON.parse(text), null, 2); }
      catch(e) { return text; }
    },

    // Voice: start recording
    startRecording: async function() {
      if (this.recording) return;
      try {
        var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        var mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' :
                       MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/ogg';
        this._audioChunks = [];
        this._mediaRecorder = new MediaRecorder(stream, { mimeType: mimeType });
        var self = this;
        this._mediaRecorder.ondataavailable = function(e) {
          if (e.data.size > 0) self._audioChunks.push(e.data);
        };
        this._mediaRecorder.onstop = function() {
          stream.getTracks().forEach(function(t) { t.stop(); });
          self._handleRecordingComplete();
        };
        this._mediaRecorder.start(250);
        this.recording = true;
        this.recordingTime = 0;
        this._recordingTimer = setInterval(function() { self.recordingTime++; }, 1000);
      } catch(e) {
        if (typeof OpenFangToast !== 'undefined') OpenFangToast.error('Microphone access denied');
      }
    },

    // Voice: stop recording
    stopRecording: function() {
      if (!this.recording || !this._mediaRecorder) return;
      this._mediaRecorder.stop();
      this.recording = false;
      if (this._recordingTimer) { clearInterval(this._recordingTimer); this._recordingTimer = null; }
    },

    // Voice: handle completed recording — upload and transcribe
    _handleRecordingComplete: async function() {
      if (!this._audioChunks.length || !this.currentAgent) return;
      var blob = new Blob(this._audioChunks, { type: this._audioChunks[0].type || 'audio/webm' });
      this._audioChunks = [];
      if (blob.size < 100) return; // too small

      // Show a temporary "Transcribing..." message
      this.messages.push({ id: ++msgId, role: 'system', text: 'Transcribing audio...', thinking: true, ts: Date.now(), tools: [] });
      this.scrollToBottom();

      try {
        // Upload audio file
        var ext = blob.type.includes('webm') ? 'webm' : blob.type.includes('ogg') ? 'ogg' : 'mp3';
        var file = new File([blob], 'voice_' + Date.now() + '.' + ext, { type: blob.type });
        var upload = await OpenFangAPI.upload(this.currentAgent.id, file);

        // Remove the "Transcribing..." message
        this.messages = this.messages.filter(function(m) { return !m.thinking || m.role !== 'system'; });

        // Use server-side transcription if available, otherwise fall back to placeholder
        var text = (upload.transcription && upload.transcription.trim())
          ? upload.transcription.trim()
          : '[Voice message - audio: ' + upload.filename + ']';
        this._sendPayload(text, [upload], []);
      } catch(e) {
        this.messages = this.messages.filter(function(m) { return !m.thinking || m.role !== 'system'; });
        if (typeof OpenFangToast !== 'undefined') OpenFangToast.error('Failed to upload audio: ' + (e.message || 'unknown error'));
      }
    },

    // Voice: format recording time as MM:SS
    formatRecordingTime: function() {
      var m = Math.floor(this.recordingTime / 60);
      var s = this.recordingTime % 60;
      return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
    },

    // Search: toggle open/close
    toggleSearch: function() {
      this.searchOpen = !this.searchOpen;
      if (this.searchOpen) {
        var self = this;
        this.$nextTick(function() {
          var el = document.getElementById('chat-search-input');
          if (el) el.focus();
        });
      } else {
        this.searchQuery = '';
      }
    },

    // Search: filter messages by query
    get filteredMessages() {
      if (!this.searchQuery.trim()) return this.messages;
      var q = this.searchQuery.toLowerCase();
      return this.messages.filter(function(m) {
        return (m.text && m.text.toLowerCase().indexOf(q) !== -1) ||
               (m.tools && m.tools.some(function(t) { return t.name.toLowerCase().indexOf(q) !== -1; }));
      });
    },

    // Search: highlight matched text in a string
    highlightSearch: function(html) {
      if (!this.searchQuery.trim() || !html) return html;
      var q = this.searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      var regex = new RegExp('(' + q + ')', 'gi');
      return html.replace(regex, '<mark style="background:var(--warning);color:var(--bg);border-radius:2px;padding:0 2px">$1</mark>');
    },

    renderMarkdown: renderMarkdown,
    escapeHtml: escapeHtml
  };
}
