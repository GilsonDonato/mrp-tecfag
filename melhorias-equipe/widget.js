(function () {
    if (window.__TECFAG_VOZ_EQUIPE_LOADED__) return;
    window.__TECFAG_VOZ_EQUIPE_LOADED__ = true;

    const MAX_AUDIO_SECONDS = 45;

    function detectModuleConfig() {
        const p = (window.location.pathname || '/').toLowerCase();
        if (p.startsWith('/pecas')) {
            return { key: 'PECAS', label: 'Peças Sob Encomenda & Reposição', slot: 'header.topbar .top-actions', beforeSel: '#logged-user-pill' };
        }
        if (p.startsWith('/segregados-qr')) {
            return { key: 'SEGREGADOS_QR', label: 'Oficina QR Code (Chão de Fábrica)', slot: '.top-brand', compact: true, isQrFloor: true };
        }
        if (p.startsWith('/segregados')) {
            return { key: 'SEGREGADOS', label: 'Máquinas Segregadas (Local 0013)', slot: 'header.topbar .top-actions' };
        }
        if (p.startsWith('/motorista') || p.startsWith('/reservar')) {
            return { key: 'MOTORISTA', label: 'App do Motorista (Frota)', slot: 'header .header-right', compact: true };
        }
        if (p.startsWith('/frota')) {
            return { key: 'FROTA', label: 'Central de Gestão de Frota', slot: '.topbar .top-actions', beforeSel: '#btn-mgr-logout' };
        }
        if (p.startsWith('/agenda')) {
            return { key: 'AGENDA', label: 'Minha Agenda & Marcos MRP', slot: 'header.topbar .top-actions' };
        }
        if (p.startsWith('/checklist-pedidos')) {
            return { key: 'CHECKLIST', label: 'Checklist Técnico & Pedidos', slot: '.topbar .top-actions', isTestModule: true };
        }
        if (p.startsWith('/sou-sua-voz') || p.startsWith('/eu-sou-sua-voz')) {
            return { key: 'RECEPCAO', label: 'Central da Recepção / Sou Sua Voz', slot: '.topbar .top-actions', beforeSel: '#btn-topbar-excel', isTestModule: true };
        }
        if (p.startsWith('/credito-alcada') || p.startsWith('/aprovacao-credito')) {
            return { key: 'CREDITO', label: 'Aprovação de Crédito & Balcão Interno', slot: '.topbar .top-actions', isTestModule: true };
        }
        return { key: 'MRP_PRINCIPAL', label: 'MRP Principal (Projetos & Estoque)', slot: '.header-actions', beforeSel: '#btn-header-parts-module' };
    }

    const MOD = detectModuleConfig();

    const STATE = {
        bootstrapped: false,
        lastTokenSig: '',
        actor: null,
        myItems: [],
        unreadRepliesCount: 0,
        adminSummary: null,
        allItems: [],
        activeTab: 'SEND', // 'SEND' | 'DIRECTOR'
        category: 'BUROCRACIA',
        contextSnapshot: '',
        recording: false,
        recSeconds: 0,
        recTimer: null,
        mediaRecorder: null,
        mediaStream: null,
        audioBlob: null,
        audioUrl: '',
        audioDurationSec: 0,
        screenshotFile: null,
        screenshotUrl: '',
        adminModuleFilter: 'ALL',
        adminStatusFilter: 'OPEN',
        playbackRate: 1.0
    };

    function getAuthHeaders() {
        const tok = localStorage.getItem('tecfag_session_token') || '';
        if (tok) {
            return { 'Authorization': 'Bearer ' + tok };
        }
        if (MOD.isQrFloor) {
            const qrId = localStorage.getItem('tecfag_qr_tech_id') || '';
            if (qrId) {
                let qrName = '';
                const selBtn = document.querySelector('.timer-pick-btn.selected strong, .timer-pick-btn.selected');
                if (selBtn) qrName = (selBtn.textContent || '').trim().split('\n')[0].trim();
                return {
                    'x-qr-tech-id': qrId,
                    'x-qr-tech-name': encodeURIComponent(qrName)
                };
            }
        }
        return null;
    }

    function getMediaAuthQuery() {
        const tok = localStorage.getItem('tecfag_session_token') || '';
        if (tok) return 'token=' + encodeURIComponent(tok);
        if (MOD.isQrFloor) {
            const qrId = localStorage.getItem('tecfag_qr_tech_id') || '';
            if (qrId) return 'qr_tech_id=' + encodeURIComponent(qrId);
        }
        return '';
    }

    function isElementVisible(sel) {
        const el = document.querySelector(sel);
        if (!el) return false;
        const st = window.getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden' && el.offsetWidth > 0 && el.offsetHeight > 0;
    }

    function isAuthenticatedAndReady() {
        if (document.body.classList.contains('not-logged-in')) return false;
        if (isElementVisible('#login-container') || isElementVisible('#login-box') || isElementVisible('#manager-login-box') || isElementVisible('#view-login') || isElementVisible('#auth-gate')) {
            return false;
        }
        return !!getAuthHeaders();
    }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function formatDateTime(iso) {
        if (!iso) return '';
        try {
            return new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
        } catch (e) {
            return iso;
        }
    }

    function captureScreenContext() {
        const parts = [];
        // 1) Aba ativa
        const tabSelectors = [
            '.rec-nav-btn.active',
            '.nav-item.active button',
            '.tab-btn.active',
            '.tab.active',
            '.subtab.active',
            '.ws-btn.active'
        ];
        for (const s of tabSelectors) {
            const el = document.querySelector(s);
            if (el && el.offsetWidth > 0) {
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
                if (txt) {
                    parts.push('Aba: ' + txt);
                    break;
                }
            }
        }
        // 2) Modal / Card aberto no momento
        const modalSelectors = [
            '.modal-backdrop.open .modal-head h3',
            '.modal.active h2, .modal.active h3',
            '#project-modal[style*="flex"] h2, #project-modal[style*="block"] h2',
            '.modal-overlay[style*="flex"] h3, .modal-overlay.active h3'
        ];
        for (const ms of modalSelectors) {
            const mel = document.querySelector(ms);
            if (mel && mel.offsetWidth > 0) {
                const mtxt = (mel.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
                if (mtxt) {
                    parts.push('Janela aberta: ' + mtxt);
                    break;
                }
            }
        }
        // 3) Se estiver no QR da oficina, pega máquina da URL/tela
        if (MOD.isQrFloor) {
            const h = document.querySelector('h1, h2, #machine-title');
            if (h && h.textContent) parts.push('Máquina: ' + h.textContent.replace(/\s+/g, ' ').trim().slice(0, 65));
        }
        return parts.length ? parts.join(' • ') : 'Tela principal do módulo';
    }

    function injectStyles() {
        if (document.getElementById('tfv-styles')) return;
        const st = document.createElement('style');
        st.id = 'tfv-styles';
        st.textContent = `
            @media print {
                #tfv-trigger-btn, #tfv-floating-wrap, #tfv-modal-backdrop, #tfv-img-zoom-backdrop, #tfv-test-homolog-ribbon {
                    display: none !important;
                }
            }
            #tfv-test-homolog-ribbon {
                display: none;
                width: 100%;
                background: linear-gradient(90deg, rgba(245, 158, 11, 0.19) 0%, rgba(217, 119, 6, 0.10) 55%, rgba(245, 158, 11, 0.16) 100%);
                border-bottom: 1.5px dashed rgba(251, 191, 36, 0.62);
                padding: 7px 24px;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
                flex-wrap: wrap;
                font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
                z-index: 95;
            }
            .tfv-test-pill {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                background: #f59e0b;
                color: #0f172a;
                font-size: 0.7rem;
                font-weight: 900;
                letter-spacing: 0.04em;
                text-transform: uppercase;
                padding: 3px 10px;
                border-radius: 999px;
                box-shadow: 0 2px 8px rgba(245, 158, 11, 0.35);
                flex-shrink: 0;
            }
            .tfv-trigger-btn {
                appearance: none;
                border: 1.5px solid rgba(251, 191, 36, 0.55);
                background: linear-gradient(180deg, rgba(245, 158, 11, 0.18) 0%, rgba(217, 119, 6, 0.12) 100%);
                color: #fef3c7;
                font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
                font-size: 0.77rem;
                font-weight: 700;
                padding: 7px 13px;
                border-radius: 8px;
                cursor: pointer;
                display: none;
                align-items: center;
                gap: 7px;
                white-space: nowrap;
                box-shadow: 0 2px 10px rgba(245, 158, 11, 0.16);
                transition: all 0.15s ease;
                text-decoration: none;
                line-height: 1.2;
            }
            .tfv-trigger-btn:hover {
                background: linear-gradient(180deg, rgba(245, 158, 11, 0.28) 0%, rgba(217, 119, 6, 0.2) 100%);
                border-color: #fbbf24;
                color: #ffffff;
                transform: translateY(-1px);
            }
            .tfv-trigger-btn.tfv-director-mode {
                border-color: rgba(56, 189, 248, 0.55);
                background: linear-gradient(180deg, rgba(14, 165, 233, 0.2) 0%, rgba(2, 132, 199, 0.13) 100%);
                color: #e0f2fe;
                box-shadow: 0 2px 10px rgba(14, 165, 233, 0.18);
            }
            .tfv-trigger-btn.tfv-director-mode:hover {
                border-color: #38bdf8;
                background: linear-gradient(180deg, rgba(14, 165, 233, 0.3) 0%, rgba(2, 132, 199, 0.22) 100%);
                color: #fff;
            }
            .tfv-trigger-btn.tfv-compact {
                padding: 5px 10px;
                font-size: 0.72rem;
            }
            .tfv-badge {
                display: none;
                font-size: 0.68rem;
                font-weight: 800;
                padding: 1px 7px;
                border-radius: 999px;
                background: #ef4444;
                color: #ffffff;
                font-variant-numeric: tabular-nums;
            }
            .tfv-badge.tfv-badge-reply {
                background: #10b981;
                color: #022c22;
            }
            #tfv-floating-wrap {
                position: fixed;
                right: 18px;
                bottom: 18px;
                z-index: 9500;
            }
            #tfv-modal-backdrop {
                position: fixed;
                inset: 0;
                background: rgba(3, 7, 18, 0.78);
                backdrop-filter: blur(4px);
                z-index: 99000;
                display: none;
                align-items: center;
                justify-content: center;
                padding: 16px;
                font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
            }
            #tfv-modal-backdrop.open { display: flex; }
            .tfv-modal {
                width: 100%;
                max-width: 680px;
                max-height: 91vh;
                background: #0f172a;
                border: 1px solid rgba(148, 163, 184, 0.28);
                border-radius: 14px;
                color: #f1f5f9;
                display: flex;
                flex-direction: column;
                box-shadow: 0 25px 65px rgba(0, 0, 0, 0.72);
                overflow: hidden;
            }
            .tfv-modal.tfv-wide { max-width: 920px; }
            .tfv-head {
                padding: 15px 20px;
                background: #131e33;
                border-bottom: 1px solid rgba(148, 163, 184, 0.18);
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                gap: 12px;
            }
            .tfv-close {
                appearance: none;
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(148,163,184,0.2);
                color: #cbd5e1;
                width: 30px;
                height: 30px;
                border-radius: 7px;
                cursor: pointer;
                font-size: 0.9rem;
                font-weight: 700;
            }
            .tfv-close:hover { background: rgba(255,255,255,0.14); color: #fff; }
            .tfv-tabs {
                display: none;
                background: #0b1220;
                border-bottom: 1px solid rgba(148, 163, 184, 0.16);
                padding: 0 18px;
                gap: 6px;
            }
            .tfv-tabs.visible { display: flex; }
            .tfv-tab {
                appearance: none;
                background: transparent;
                border: none;
                border-bottom: 2.5px solid transparent;
                color: #94a3b8;
                font-family: inherit;
                font-size: 0.79rem;
                font-weight: 700;
                padding: 10px 14px;
                cursor: pointer;
            }
            .tfv-tab.active {
                color: #38bdf8;
                border-bottom-color: #38bdf8;
            }
            .tfv-body {
                padding: 18px 20px;
                overflow-y: auto;
                flex: 1;
            }
            .tfv-cat-grid {
                display: grid;
                grid-template-columns: repeat(3, 1fr);
                gap: 8px;
                margin-bottom: 14px;
            }
            @media (max-width: 560px) {
                .tfv-cat-grid { grid-template-columns: 1fr; }
            }
            .tfv-cat-btn {
                appearance: none;
                background: #162136;
                border: 1.5px solid rgba(148, 163, 184, 0.25);
                border-radius: 9px;
                padding: 10px 11px;
                color: #cbd5e1;
                font-family: inherit;
                text-align: left;
                cursor: pointer;
                transition: all 0.13s;
            }
            .tfv-cat-btn:hover { border-color: #64748b; color: #fff; }
            .tfv-cat-btn.active[data-cat="BUROCRACIA"] {
                background: rgba(245, 158, 11, 0.16);
                border-color: #f59e0b;
                color: #fff;
            }
            .tfv-cat-btn.active[data-cat="ERRO"] {
                background: rgba(239, 68, 68, 0.16);
                border-color: #ef4444;
                color: #fff;
            }
            .tfv-cat-btn.active[data-cat="IDEIA"] {
                background: rgba(14, 165, 233, 0.16);
                border-color: #0ea5e9;
                color: #fff;
            }
            .tfv-voice-box {
                background: linear-gradient(180deg, #17253d 0%, #121d30 100%);
                border: 1.5px solid rgba(56, 189, 248, 0.35);
                border-radius: 10px;
                padding: 12px 14px;
                margin-bottom: 12px;
            }
            .tfv-rec-btn {
                appearance: none;
                border: 1px solid #0ea5e9;
                background: #0284c7;
                color: #fff;
                font-family: inherit;
                font-size: 0.81rem;
                font-weight: 700;
                padding: 9px 16px;
                border-radius: 999px;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                gap: 7px;
            }
            .tfv-rec-btn:hover { background: #0369a1; }
            .tfv-rec-btn.recording {
                background: #dc2626;
                border-color: #f87171;
                animation: tfvPulse 1.2s infinite;
            }
            @keyframes tfvPulse {
                0% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.6); }
                70% { box-shadow: 0 0 0 9px rgba(239, 68, 68, 0); }
                100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0); }
            }
            .tfv-textarea {
                width: 100%;
                min-height: 76px;
                background: #090f1c;
                border: 1.5px solid rgba(125, 211, 252, 0.32);
                border-radius: 9px;
                padding: 10px 12px;
                color: #fff;
                font-family: inherit;
                font-size: 0.82rem;
                resize: vertical;
                outline: none;
            }
            .tfv-textarea:focus {
                border-color: #38bdf8;
                box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.2);
            }
            .tfv-btn {
                appearance: none;
                border: 1px solid rgba(148, 163, 184, 0.32);
                background: #1e293b;
                color: #e2e8f0;
                font-family: inherit;
                font-size: 0.77rem;
                font-weight: 600;
                padding: 7px 13px;
                border-radius: 7px;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                gap: 6px;
            }
            .tfv-btn:hover { background: #283548; color: #fff; }
            .tfv-btn-primary {
                background: #059669;
                border-color: #10b981;
                color: #fff;
                font-weight: 700;
                padding: 9px 18px;
                font-size: 0.82rem;
            }
            .tfv-btn-primary:hover { background: #047857; }
            .tfv-card {
                background: #151f32;
                border: 1px solid rgba(148, 163, 184, 0.2);
                border-radius: 10px;
                padding: 12px 14px;
                margin-bottom: 10px;
            }
            .tfv-card.tfv-card-new {
                border-left: 4px solid #f59e0b;
            }
            .tfv-card.tfv-card-err {
                border-left: 4px solid #ef4444;
            }
            .tfv-card.tfv-card-done {
                border-left: 4px solid #10b981;
                opacity: 0.92;
            }
            .tfv-pill {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                font-size: 0.69rem;
                font-weight: 700;
                padding: 2px 8px;
                border-radius: 999px;
            }
            .tfv-kpi-grid {
                display: grid;
                grid-template-columns: repeat(4, 1fr);
                gap: 9px;
                margin-bottom: 12px;
            }
            @media (max-width: 640px) {
                .tfv-kpi-grid { grid-template-columns: repeat(2, 1fr); }
            }
            .tfv-kpi {
                background: #151f32;
                border: 1px solid rgba(148, 163, 184, 0.2);
                border-radius: 9px;
                padding: 9px 12px;
            }
            .tfv-chip {
                appearance: none;
                border: 1px solid rgba(148, 163, 184, 0.28);
                background: #141e30;
                color: #cbd5e1;
                font-family: inherit;
                font-size: 0.72rem;
                font-weight: 600;
                padding: 5px 10px;
                border-radius: 999px;
                cursor: pointer;
            }
            .tfv-chip.active {
                background: #0284c7;
                border-color: #38bdf8;
                color: #fff;
            }
            #tfv-img-zoom-backdrop {
                position: fixed;
                inset: 0;
                background: rgba(2, 6, 23, 0.9);
                z-index: 100000;
                display: none;
                align-items: center;
                justify-content: center;
                padding: 24px;
                cursor: zoom-out;
            }
            #tfv-img-zoom-backdrop.open { display: flex; }
        `;
        document.head.appendChild(st);
    }

    function mountTriggerButton() {
        if (document.getElementById('tfv-trigger-btn')) return;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'tfv-trigger-btn';
        btn.className = 'tfv-trigger-btn' + (MOD.compact ? ' tfv-compact' : '');
        btn.title = 'Relatar dificuldade, passo burocrático ou sugestão de melhoria (por áudio ou texto)';
        btn.innerHTML = `
            <span id="tfv-trigger-icon">💬</span>
            <span id="tfv-trigger-label">${MOD.compact ? 'Ajuda / Melhoria' : 'Dificuldade ou Melhoria'}</span>
            <span class="tfv-badge" id="tfv-trigger-badge">0</span>
        `;
        btn.addEventListener('click', () => window.openTecfagFeedbackModal());

        const slotEl = MOD.slot ? document.querySelector(MOD.slot) : null;
        if (slotEl) {
            const beforeEl = MOD.beforeSel ? slotEl.querySelector(MOD.beforeSel) : null;
            if (beforeEl) {
                slotEl.insertBefore(btn, beforeEl);
            } else {
                slotEl.insertBefore(btn, slotEl.firstChild);
            }
        } else {
            const wrap = document.createElement('div');
            wrap.id = 'tfv-floating-wrap';
            wrap.appendChild(btn);
            document.body.appendChild(wrap);
        }
    }

    function buildModalDom() {
        if (document.getElementById('tfv-modal-backdrop')) return;

        const backdrop = document.createElement('div');
        backdrop.id = 'tfv-modal-backdrop';
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) closeFeedbackModal();
        });

        backdrop.innerHTML = `
            <div class="tfv-modal" id="tfv-modal-card">
                <div class="tfv-head">
                    <div>
                        <div style="font-size:0.98rem; font-weight:800; color:#fff; display:flex; align-items:center; gap:8px;" id="tfv-modal-title">
                            💬 Dificuldade, Burocracia ou Melhoria
                        </div>
                        <div style="font-size:0.74rem; color:#94a3b8; margin-top:3px;" id="tfv-modal-sub">
                            🔒 Canal direto e confidencial com a Diretoria para deixar o seu trabalho mais simples.
                        </div>
                    </div>
                    <button type="button" class="tfv-close" id="tfv-btn-close" title="Fechar">✕</button>
                </div>

                <div class="tfv-tabs" id="tfv-director-tabs">
                    <button type="button" class="tfv-tab" id="tfv-tab-director" data-tab="DIRECTOR">
                        👑 Central da Diretoria (Todos os Módulos)
                    </button>
                    <button type="button" class="tfv-tab" id="tfv-tab-send" data-tab="SEND">
                        ➕ Enviar / Testar Formulário
                    </button>
                </div>

                <div class="tfv-body" id="tfv-view-send">
                    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:10px; padding:7px 11px; background:rgba(14,165,233,0.09); border:1px solid rgba(56,189,248,0.24); border-radius:8px; font-size:0.73rem; color:#bae6fd;">
                        <span id="tfv-context-pill">📍 Tela atual: ${escapeHtml(MOD.label)}</span>
                        <span style="color:#7dd3fc; font-weight:600;" id="tfv-actor-pill"></span>
                    </div>

                    <div style="font-size:0.75rem; font-weight:700; color:#e2e8f0; margin-bottom:7px;">
                        1. Sobre o que você quer falar?
                    </div>
                    <div class="tfv-cat-grid" id="tfv-cat-grid">
                        <button type="button" class="tfv-cat-btn active" data-cat="BUROCRACIA">
                            <div style="font-size:0.8rem; font-weight:800;">✂️ Passo Burocrático</div>
                            <div style="font-size:0.69rem; color:#94a3b8; margin-top:2px;">Campo repetitivo ou lento</div>
                        </button>
                        <button type="button" class="tfv-cat-btn" data-cat="ERRO">
                            <div style="font-size:0.8rem; font-weight:800;">🚨 Travou / Erro</div>
                            <div style="font-size:0.69rem; color:#94a3b8; margin-top:2px;">Algo não funcionou aqui</div>
                        </button>
                        <button type="button" class="tfv-cat-btn" data-cat="IDEIA">
                            <div style="font-size:0.8rem; font-weight:800;">💡 Ideia de Melhoria</div>
                            <div style="font-size:0.69rem; color:#94a3b8; margin-top:2px;">Sugestão p/ facilitar o dia</div>
                        </button>
                    </div>

                    <div style="font-size:0.75rem; font-weight:700; color:#e2e8f0; margin-bottom:7px;">
                        2. Fale por áudio (mais rápido!) ou escreva abaixo:
                    </div>

                    <div class="tfv-voice-box">
                        <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
                            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                                <button type="button" class="tfv-rec-btn" id="tfv-btn-rec">
                                    🎙️ Gravar Áudio (até 45s)
                                </button>
                                <span style="font-size:0.76rem; color:#cbd5e1; font-variant-numeric:tabular-nums;" id="tfv-rec-status">
                                    Clique para falar naturalmente com sua voz
                                </span>
                            </div>
                            <button type="button" class="tfv-btn" id="tfv-btn-clear-audio" style="display:none; color:#fca5a5; border-color:rgba(248,113,113,0.35);">
                                🗑️ Regravar
                            </button>
                        </div>
                        <div id="tfv-audio-preview-wrap" style="display:none; margin-top:10px;">
                            <audio id="tfv-audio-preview" controls style="width:100%; height:36px;"></audio>
                        </div>
                    </div>

                    <textarea class="tfv-textarea" id="tfv-msg-input" placeholder="Ou escreva em poucas palavras qual dificuldade encontrou ou o que podemos simplificar..."></textarea>

                    <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-top:10px;">
                        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                            <label class="tfv-btn" style="cursor:pointer; margin:0;">
                                📷 Anexar Print / Foto (ou Ctrl+V)
                                <input type="file" id="tfv-file-input" accept="image/*" style="display:none;">
                            </label>
                            <span id="tfv-img-chip" style="display:none; font-size:0.73rem; color:#6ee7b7; font-weight:600;"></span>
                            <button type="button" class="tfv-btn" id="tfv-btn-clear-img" style="display:none; padding:4px 8px; font-size:0.7rem; color:#fca5a5;">✕</button>
                        </div>

                        <button type="button" class="tfv-btn tfv-btn-primary" id="tfv-btn-submit">
                            Enviar para Diretoria →
                        </button>
                    </div>

                    <div id="tfv-status-msg" style="display:none; margin-top:10px; padding:9px 12px; border-radius:8px; font-size:0.78rem; font-weight:600;"></div>

                    <div id="tfv-my-history-wrap" style="margin-top:18px; border-top:1px solid rgba(148,163,184,0.16); padding-top:14px; display:none;">
                        <div style="font-size:0.74rem; font-weight:800; color:#94a3b8; text-transform:uppercase; letter-spacing:0.03em; margin-bottom:9px;">
                            Seus Envios & Retornos da Diretoria
                        </div>
                        <div id="tfv-my-history-list"></div>
                    </div>
                </div>

                <div class="tfv-body" id="tfv-view-director" style="display:none;">
                    <div class="tfv-kpi-grid" id="tfv-admin-kpis"></div>

                    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
                        <div style="display:flex; gap:6px; flex-wrap:wrap;" id="tfv-admin-mod-chips"></div>
                        <div style="display:flex; align-items:center; gap:6px;">
                            <button type="button" class="tfv-btn" id="tfv-btn-speed" title="Velocidade padrão ao reproduzir áudios da equipe">🎧 Áudio: 1.0x</button>
                            <select id="tfv-admin-status-sel" style="background:#090f1c; color:#e2e8f0; border:1px solid rgba(148,163,184,0.35); border-radius:7px; padding:6px 10px; font-size:0.75rem;">
                                <option value="OPEN">Pendentes (Novos + Em análise)</option>
                                <option value="NEW">Somente Novos</option>
                                <option value="RESOLVED">Já Simplificados / Resolvidos</option>
                                <option value="ALL">Todos</option>
                            </select>
                        </div>
                    </div>

                    <div id="tfv-admin-list"></div>
                </div>
            </div>
        `;
        document.body.appendChild(backdrop);

        const zoom = document.createElement('div');
        zoom.id = 'tfv-img-zoom-backdrop';
        zoom.innerHTML = `<img id="tfv-img-zoom-target" style="max-width:94vw; max-height:90vh; border-radius:10px; border:1.5px solid #38bdf8; box-shadow:0 20px 60px rgba(0,0,0,0.85);" alt="Print anexado">`;
        zoom.addEventListener('click', () => zoom.classList.remove('open'));
        document.body.appendChild(zoom);

        // Bind events
        document.getElementById('tfv-btn-close').addEventListener('click', closeFeedbackModal);
        document.getElementById('tfv-tab-director').addEventListener('click', () => switchModalTab('DIRECTOR'));
        document.getElementById('tfv-tab-send').addEventListener('click', () => switchModalTab('SEND'));

        document.querySelectorAll('#tfv-cat-grid .tfv-cat-btn').forEach((b) => {
            b.addEventListener('click', () => {
                STATE.category = b.getAttribute('data-cat') || 'BUROCRACIA';
                document.querySelectorAll('#tfv-cat-grid .tfv-cat-btn').forEach((x) => {
                    x.classList.toggle('active', x.getAttribute('data-cat') === STATE.category);
                });
            });
        });

        document.getElementById('tfv-btn-rec').addEventListener('click', toggleVoiceRecording);
        document.getElementById('tfv-btn-clear-audio').addEventListener('click', clearRecordedAudio);
        document.getElementById('tfv-file-input').addEventListener('change', (e) => {
            if (e.target.files && e.target.files[0]) setScreenshotFile(e.target.files[0]);
        });
        document.getElementById('tfv-btn-clear-img').addEventListener('click', clearScreenshotFile);
        document.getElementById('tfv-btn-submit').addEventListener('click', submitTeamFeedback);
        document.getElementById('tfv-admin-status-sel').addEventListener('change', (e) => {
            STATE.adminStatusFilter = e.target.value;
            renderDirectorCentral();
        });
        document.getElementById('tfv-btn-speed').addEventListener('click', () => {
            const rates = [1.0, 1.25, 1.5, 2.0];
            const idx = rates.indexOf(STATE.playbackRate);
            STATE.playbackRate = rates[(idx + 1) % rates.length];
            document.getElementById('tfv-btn-speed').textContent = `🎧 Áudio: ${STATE.playbackRate}x`;
            document.querySelectorAll('#tfv-admin-list audio').forEach((a) => { a.playbackRate = STATE.playbackRate; });
        });

        // Paste print directly with Ctrl+V when modal is open
        window.addEventListener('paste', (e) => {
            const bd = document.getElementById('tfv-modal-backdrop');
            if (!bd || !bd.classList.contains('open') || STATE.activeTab !== 'SEND') return;
            const items = (e.clipboardData && e.clipboardData.items) || [];
            for (let i = 0; i < items.length; i++) {
                if (items[i].type && items[i].type.startsWith('image/')) {
                    const f = items[i].getAsFile();
                    if (f) {
                        setScreenshotFile(f);
                        showInlineMsg('📷 Print da área de transferência anexado!', false);
                    }
                    break;
                }
            }
        });
    }

    function showInlineMsg(msg, isErr) {
        const box = document.getElementById('tfv-status-msg');
        if (!box) return;
        box.style.display = 'block';
        box.style.background = isErr ? 'rgba(239,68,68,0.15)' : 'rgba(16,185,129,0.15)';
        box.style.border = isErr ? '1px solid rgba(239,68,68,0.4)' : '1px solid rgba(16,185,129,0.4)';
        box.style.color = isErr ? '#fecaca' : '#a7f3d0';
        box.textContent = msg;
        clearTimeout(window.__tfvMsgTimer);
        window.__tfvMsgTimer = setTimeout(() => { box.style.display = 'none'; }, 5500);
    }

    function setScreenshotFile(file) {
        if (STATE.screenshotUrl) URL.revokeObjectURL(STATE.screenshotUrl);
        STATE.screenshotFile = file;
        STATE.screenshotUrl = URL.createObjectURL(file);
        const chip = document.getElementById('tfv-img-chip');
        const clr = document.getElementById('tfv-btn-clear-img');
        if (chip) {
            chip.textContent = `✓ Imagem pronta (${Math.max(1, Math.round(file.size / 1024))} KB)`;
            chip.style.display = 'inline';
        }
        if (clr) clr.style.display = 'inline-flex';
    }

    function clearScreenshotFile() {
        if (STATE.screenshotUrl) URL.revokeObjectURL(STATE.screenshotUrl);
        STATE.screenshotFile = null;
        STATE.screenshotUrl = '';
        const inp = document.getElementById('tfv-file-input');
        if (inp) inp.value = '';
        const chip = document.getElementById('tfv-img-chip');
        const clr = document.getElementById('tfv-btn-clear-img');
        if (chip) chip.style.display = 'none';
        if (clr) clr.style.display = 'none';
    }

    function pickSupportedAudioMime() {
        if (typeof MediaRecorder === 'undefined') return '';
        const candidates = [
            'audio/webm;codecs=opus',
            'audio/webm',
            'audio/mp4',
            'audio/ogg;codecs=opus'
        ];
        for (const c of candidates) {
            if (!MediaRecorder.isTypeSupported || MediaRecorder.isTypeSupported(c)) return c;
        }
        return '';
    }

    async function toggleVoiceRecording() {
        if (STATE.recording) {
            stopVoiceRecording();
            return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            showInlineMsg('Seu navegador não liberou microfone nesta janela. Você pode escrever normalmente abaixo.', true);
            return;
        }
        try {
            clearRecordedAudio();
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            STATE.mediaStream = stream;
            const mimeType = pickSupportedAudioMime();
            const opts = mimeType ? { mimeType, audioBitsPerSecond: 32000 } : { audioBitsPerSecond: 32000 };
            const rec = new MediaRecorder(stream, opts);
            const chunks = [];

            rec.ondataavailable = (ev) => {
                if (ev.data && ev.data.size > 0) chunks.push(ev.data);
            };
            rec.onstop = () => {
                const finalMime = rec.mimeType || mimeType || 'audio/webm';
                const blob = new Blob(chunks, { type: finalMime });
                STATE.audioBlob = blob;
                STATE.audioDurationSec = Math.max(1, STATE.recSeconds);
                STATE.audioUrl = URL.createObjectURL(blob);
                const prev = document.getElementById('tfv-audio-preview');
                const wrap = document.getElementById('tfv-audio-preview-wrap');
                const clr = document.getElementById('tfv-btn-clear-audio');
                const st = document.getElementById('tfv-rec-status');
                if (prev) prev.src = STATE.audioUrl;
                if (wrap) wrap.style.display = 'block';
                if (clr) clr.style.display = 'inline-flex';
                if (st) st.textContent = `✓ Áudio gravado (${STATE.audioDurationSec}s • ${Math.max(1, Math.round(blob.size / 1024))} KB)`;
                stopMediaTracks();
            };

            STATE.mediaRecorder = rec;
            STATE.recording = true;
            STATE.recSeconds = 0;
            rec.start(250);

            const btn = document.getElementById('tfv-btn-rec');
            const st = document.getElementById('tfv-rec-status');
            if (btn) {
                btn.classList.add('recording');
                btn.textContent = '⏹ Parar Gravação';
            }
            if (st) st.textContent = `● Gravando... 0:00 / 0:${MAX_AUDIO_SECONDS}`;

            clearInterval(STATE.recTimer);
            STATE.recTimer = setInterval(() => {
                STATE.recSeconds++;
                const s = String(STATE.recSeconds).padStart(2, '0');
                if (st) st.textContent = `● Gravando... 0:${s} / 0:${MAX_AUDIO_SECONDS}`;
                if (STATE.recSeconds >= MAX_AUDIO_SECONDS) {
                    stopVoiceRecording();
                }
            }, 1000);
        } catch (err) {
            showInlineMsg('Permissão de microfone bloqueada no navegador. Libere o cadeado do site ou digite sua mensagem.', true);
        }
    }

    function stopMediaTracks() {
        if (STATE.mediaStream) {
            STATE.mediaStream.getTracks().forEach((t) => t.stop());
            STATE.mediaStream = null;
        }
    }

    function stopVoiceRecording() {
        clearInterval(STATE.recTimer);
        STATE.recording = false;
        const btn = document.getElementById('tfv-btn-rec');
        if (btn) {
            btn.classList.remove('recording');
            btn.textContent = '🎙️ Gravar Áudio (até 45s)';
        }
        if (STATE.mediaRecorder && STATE.mediaRecorder.state !== 'inactive') {
            try { STATE.mediaRecorder.stop(); } catch (e) {}
        } else {
            stopMediaTracks();
        }
    }

    function clearRecordedAudio() {
        if (STATE.recording) stopVoiceRecording();
        if (STATE.audioUrl) URL.revokeObjectURL(STATE.audioUrl);
        STATE.audioBlob = null;
        STATE.audioUrl = '';
        STATE.audioDurationSec = 0;
        const prev = document.getElementById('tfv-audio-preview');
        const wrap = document.getElementById('tfv-audio-preview-wrap');
        const clr = document.getElementById('tfv-btn-clear-audio');
        const st = document.getElementById('tfv-rec-status');
        if (prev) { prev.pause(); prev.removeAttribute('src'); }
        if (wrap) wrap.style.display = 'none';
        if (clr) clr.style.display = 'none';
        if (st) st.textContent = 'Clique para falar naturalmente com sua voz';
    }

    async function fetchBootstrap() {
        const headers = getAuthHeaders();
        if (!headers) return;
        try {
            const res = await fetch('/api/team-feedback/bootstrap', { headers });
            if (!res.ok) return;
            const data = await res.json();
            STATE.bootstrapped = true;
            STATE.actor = data.actor || null;
            STATE.myItems = data.myItems || [];
            STATE.unreadRepliesCount = Number(data.unreadRepliesCount) || 0;
            STATE.adminSummary = data.adminSummary || null;
            STATE.allItems = data.allItems || [];
            updateTriggerButtonBadge();
        } catch (e) {}
    }

    function updateTriggerButtonBadge() {
        const btn = document.getElementById('tfv-trigger-btn');
        const lbl = document.getElementById('tfv-trigger-label');
        const bdg = document.getElementById('tfv-trigger-badge');
        if (!btn || !lbl || !bdg) return;

        const isDir = !!(STATE.actor && STATE.actor.isDirector);
        btn.classList.toggle('tfv-director-mode', isDir);

        if (isDir) {
            lbl.textContent = MOD.compact ? 'Voz Equipe' : 'Voz da Equipe';
            const newCnt = (STATE.adminSummary && STATE.adminSummary.new_count) || 0;
            const openCnt = STATE.adminSummary ? (STATE.adminSummary.erro_open_count + STATE.adminSummary.burocracia_open_count + STATE.adminSummary.ideia_open_count) : 0;
            if (newCnt > 0) {
                bdg.style.display = 'inline-block';
                bdg.className = 'tfv-badge';
                bdg.textContent = `${newCnt} novo${newCnt > 1 ? 's' : ''}`;
            } else if (openCnt > 0) {
                bdg.style.display = 'inline-block';
                bdg.className = 'tfv-badge';
                bdg.style.background = '#0284c7';
                bdg.textContent = String(openCnt);
            } else {
                bdg.style.display = 'none';
            }
        } else {
            lbl.textContent = MOD.compact ? 'Ajuda / Melhoria' : 'Dificuldade ou Melhoria';
            if (STATE.unreadRepliesCount > 0) {
                bdg.style.display = 'inline-block';
                bdg.className = 'tfv-badge tfv-badge-reply';
                bdg.textContent = `${STATE.unreadRepliesCount} retorno`;
            } else {
                bdg.style.display = 'none';
            }
        }
    }

    function getCategoryBadgeHtml(cat) {
        if (cat === 'ERRO') return `<span class="tfv-pill" style="background:rgba(239,68,68,0.18);color:#fca5a5;border:1px solid rgba(239,68,68,0.35);">🚨 Travou / Erro</span>`;
        if (cat === 'IDEIA') return `<span class="tfv-pill" style="background:rgba(14,165,233,0.18);color:#7dd3fc;border:1px solid rgba(14,165,233,0.35);">💡 Ideia de Melhoria</span>`;
        return `<span class="tfv-pill" style="background:rgba(245,158,11,0.18);color:#fcd34d;border:1px solid rgba(245,158,11,0.35);">✂️ Passo Burocrático</span>`;
    }

    function getStatusBadgeHtml(status) {
        if (status === 'RESOLVED') return `<span class="tfv-pill" style="background:rgba(16,185,129,0.18);color:#6ee7b7;border:1px solid rgba(16,185,129,0.35);">✅ Simplificado / Resolvido</span>`;
        if (status === 'ANALYZING') return `<span class="tfv-pill" style="background:rgba(56,189,248,0.16);color:#bae6fd;border:1px solid rgba(56,189,248,0.35);">👀 Em análise pela Diretoria</span>`;
        return `<span class="tfv-pill" style="background:rgba(148,163,184,0.16);color:#cbd5e1;">⏳ Recebido</span>`;
    }

    function renderMyHistory() {
        const wrap = document.getElementById('tfv-my-history-wrap');
        const list = document.getElementById('tfv-my-history-list');
        if (!wrap || !list) return;
        const items = STATE.myItems || [];
        if (!items.length) {
            wrap.style.display = 'none';
            return;
        }
        wrap.style.display = 'block';
        const q = getMediaAuthQuery();

        list.innerHTML = items.map((it) => `
            <div class="tfv-card ${it.status === 'RESOLVED' ? 'tfv-card-done' : ''}">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:6px;">
                    <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                        ${getCategoryBadgeHtml(it.category)}
                        ${getStatusBadgeHtml(it.status)}
                    </div>
                    <span style="font-size:0.7rem; color:#94a3b8;">${escapeHtml(it.module_label)} • ${formatDateTime(it.created_at)}</span>
                </div>
                ${it.message ? `<div style="font-size:0.8rem; color:#f1f5f9; line-height:1.45; margin-top:4px;">${escapeHtml(it.message)}</div>` : ''}
                ${it.has_audio ? `<audio controls preload="none" src="/api/team-feedback/media/${encodeURIComponent(it.audio_filename)}?${q}" style="width:100%; height:34px; margin-top:7px;"></audio>` : ''}
                ${it.admin_reply ? `
                    <div style="margin-top:8px; padding:8px 11px; background:rgba(16,185,129,0.12); border-left:3px solid #10b981; border-radius:6px; font-size:0.77rem; color:#d1fae5;">
                        <strong>Retorno da Diretoria:</strong> ${escapeHtml(it.admin_reply)}
                    </div>
                ` : ''}
            </div>
        `).join('');
    }

    function renderDirectorCentral() {
        const kpiBox = document.getElementById('tfv-admin-kpis');
        const modBox = document.getElementById('tfv-admin-mod-chips');
        const listBox = document.getElementById('tfv-admin-list');
        if (!kpiBox || !modBox || !listBox) return;

        const sum = STATE.adminSummary || { new_count: 0, erro_open_count: 0, burocracia_open_count: 0, resolved_count: 0, by_module: {} };
        kpiBox.innerHTML = `
            <div class="tfv-kpi">
                <div style="font-size:0.68rem; color:#94a3b8; font-weight:700; text-transform:uppercase;">Novos Não Lidos</div>
                <div style="font-size:1.35rem; font-weight:800; color:#fbbf24; margin-top:2px;">${sum.new_count || 0}</div>
            </div>
            <div class="tfv-kpi">
                <div style="font-size:0.68rem; color:#94a3b8; font-weight:700; text-transform:uppercase;">🚨 Travou / Erro</div>
                <div style="font-size:1.35rem; font-weight:800; color:#f87171; margin-top:2px;">${sum.erro_open_count || 0}</div>
            </div>
            <div class="tfv-kpi">
                <div style="font-size:0.68rem; color:#94a3b8; font-weight:700; text-transform:uppercase;">✂️ Burocracias</div>
                <div style="font-size:1.35rem; font-weight:800; color:#fcd34d; margin-top:2px;">${sum.burocracia_open_count || 0}</div>
            </div>
            <div class="tfv-kpi">
                <div style="font-size:0.68rem; color:#94a3b8; font-weight:700; text-transform:uppercase;">✅ Já Simplificados</div>
                <div style="font-size:1.35rem; font-weight:800; color:#34d399; margin-top:2px;">${sum.resolved_count || 0}</div>
            </div>
        `;

        const mods = Object.values(sum.by_module || {}).sort((a, b) => b.open - a.open);
        modBox.innerHTML = [
            `<button type="button" class="tfv-chip ${STATE.adminModuleFilter === 'ALL' ? 'active' : ''}" data-mod="ALL">Todos os Módulos (${(STATE.allItems || []).length})</button>`,
            ...mods.map((m) => `<button type="button" class="tfv-chip ${STATE.adminModuleFilter === m.module_key ? 'active' : ''}" data-mod="${escapeHtml(m.module_key)}">${escapeHtml(m.module_label.split('(')[0].trim())} (${m.open}/${m.total})</button>`)
        ].join('');

        modBox.querySelectorAll('.tfv-chip').forEach((ch) => {
            ch.addEventListener('click', () => {
                STATE.adminModuleFilter = ch.getAttribute('data-mod') || 'ALL';
                renderDirectorCentral();
            });
        });

        const filtered = (STATE.allItems || []).filter((it) => {
            if (STATE.adminModuleFilter !== 'ALL' && it.module_key !== STATE.adminModuleFilter) return false;
            if (STATE.adminStatusFilter === 'OPEN' && it.status === 'RESOLVED') return false;
            if (STATE.adminStatusFilter === 'NEW' && it.status !== 'NEW') return false;
            if (STATE.adminStatusFilter === 'RESOLVED' && it.status !== 'RESOLVED') return false;
            return true;
        });

        if (!filtered.length) {
            listBox.innerHTML = `<div style="text-align:center; padding:32px 16px; color:#94a3b8; font-size:0.82rem; background:#131c2e; border-radius:10px; border:1px dashed rgba(148,163,184,0.2);">Nenhum relato pendente neste filtro.</div>`;
            return;
        }

        const q = getMediaAuthQuery();
        listBox.innerHTML = filtered.map((it) => {
            const cardCls = it.status === 'RESOLVED' ? 'tfv-card-done' : (it.category === 'ERRO' ? 'tfv-card-err' : (it.status === 'NEW' ? 'tfv-card-new' : ''));
            const imgUrl = it.has_screenshot ? `/api/team-feedback/media/${encodeURIComponent(it.screenshot_filename)}?${q}` : '';
            const audUrl = it.has_audio ? `/api/team-feedback/media/${encodeURIComponent(it.audio_filename)}?${q}` : '';
            return `
                <div class="tfv-card ${cardCls}" data-item-id="${it.id}">
                    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:6px;">
                        <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
                            ${getCategoryBadgeHtml(it.category)}
                            ${getStatusBadgeHtml(it.status)}
                            <strong style="font-size:0.81rem; color:#fff;">${escapeHtml(it.author_display)}</strong>
                        </div>
                        <div style="display:flex; align-items:center; gap:8px;">
                            <span style="font-size:0.72rem; color:#7dd3fc; font-weight:600;">${escapeHtml(it.module_label)}</span>
                            <span style="font-size:0.7rem; color:#94a3b8;">${formatDateTime(it.created_at)}</span>
                            <button type="button" class="tfv-btn tfv-adm-del" data-id="${it.id}" style="padding:2px 7px; font-size:0.7rem; color:#94a3b8;" title="Excluir registro">✕</button>
                        </div>
                    </div>

                    ${it.context_snapshot ? `<div style="font-size:0.71rem; color:#94a3b8; margin-bottom:6px;">📍 ${escapeHtml(it.context_snapshot)}</div>` : ''}

                    ${it.message ? `<div style="font-size:0.83rem; color:#f8fafc; line-height:1.48; margin:6px 0;">${escapeHtml(it.message)}</div>` : ''}

                    ${audUrl ? `
                        <div style="margin:8px 0;">
                            <audio controls preload="metadata" src="${audUrl}" class="tfv-adm-audio" style="width:100%; height:36px;"></audio>
                        </div>
                    ` : ''}

                    ${imgUrl ? `
                        <div style="margin:8px 0;">
                            <img src="${imgUrl}" class="tfv-adm-zoom" style="max-height:120px; border-radius:7px; border:1px solid rgba(56,189,248,0.4); cursor:zoom-in;" title="Clique para ampliar o print">
                        </div>
                    ` : ''}

                    <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap; margin-top:9px; padding-top:9px; border-top:1px solid rgba(148,163,184,0.14);">
                        <input type="text" class="tfv-adm-reply-inp" data-id="${it.id}" value="${escapeHtml(it.admin_reply || '')}" placeholder="Retorno rápido p/ ${escapeHtml(it.author_display.split('(')[0].trim())} (opcional)..." style="flex:1; min-width:210px; background:#090f1c; border:1px solid rgba(148,163,184,0.3); border-radius:7px; padding:6px 10px; color:#fff; font-size:0.76rem;">
                        <button type="button" class="tfv-btn tfv-adm-act" data-id="${it.id}" data-status="ANALYZING" style="border-color:rgba(56,189,248,0.4); color:#bae6fd;">👀 Em análise</button>
                        <button type="button" class="tfv-btn tfv-adm-act" data-id="${it.id}" data-status="RESOLVED" style="background:#059669; border-color:#10b981; color:#fff;">✅ Simplificado</button>
                    </div>
                </div>
            `;
        }).join('');

        listBox.querySelectorAll('.tfv-adm-audio').forEach((a) => {
            a.addEventListener('play', () => { a.playbackRate = STATE.playbackRate; });
        });
        listBox.querySelectorAll('.tfv-adm-zoom').forEach((img) => {
            img.addEventListener('click', () => {
                document.getElementById('tfv-img-zoom-target').src = img.src;
                document.getElementById('tfv-img-zoom-backdrop').classList.add('open');
            });
        });
        listBox.querySelectorAll('.tfv-adm-act').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const id = btn.getAttribute('data-id');
                const status = btn.getAttribute('data-status');
                const inp = listBox.querySelector(`.tfv-adm-reply-inp[data-id="${id}"]`);
                const admin_reply = inp ? inp.value.trim() : '';
                btn.disabled = true;
                try {
                    const headers = Object.assign({ 'Content-Type': 'application/json' }, getAuthHeaders() || {});
                    const res = await fetch(`/api/team-feedback/${id}/admin`, {
                        method: 'PUT',
                        headers,
                        body: JSON.stringify({ status, admin_reply })
                    });
                    if (res.ok) {
                        await fetchBootstrap();
                        renderDirectorCentral();
                    }
                } finally {
                    btn.disabled = false;
                }
            });
        });
        listBox.querySelectorAll('.tfv-adm-del').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const id = btn.getAttribute('data-id');
                if (!confirm('Remover este registro da Voz da Equipe?')) return;
                const res = await fetch(`/api/team-feedback/${id}`, {
                    method: 'DELETE',
                    headers: getAuthHeaders() || {}
                });
                if (res.ok) {
                    await fetchBootstrap();
                    renderDirectorCentral();
                }
            });
        });
    }

    function switchModalTab(tab) {
        const isDir = !!(STATE.actor && STATE.actor.isDirector);
        STATE.activeTab = (tab === 'DIRECTOR' && isDir) ? 'DIRECTOR' : 'SEND';

        const card = document.getElementById('tfv-modal-card');
        const vSend = document.getElementById('tfv-view-send');
        const vDir = document.getElementById('tfv-view-director');
        const tDir = document.getElementById('tfv-tab-director');
        const tSend = document.getElementById('tfv-tab-send');

        if (card) card.classList.toggle('tfv-wide', STATE.activeTab === 'DIRECTOR');
        if (vSend) vSend.style.display = STATE.activeTab === 'SEND' ? 'block' : 'none';
        if (vDir) vDir.style.display = STATE.activeTab === 'DIRECTOR' ? 'block' : 'none';
        if (tDir) tDir.classList.toggle('active', STATE.activeTab === 'DIRECTOR');
        if (tSend) tSend.classList.toggle('active', STATE.activeTab === 'SEND');

        if (STATE.activeTab === 'DIRECTOR') {
            renderDirectorCentral();
        } else {
            renderMyHistory();
        }
    }

    async function submitTeamFeedback() {
        if (STATE.recording) stopVoiceRecording();
        // Small wait if recorder just stopped so onstop populates audioBlob
        await new Promise((r) => setTimeout(r, 140));

        const msgEl = document.getElementById('tfv-msg-input');
        const message = msgEl ? msgEl.value.trim() : '';
        if (!message && !STATE.audioBlob) {
            showInlineMsg('Grave um áudio curto no botão azul ou escreva pelo menos uma frase.', true);
            return;
        }

        const btn = document.getElementById('tfv-btn-submit');
        if (btn) { btn.disabled = true; btn.textContent = 'Enviando...'; }

        try {
            const fd = new FormData();
            fd.append('category', STATE.category);
            fd.append('module_key', MOD.key);
            fd.append('page_url', window.location.pathname + window.location.search);
            fd.append('context_snapshot', STATE.contextSnapshot);
            fd.append('message', message);

            if (STATE.audioBlob) {
                const ext = (STATE.audioBlob.type || '').includes('mp4') ? 'm4a' : 'webm';
                fd.append('audio', STATE.audioBlob, `relato.${ext}`);
                fd.append('audio_duration_sec', String(STATE.audioDurationSec || 1));
            }
            if (STATE.screenshotFile) {
                fd.append('screenshot', STATE.screenshotFile, STATE.screenshotFile.name || 'print.png');
            }

            const res = await fetch('/api/team-feedback', {
                method: 'POST',
                headers: getAuthHeaders() || {},
                body: fd
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Falha ao enviar');

            if (msgEl) msgEl.value = '';
            clearRecordedAudio();
            clearScreenshotFile();
            showInlineMsg('✓ Recebido direto pela Diretoria! Obrigado por ajudar a simplificar nossa ferramenta.', false);
            await fetchBootstrap();
            renderMyHistory();
        } catch (err) {
            showInlineMsg(err.message || 'Erro ao enviar relato.', true);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = 'Enviar para Diretoria →'; }
        }
    }

    window.openTecfagFeedbackModal = async function (initialCategory) {
        buildModalDom();
        STATE.contextSnapshot = captureScreenContext();

        if (initialCategory && ['BUROCRACIA', 'ERRO', 'IDEIA'].includes(initialCategory)) {
            STATE.category = initialCategory;
            document.querySelectorAll('#tfv-cat-grid .tfv-cat-btn').forEach((x) => {
                x.classList.toggle('active', x.getAttribute('data-cat') === STATE.category);
            });
        }

        await fetchBootstrap();

        const ctxEl = document.getElementById('tfv-context-pill');
        if (ctxEl) ctxEl.textContent = `📍 ${MOD.label} • ${STATE.contextSnapshot}`;

        const actEl = document.getElementById('tfv-actor-pill');
        if (actEl && STATE.actor) actEl.textContent = STATE.actor.displayName || '';

        const isDir = !!(STATE.actor && STATE.actor.isDirector);
        const tabsEl = document.getElementById('tfv-director-tabs');
        if (tabsEl) tabsEl.classList.toggle('visible', isDir);

        // Se for o Gilson (Diretoria) e não clicou a partir de um atalho específico de formulário, abre direto na Central Unificada
        if (isDir && !initialCategory) {
            switchModalTab('DIRECTOR');
        } else {
            switchModalTab('SEND');
        }

        document.getElementById('tfv-modal-backdrop').classList.add('open');

        if (STATE.unreadRepliesCount > 0) {
            fetch('/api/team-feedback/mark-seen', {
                method: 'POST',
                headers: getAuthHeaders() || {}
            }).then(() => {
                STATE.unreadRepliesCount = 0;
                updateTriggerButtonBadge();
            }).catch(() => {});
        }
    };

    function closeFeedbackModal() {
        if (STATE.recording) stopVoiceRecording();
        const bd = document.getElementById('tfv-modal-backdrop');
        if (bd) bd.classList.remove('open');
    }

    function mountTestHomologationRibbon(ready) {
        if (!MOD.isTestModule) return;
        let rib = document.getElementById('tfv-test-homolog-ribbon');
        if (!rib) {
            rib = document.createElement('div');
            rib.id = 'tfv-test-homolog-ribbon';
            rib.innerHTML = `
                <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                    <span class="tfv-test-pill">🚧 MÓDULO EM TESTE</span>
                    <span style="font-size:0.76rem; font-weight:600; color:#fef3c7;">
                        Ambiente de Homologação Isolado — Testes realizados aqui <strong>não alteram</strong> dados oficiais de produção do ERP / MRP.
                    </span>
                </div>
                <span style="font-size:0.72rem; font-weight:700; color:#fcd34d; white-space:nowrap;">
                    🔒 Visível apenas p/ Diretoria &amp; convidados de validação
                </span>
            `;
            const topbar = document.querySelector('.topbar, header');
            if (topbar && topbar.parentNode) {
                topbar.parentNode.insertBefore(rib, topbar.nextSibling);
            } else {
                document.body.insertBefore(rib, document.body.firstChild);
            }
        }
        rib.style.display = ready ? 'flex' : 'none';
    }

    function syncVisibilityAndSession() {
        mountTriggerButton();
        const btn = document.getElementById('tfv-trigger-btn');
        if (!btn) return;

        const ready = isAuthenticatedAndReady();
        btn.style.display = ready ? 'inline-flex' : 'none';
        mountTestHomologationRibbon(ready);

        if (ready) {
            const sig = JSON.stringify(getAuthHeaders());
            if (!STATE.bootstrapped || sig !== STATE.lastTokenSig) {
                STATE.lastTokenSig = sig;
                fetchBootstrap();
            }
        }
    }

    function init() {
        injectStyles();
        syncVisibilityAndSession();
        setInterval(syncVisibilityAndSession, 1500);
        // Refresh counts quietly every 60s for Director badge or Collaborator reply badge
        setInterval(() => {
            if (!document.hidden && isAuthenticatedAndReady()) fetchBootstrap();
        }, 60000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
