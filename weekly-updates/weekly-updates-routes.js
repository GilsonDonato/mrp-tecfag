const nodemailer = require('nodemailer');

/**
 * Módulo de Atualização Semanal Automática de Projetos & Cadastro Dinâmico de Vendedores
 * - Envia 1 e-mail individual por projeto toda Segunda-feira às 07:30 (America/Sao_Paulo)
 * - Inclui projetos do Controle do Funil de Projetos e de Importações & Estoque até a Fase 8
 * - Cópia obrigatória (CC) configurável (padrão: Gilson, Fernando e Vinicius Vidotti)
 */
module.exports = function registerWeeklyUpdatesModule({ app, mrpDb, authenticateToken }) {
    const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
        mrpDb.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });

    const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
        mrpDb.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });

    const dbAll = (sql, params = []) => new Promise((resolve, reject) => {
        mrpDb.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });

    const safeJson = (val, fallback) => {
        if (!val) return fallback;
        if (typeof val === 'object') return val;
        try {
            return JSON.parse(val);
        } catch (e) {
            return fallback;
        }
    };

    const escapeHtml = (str) => {
        return String(str === null || str === undefined ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    };

    const DEFAULT_SELLERS = [
        { name: 'Diana', email: 'vendas14@tecfag.com.br', legacy_key: 'vendas', role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Alex', email: 'vendas21@tecfag.com.br', legacy_key: 'vendas1', role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Jhordan', email: 'vendas4@tecfag.com.br', legacy_key: 'vendas2', role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Nardeli', email: 'vendas17@tecfag.com.br', legacy_key: 'vendas3', role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Lucas Rosenvaldo', email: 'vendas19@tecfag.com.br', legacy_key: 'vendas4', role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Guilherme', email: 'vendas18@tecfag.com.br', legacy_key: 'vendas18', role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Adriano Ordonho', email: 'vendas20@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Beatriz Ribeiro', email: 'vendas7@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Denis Menezes', email: 'vendas1@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Denise Gomes', email: 'vendas16@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Evelyn Silveira', email: 'vendas22@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Keicy Cardoso', email: 'vendas21@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Melissa Gomes', email: 'vendas3@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Pamela Titato', email: 'vendas8@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Victor Goes', email: 'vendas12@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Déborah Rayane', email: 'vendas15@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', is_fixed_cc: 0 },
        { name: 'Vinicius Vidotti', email: 'vendas9@tecfag.com.br', legacy_key: 'gerente_comercial', role_label: 'Gerente Comercial', is_fixed_cc: 1 }
    ];

    const DEFAULT_FIXED_CC = 'gilson@tecfag.com.br, projetos@grupo.tecfag.com.br, vendas9@tecfag.com.br';

    let isBatchRunning = false;

    function getBrazilNowParts() {
        const now = new Date();
        const fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Sao_Paulo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        });
        const parts = {};
        fmt.formatToParts(now).forEach(p => {
            parts[p.type] = p.value;
        });
        const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const dayOfWeek = weekdayMap[parts.weekday] !== undefined ? weekdayMap[parts.weekday] : now.getDay();
        const hourNum = parseInt(parts.hour, 10) % 24;
        const minNum = parseInt(parts.minute, 10) || 0;
        const hhmm = `${String(hourNum).padStart(2, '0')}:${String(minNum).padStart(2, '0')}`;
        const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
        const brDateFormatted = `${parts.day}/${parts.month}/${parts.year}`;
        return {
            now,
            dayOfWeek,
            hourNum,
            minNum,
            minutesOfDay: hourNum * 60 + minNum,
            hhmm,
            dateKey,
            brDateFormatted
        };
    }

    function normalizeStr(s) {
        return String(s || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .trim();
    }

    /**
     * Resolve uma lista de vendedores a partir de sellers_json ou dados legados do projeto
     */
    function resolveProjectSellers(project, allSellers) {
        const resolved = [];
        const seenKey = new Set();

        const pushSeller = (sObj) => {
            if (!sObj || (!sObj.email && !sObj.name)) return;
            const key = `${sObj.id || ''}|${(sObj.email || '').toLowerCase()}|${normalizeStr(sObj.name)}`;
            if (seenKey.has(key)) return;
            seenKey.add(key);
            resolved.push({
                id: sObj.id || null,
                name: sObj.name || sObj.email,
                email: (sObj.email || '').trim().toLowerCase(),
                legacy_key: sObj.legacy_key || null,
                role_label: sObj.role_label || 'Vendedor(a)'
            });
        };

        const matchTokenToSeller = (rawToken) => {
            if (!rawToken) return null;
            const trimmed = String(rawToken).trim();
            if (!trimmed || trimmed === '-' || trimmed === '--' || trimmed === 'S/V' || trimmed.toLowerCase() === 'admin') {
                return null;
            }
            const lower = trimmed.toLowerCase();
            const norm = normalizeStr(trimmed);

            // 1. Se não contém '@', checar legacy_key exata primeiro (evita colisão de 'vendas1' legado = Alex vs 'vendas1@tecfag.com.br' = Denis)
            if (!lower.includes('@')) {
                const byLegacy = allSellers.find(s => s.legacy_key && s.legacy_key.toLowerCase() === lower);
                if (byLegacy) return byLegacy;
            }

            // 2. Nome exato normalizado (ou apelido primeiro nome, ex.: 'Lucas' -> 'Lucas Rosenvaldo')
            const byExactName = allSellers.find(s => normalizeStr(s.name) === norm);
            if (byExactName) return byExactName;

            // 3. E-mail exato (se múltiplos compartilharem o mesmo e-mail, prefere o ativo principal)
            if (lower.includes('@')) {
                const byEmail = allSellers.find(s => (s.email || '').toLowerCase() === lower && s.active !== 0)
                    || allSellers.find(s => (s.email || '').toLowerCase() === lower);
                if (byEmail) return byEmail;
                // E-mail válido avulso não cadastrado na tabela
                if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lower)) {
                    if (lower === 'contato@tecfag.com.br' || lower === 'vendas6@tecfag.com.br') {
                        return { id: null, name: 'Patrícia', email: 'contato@tecfag.com.br', legacy_key: 'vendas6' };
                    }
                    return { id: null, name: trimmed.split('@')[0], email: lower };
                }
            }

            // 4. Primeiro nome (ex.: 'lucas' -> 'Lucas Rosenvaldo')
            const byFirstName = allSellers.find(s => {
                const first = normalizeStr(s.name).split(/\s+/)[0];
                return first && first.length >= 3 && (norm === first || norm.startsWith(first + ' '));
            });
            if (byFirstName) return byFirstName;

            // 5. Fallback legado Patrícia (vendas6)
            if (lower === 'vendas6' || norm === 'patricia') {
                return { id: null, name: 'Patrícia', email: 'contato@tecfag.com.br', legacy_key: 'vendas6' };
            }

            return null;
        };

        // Prioridade 1: sellers_json explícito na tabela projects (ou checklist.sellers)
        const chk = safeJson(project.checklist, {});
        let rawList = safeJson(project.sellers_json, null);
        if (!Array.isArray(rawList) || rawList.length === 0) {
            if (Array.isArray(chk.sellers) && chk.sellers.length > 0) {
                rawList = chk.sellers;
            }
        }

        if (Array.isArray(rawList) && rawList.length > 0) {
            rawList.forEach(entry => {
                if (typeof entry === 'number' || (typeof entry === 'string' && /^\d+$/.test(entry.trim()))) {
                    const idNum = parseInt(entry, 10);
                    const found = allSellers.find(s => s.id === idNum);
                    if (found) pushSeller(found);
                } else if (typeof entry === 'string') {
                    const matched = matchTokenToSeller(entry);
                    if (matched) pushSeller(matched);
                } else if (entry && typeof entry === 'object') {
                    if (entry.id) {
                        const byId = allSellers.find(s => s.id === Number(entry.id));
                        if (byId) {
                            pushSeller(byId);
                            return;
                        }
                    }
                    const matched = matchTokenToSeller(entry.email || entry.name || entry.username);
                    if (matched) pushSeller(matched);
                    else if (entry.email) pushSeller(entry);
                }
            });
        }

        // Prioridade 2: Fallback em checklist.diagnostico_user / contact para cards antigos
        if (resolved.length === 0) {
            const candidates = [
                chk.diagnostico_user,
                project.contact,
                chk.aprovacao_user,
                chk.contrato_user
            ];
            for (const cand of candidates) {
                if (!cand) continue;
                // Pode haver múltiplos separados por vírgula ou barra
                const parts = String(cand).split(/[,;/]+/).map(s => s.trim()).filter(Boolean);
                for (const part of parts) {
                    const m = matchTokenToSeller(part);
                    if (m) pushSeller(m);
                }
                if (resolved.length > 0) break;
            }
        }

        return resolved;
    }

    /**
     * Determina se o projeto entra no ciclo semanal de atualização ("Até a Fase 8")
     * Inclui:
     * - Todos os projetos ativos no Controle do Funil de Projetos (Fases 1, 2, 6, 7)
     * - Todos os projetos ativos em Importações & Estoque (Fases 3, 4, 5)
     * - Projetos na Fase 8 entregues/concluídos (sem motivoPerda) nos últimos 7 dias para notificação final de conclusão
     * Exclui:
     * - Projetos cancelados/perdidos (motivoPerda preenchido)
     * - Projetos entregues e arquivados há mais de 7 dias
     */
    function isProjectEligibleForWeeklyUpdate(project, maxPhase = 8) {
        if (!project) return false;
        const motivo = String(project.motivoPerda || project.crm_lost_reason || '').trim();
        if (motivo) return false; // Projeto perdido/cancelado não entra

        const fase = parseInt(project.fase, 10) || 1;
        if (fase < 1 || fase > maxPhase) return false;

        const isArchivedOrPhase8 = (fase === 8 || Number(project.is_archived) === 1);
        if (!isArchivedOrPhase8) {
            // Fases 1 a 7 não arquivadas -> 100% elegíveis (Funil de Projetos + Importação)
            return true;
        }

        if (maxPhase < 8) return false;

        // Fase 8 (Entregue / Pós-Venda): envia na segunda-feira seguinte à conclusão (últimos 7 dias) e depois encerra
        const refDateStr = project.archived_at || project.delivery_date || project.lastUpdate;
        if (!refDateStr) return false;
        const refDate = new Date(refDateStr.length === 10 ? `${refDateStr}T12:00:00` : refDateStr);
        if (isNaN(refDate.getTime())) return false;
        const diffDays = (Date.now() - refDate.getTime()) / (1000 * 60 * 60 * 24);
        return diffDays >= -1 && diffDays <= 8;
    }

    const PHASE_LABELS = {
        1: 'Fase 1: Viabilidade Técnica (Engenharia)',
        2: 'Fase 2: Pedido Fechado (Comercial & Contrato)',
        3: 'Fase 3: Proforma, Câmbio & PO Internacional',
        4: 'Fase 4: Fabricação Internacional & Embarque',
        5: 'Fase 5: Trânsito Marítimo / Desembaraço / EADI',
        6: 'Fase 6: Oficina, Setup & Testes (FAT/SAT)',
        7: 'Fase 7: Faturamento & Entrega ao Cliente',
        8: 'Fase 8: Entregue & Concluído (Pós-Venda)'
    };

    const PHASE_SHORT_LABELS = {
        1: '1. Viabilidade Técnica',
        2: '2. Pedido Fechado',
        3: '3. Proforma & Câmbio',
        4: '4. Em Fabricação / Embarque',
        5: '5. Em Trânsito / Porto / EADI',
        6: '6. Oficina & SAT',
        7: '7. Faturamento & Entrega',
        8: '8. Concluído & Entregue'
    };

    const IMPORT_STAGE_LABELS = {
        'PO_EMITIDA': '1. Proforma / PO Emitida',
        'EM_FABRICACAO': '2. Em Fabricação no Exterior',
        'PACKING_LIST_EMBARQUE': '3. Packing List & Pronto p/ Embarque',
        'NO_NAVIO': '4. No Navio (Em Trânsito)',
        'NO_PORTO_DESEMBARACO': '5. No Porto / Desembaraço Aduaneiro',
        'ENTREPOSTADO_EADI': '6. No Porto Seco (EADI Bauru)',
        'DOCA_GALPAO': '7. Recebido na Doca Tecfag'
    };

    function formatBrDate(dateStr) {
        if (!dateStr) return 'A definir';
        const clean = String(dateStr).trim();
        if (!clean) return 'A definir';
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(clean)) return clean;
        const d = new Date(clean.length === 10 ? `${clean}T12:00:00` : clean);
        if (isNaN(d.getTime())) return clean;
        return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    }

    /**
     * Carrega todos os projetos enriquecidos com suas ordens de importação, comentários recentes e vendedores resolvidos
     */
    async function loadEnrichedProjectsForWeeklyUpdates() {
        const [projects, sellers, stockOrders, stockItems, recentComments, recentComms] = await Promise.all([
            dbAll('SELECT * FROM projects ORDER BY rowid DESC'),
            dbAll('SELECT * FROM commercial_sellers ORDER BY active DESC, name ASC'),
            dbAll('SELECT * FROM stock_orders').catch(() => []),
            dbAll('SELECT * FROM stock_order_items').catch(() => []),
            dbAll(`
                SELECT projectCode, user, message, dateAdded
                FROM comments
                WHERE TRIM(COALESCE(message, '')) != ''
                  AND (user != 'Sistema Tecfag (IA)' OR message NOT LIKE '%ALERTA DE CUSTOMIZAÇÃO%')
                ORDER BY id DESC
            `).catch(() => []),
            dbAll(`
                SELECT project_code, type, sender, recipient, subject, message, created_at
                FROM project_communications
                WHERE type IN ('email_sent', 'email_received')
                  AND TRIM(COALESCE(message, '')) != ''
                ORDER BY id DESC
            `).catch(() => [])
        ]);

        const itemsByOrder = {};
        stockItems.forEach(it => {
            if (!itemsByOrder[it.order_id]) itemsByOrder[it.order_id] = [];
            itemsByOrder[it.order_id].push(it);
        });

        const ordersByProject = {};
        stockOrders.forEach(so => {
            const soItems = itemsByOrder[so.id] || [];
            const fullOrder = { ...so, items: soItems };
            const codes = new Set();
            if (so.project_code) codes.add(String(so.project_code).trim());
            soItems.forEach(it => {
                if (it.project_code) codes.add(String(it.project_code).trim());
            });
            codes.forEach(c => {
                if (!ordersByProject[c]) ordersByProject[c] = [];
                ordersByProject[c].push(fullOrder);
            });
        });

        const timelineByProject = {};
        const pushTimelineEntry = (pCode, entry) => {
            if (!pCode) return;
            if (!timelineByProject[pCode]) timelineByProject[pCode] = [];
            timelineByProject[pCode].push(entry);
        };

        recentComms.forEach(cm => {
            const dtRaw = cm.created_at ? (String(cm.created_at).includes('T') ? cm.created_at : `${String(cm.created_at).replace(' ', 'T')}Z`) : null;
            const ts = dtRaw ? new Date(dtRaw).getTime() : 0;
            pushTimelineEntry(cm.project_code, {
                kind: cm.type === 'email_received' ? 'EMAIL_RECEIVED' : 'EMAIL_SENT',
                user: cm.sender || 'Equipe Tecfag',
                subject: cm.subject || null,
                message: cm.message || '',
                dateStr: cm.created_at,
                ts: isNaN(ts) ? 0 : ts
            });
        });

        recentComments.forEach(c => {
            const ts = c.dateAdded ? new Date(c.dateAdded).getTime() : 0;
            pushTimelineEntry(c.projectCode, {
                kind: 'COMMENT',
                user: c.user || 'Sistema',
                subject: null,
                message: c.message || '',
                dateStr: c.dateAdded,
                ts: isNaN(ts) ? 0 : ts
            });
        });

        Object.keys(timelineByProject).forEach(code => {
            timelineByProject[code].sort((a, b) => (b.ts || 0) - (a.ts || 0));
            timelineByProject[code] = timelineByProject[code].slice(0, 3);
        });

        const enriched = projects.map(p => {
            const chk = safeJson(p.checklist, {});
            const machines = safeJson(p.machines, []);
            const setupSpecs = safeJson(p.setup_specs, {});
            const localImportItems = safeJson(p.import_items, []);
            const shortCode = p.code ? p.code.replace(/^PRJTEC0+/, 'PRJ') : '';
            const linkedOrders = []
                .concat(ordersByProject[p.code] || [])
                .concat(shortCode && shortCode !== p.code ? (ordersByProject[shortCode] || []) : []);

            // Deduplicar ordens vinculadas
            const seenOrd = new Set();
            const uniqueOrders = linkedOrders.filter(o => {
                if (seenOrd.has(o.id)) return false;
                seenOrd.add(o.id);
                return true;
            });
            const primaryOrder = uniqueOrders[0] || null;

            // Resolver itens de máquinas da ordem internacional (ex.: KR120R2700-2 - Automatic Robot Loading Machine)
            let resolvedImportItems = [];
            if (primaryOrder && Array.isArray(primaryOrder.items) && primaryOrder.items.length > 0) {
                const specific = primaryOrder.items.filter(it => it.project_code === p.code || (shortCode && it.project_code === shortCode));
                resolvedImportItems = specific.length > 0 ? specific : (primaryOrder.project_code === p.code ? primaryOrder.items : []);
            }
            if (resolvedImportItems.length === 0 && Array.isArray(localImportItems) && localImportItems.length > 0) {
                resolvedImportItems = localImportItems;
            }

            // Determinar fase efetiva consistente com o MRP
            let effectiveFase = parseInt(p.fase, 10) || 1;
            if (Number(p.is_archived) === 1 && !p.motivoPerda) {
                effectiveFase = 8;
            } else if (p.motivoPerda) {
                effectiveFase = 8;
            }

            const resolvedSellers = resolveProjectSellers(p, sellers);
            const boardLocation = (effectiveFase >= 3 && effectiveFase <= 5)
                ? 'Importações & Estoque (Kanban de Containers)'
                : (effectiveFase === 8 ? 'Pós-Venda / Entregues (Fase 8)' : 'Controle do Funil de Projetos (Quadro Kanban)');

            const importStage = primaryOrder
                ? primaryOrder.stage
                : (p.import_stage || null);

            // Detectar pendências ativas do card
            const pendencies = [];
            if (Number(p.waiting_vendor) === 1) {
                pendencies.push(`⏸️ Aguardando retorno comercial/vendedor${p.waiting_vendor_reason ? ': ' + p.waiting_vendor_reason : ''}`);
            }
            if (p.pending_issue && p.pending_issue !== 'NENHUMA') {
                pendencies.push(`⚠️ ${p.pending_issue}${p.pending_issue_desc ? ': ' + p.pending_issue_desc : ''}`);
            }
            if (effectiveFase === 2 && !chk.contrato) {
                pendencies.push('📝 Pendente anexo/confirmação de Proposta ou Contrato assinado');
            }
            if ((effectiveFase >= 2 && effectiveFase <= 6) && (!setupSpecs || !setupSpecs.tensao_eletrica)) {
                pendencies.push('⚡ Tensão elétrica do cliente ainda não confirmada na Ficha de Setup');
            }

            return {
                ...p,
                fase: effectiveFase,
                checklist_parsed: chk,
                machines_parsed: Array.isArray(machines) && machines.length > 0 ? machines : [{ sku: p.sku || '-', serial: p.serial || '-' }],
                import_items_resolved: resolvedImportItems,
                setup_specs_parsed: setupSpecs,
                linked_orders: uniqueOrders,
                primary_order: primaryOrder,
                effective_import_stage: importStage,
                board_location: boardLocation,
                resolved_sellers: resolvedSellers,
                recent_comments: timelineByProject[p.code] || [],
                active_pendencies: pendencies
            };
        });

        return { projects: enriched, sellers };
    }

    /**
     * Gera Assunto e HTML executivo de 1 Projeto Individual
     */
    function buildProjectWeeklyEmailPayload(project, settings, { testRecipientEmail = null } = {}) {
        const brNow = getBrazilNowParts();
        const fase = project.fase || 1;
        const primaryOrder = project.primary_order;
        const hasImport = (fase >= 3 && fase <= 5) || !!primaryOrder;

        const shortStage = (fase >= 3 && fase <= 5 && project.effective_import_stage && IMPORT_STAGE_LABELS[project.effective_import_stage])
            ? `Importação: ${IMPORT_STAGE_LABELS[project.effective_import_stage]}`
            : (PHASE_SHORT_LABELS[fase] || `Fase ${fase}`);

        const baseSubject = `📊 [Atualização Semanal] Projeto ${project.code} — ${project.client} (${shortStage})`;
        const subject = testRecipientEmail ? `🧪 [TESTE] ${baseSubject}` : baseSubject;

        // Calcular destinatários reais de produção antes de eventual override de teste
        const fixedCcList = String((settings && settings.fixed_cc_emails) || DEFAULT_FIXED_CC)
            .split(/[,;\s]+/)
            .map(e => e.trim().toLowerCase())
            .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));

        const sellerEmails = Array.from(new Set(
            (project.resolved_sellers || [])
                .map(s => (s.email || '').trim().toLowerCase())
                .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
        ));

        let realToList = [...sellerEmails];
        let realCcList = [...fixedCcList];
        if (realToList.length === 0 && realCcList.length > 0) {
            realToList = [...realCcList];
            realCcList = [];
        } else {
            const toSet = new Set(realToList);
            realCcList = Array.from(new Set(realCcList.filter(e => !toSet.has(e))));
        }

        const testModeBannerHtml = testRecipientEmail
            ? `<div style="background-color: #eff6ff; border: 1px solid #93c5fd; border-left: 4px solid #2563eb; color: #1e3a8a; padding: 11px 14px; border-radius: 6px; font-size: 12.5px; margin-bottom: 16px; line-height: 1.5;">
                <strong>🧪 E-MAIL DE TESTE (Enviado exclusivamente para ${escapeHtml(testRecipientEmail)}):</strong><br>
                No disparo automático oficial de <strong>Segunda-feira às 07:30</strong>, este e-mail será entregue para:<br>
                • <strong>Para (Vendedor):</strong> <code>${escapeHtml(realToList.join(', ') || '-')}</code><br>
                • <strong>Cópia Fixa (CC):</strong> <code>${escapeHtml(realCcList.join(', ') || '(Já incluído em Para)')}</code>
            </div>`
            : '';

        const phaseColors = {
            1: '#0284c7',
            2: '#059669',
            3: '#db2777',
            4: '#d97706',
            5: '#0891b2',
            6: '#7c3aed',
            7: '#16a34a',
            8: '#15803d'
        };
        const accentColor = phaseColors[fase] || '#4f46e5';

        // Barra visual de progresso das 8 fases
        const stepperCells = [
            { n: 1, label: 'Viabil.' },
            { n: 2, label: 'Pedido' },
            { n: 3, label: 'Proforma' },
            { n: 4, label: 'Fabric.' },
            { n: 5, label: 'Trânsito' },
            { n: 6, label: 'Oficina' },
            { n: 7, label: 'Entrega' },
            { n: 8, label: 'Concluído' }
        ].map(step => {
            const isDone = step.n < fase || (fase === 8 && step.n === 8);
            const isCurrent = step.n === fase && fase !== 8;
            const bg = isCurrent ? accentColor : (isDone ? '#10b981' : '#e2e8f0');
            const fg = (isCurrent || isDone) ? '#ffffff' : '#64748b';
            return `<td width="12.5%" align="center" style="padding: 2px;">
                <div style="background-color: ${bg}; color: ${fg}; border-radius: 4px; padding: 5px 2px; font-size: 10px; font-weight: bold; line-height: 1.2;">
                    ${step.n}. ${step.label}
                </div>
            </td>`;
        }).join('');

        // Lista de máquinas do projeto (ERP + Itens detalhados da Proforma/Ordem se houver)
        const machinesListStr = (project.machines_parsed || [])
            .map(m => `${escapeHtml(m.sku || project.sku || '-')}${m.serial && m.serial !== '-' ? ` (Série: ${escapeHtml(m.serial)})` : ''}`)
            .join(', ');

        const importItemsListHtml = (Array.isArray(project.import_items_resolved) && project.import_items_resolved.length > 0)
            ? `<div style="margin-top: 8px; padding-top: 8px; border-top: 1px dashed #cbd5e1; font-size: 12.5px; color: #1e293b;">
                <div style="font-size: 11px; font-weight: bold; text-transform: uppercase; color: #64748b; margin-bottom: 4px;">🔩 Equipamentos Detalhados na Ordem / Proforma:</div>
                <ul style="margin: 0 0 0 18px; padding: 0; line-height: 1.45;">
                    ${project.import_items_resolved.map(it => {
                        const qty = parseFloat(it.qty_ordered) || 1;
                        const skuLbl = it.sku ? `<strong>${escapeHtml(it.sku)}</strong>` : '';
                        const descLbl = it.description ? `${skuLbl ? ' — ' : ''}${escapeHtml(it.description)}` : '';
                        return `<li><strong>${qty} un.</strong> × ${skuLbl}${descLbl}</li>`;
                    }).join('')}
                </ul>
            </div>`
            : '';

        // Vendedores vinculados
        const sellersStr = project.resolved_sellers && project.resolved_sellers.length > 0
            ? project.resolved_sellers.map(s => `${escapeHtml(s.name)} (${escapeHtml(s.email)})`).join(', ')
            : '⚠️ Sem vendedor vinculado no card';

        const noSellerAlertHtml = (!project.resolved_sellers || project.resolved_sellers.length === 0)
            ? `<div style="background-color: #fffbeb; border: 1px solid #f59e0b; border-left: 4px solid #d97706; color: #92400e; padding: 10px 14px; border-radius: 6px; font-size: 12.5px; margin-bottom: 16px;">
                <strong>⚠️ Card sem vendedor vinculado:</strong> Este projeto ainda não possui vendedor selecionado no MRP. O relatório foi encaminhado diretamente para a Diretoria, Engenharia e Gerência Comercial.
            </div>`
            : '';

        // Bloco de Logística / Comex (se houver importação)
        let logisticsBlockHtml = '';
        if (hasImport) {
            const ord = primaryOrder || {};
            const transportMode = (ord.transport_mode || project.import_transport_mode || 'MARITIMO').toUpperCase();
            const isCourier = transportMode === 'COURIER';
            const supplierName = ord.supplier_name || project.import_supplier || 'A definir';
            const poNum = ord.po_number || '-';
            const invNum = ord.invoice_number || project.import_invoice_number || 'Aguardando';
            const etaWarehouse = formatBrDate(ord.eta_warehouse_date || project.import_eta_warehouse_date);
            const etaPort = formatBrDate(ord.eta_port_date || project.import_eta_port_date);
            const vesselOrCourier = isCourier
                ? `✈️ Courier ${escapeHtml(ord.courier_service || project.import_courier_service || 'FEDEX')} ${ord.tracking_number || project.import_tracking_number ? '• Rastreio: <strong>' + escapeHtml(ord.tracking_number || project.import_tracking_number) + '</strong>' : ''}`
                : `🚢 ${escapeHtml(ord.vessel_name || project.import_vessel_name || 'Navio a definir')} ${ord.container_id || project.import_container_id ? '• Container: <strong>' + escapeHtml(ord.container_id || project.import_container_id) + '</strong>' : ''}`;

            // Se houver múltiplas ordens/fornecedores para este mesmo projeto
            let extraOrdersHtml = '';
            if (project.linked_orders && project.linked_orders.length > 1) {
                const extraItems = project.linked_orders.map(o => {
                    const stLbl = IMPORT_STAGE_LABELS[o.stage] || o.stage;
                    return `<li style="margin-bottom: 4px;"><strong>${escapeHtml(o.po_number || 'PO')}</strong> (${escapeHtml(o.supplier_name || '-')}) — ${escapeHtml(stLbl)} • ETA Doca: <strong>${escapeHtml(formatBrDate(o.eta_warehouse_date))}</strong></li>`;
                }).join('');
                extraOrdersHtml = `
                    <div style="margin-top: 10px; padding-top: 8px; border-top: 1px dashed #cbd5e1; font-size: 12px; color: #334155;">
                        <strong>📦 Cargas / Ordens Vinculadas a este Projeto (${project.linked_orders.length}):</strong>
                        <ul style="margin: 5px 0 0 18px; padding: 0;">${extraItems}</ul>
                    </div>
                `;
            }

            logisticsBlockHtml = `
                <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #7c3aed; border-radius: 6px; padding: 14px; margin-top: 16px;">
                    <div style="font-size: 12px; font-weight: bold; text-transform: uppercase; color: #6d28d9; margin-bottom: 8px; letter-spacing: 0.4px;">
                        🚢 Posição de Importação & Logística Internacional
                    </div>
                    <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 13px; color: #1e293b; border-collapse: collapse;">
                        <tr>
                            <td style="padding: 4px 0; color: #64748b; width: 165px; font-weight: 600;">Status no Kanban Comex:</td>
                            <td style="padding: 4px 0; font-weight: bold; color: #0f172a;">${escapeHtml(IMPORT_STAGE_LABELS[project.effective_import_stage] || project.effective_import_stage || 'Em Processamento')}</td>
                        </tr>
                        <tr>
                            <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Fornecedor / Ordem:</td>
                            <td style="padding: 4px 0;">${escapeHtml(supplierName)} • PO: <strong>${escapeHtml(poNum)}</strong> (Invoice: ${escapeHtml(invNum)})</td>
                        </tr>
                        <tr>
                            <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Transporte / Embarque:</td>
                            <td style="padding: 4px 0;">${vesselOrCourier}</td>
                        </tr>
                        <tr>
                            <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Previsão Porto / Doca:</td>
                            <td style="padding: 4px 0;">Porto: <strong>${escapeHtml(etaPort)}</strong> &nbsp;|&nbsp; <span style="background-color: #ede9fe; color: #5b21b6; padding: 2px 7px; border-radius: 4px; font-weight: bold;">ETA Doca Tecfag: ${escapeHtml(etaWarehouse)}</span></td>
                        </tr>
                    </table>
                    ${importItemsListHtml}
                    ${extraOrdersHtml}
                </div>
            `;
        }

        // Bloco de Entrega / Fase 8 se já expedido
        let deliveryBlockHtml = '';
        if (fase === 7 || fase === 8) {
            const nfStr = project.delivery_invoice || project.danfe_number || 'Em emissão / S/N';
            const delivDateStr = project.delivery_date ? formatBrDate(project.delivery_date) : (fase === 8 ? formatBrDate(project.archived_at) : 'Em programação de expedição');
            deliveryBlockHtml = `
                <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-left: 4px solid #16a34a; border-radius: 6px; padding: 14px; margin-top: 16px;">
                    <div style="font-size: 12px; font-weight: bold; text-transform: uppercase; color: #15803d; margin-bottom: 6px;">
                        🚚 Faturamento & Entrega ao Cliente
                    </div>
                    <div style="font-size: 13px; color: #14532d;">
                        <strong>Nota Fiscal / DANFE:</strong> ${escapeHtml(nfStr)} &nbsp;•&nbsp;
                        <strong>Data de Expedição / Conclusão:</strong> ${escapeHtml(delivDateStr)}
                    </div>
                </div>
            `;
        }

        // Bloco de Pendências
        let pendenciesHtml = '';
        if (project.active_pendencies && project.active_pendencies.length > 0) {
            const items = project.active_pendencies.map(p => `<li style="margin-bottom: 5px;">${escapeHtml(p)}</li>`).join('');
            pendenciesHtml = `
                <div style="background-color: #fef2f2; border: 1px solid #fecaca; border-left: 4px solid #ef4444; border-radius: 6px; padding: 14px; margin-top: 16px;">
                    <div style="font-size: 12px; font-weight: bold; text-transform: uppercase; color: #b91c1c; margin-bottom: 6px;">
                        🚨 Pontos de Atenção / Pendências em Aberto
                    </div>
                    <ul style="margin: 0 0 0 18px; padding: 0; font-size: 13px; color: #7f1d1d; line-height: 1.45;">
                        ${items}
                    </ul>
                </div>
            `;
        } else {
            pendenciesHtml = `
                <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 10px 14px; margin-top: 16px; font-size: 12.5px; color: #166534;">
                    ✅ <strong>Sem bloqueios ativos:</strong> Nenhuma pendência impeditiva registrada neste card no momento.
                </div>
            `;
        }

        // Bloco de Últimas Interações / Comunicações Oficiais & Diário de Bordo
        let recentLogsHtml = '';
        if (project.recent_comments && project.recent_comments.length > 0) {
            const rows = project.recent_comments.slice(0, 3).map(c => {
                const rawText = String(c.message || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
                const cleanMsg = rawText.slice(0, 460);
                const dt = formatBrDate(c.dateStr || c.dateAdded);
                const kindTag = c.kind === 'EMAIL_SENT'
                    ? '📧 E-mail Oficial'
                    : (c.kind === 'EMAIL_RECEIVED' ? '📥 Resposta Recebida' : '💬 Diário de Bordo');
                const subjPart = c.subject ? `<div style="font-weight: bold; color: #0f172a; margin-top: 2px;">${escapeHtml(c.subject)}</div>` : '';
                return `<li style="margin-bottom: 10px; color: #334155;">
                    <span style="color: #64748b; font-size: 11.5px; font-weight: 600;">[${escapeHtml(dt)} • ${kindTag} — ${escapeHtml(c.user || 'Sistema')}]</span>
                    ${subjPart}
                    <div style="margin-top: 2px;">${escapeHtml(cleanMsg)}${rawText.length > 460 ? '...' : ''}</div>
                </li>`;
            }).join('');
            recentLogsHtml = `
                <div style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 6px; padding: 14px; margin-top: 16px;">
                    <div style="font-size: 12px; font-weight: bold; text-transform: uppercase; color: #475569; margin-bottom: 8px;">
                        💬 Últimas Atualizações & Comunicações do Projeto
                    </div>
                    <ul style="margin: 0 0 0 16px; padding: 0; font-size: 12.5px; line-height: 1.48;">
                        ${rows}
                    </ul>
                </div>
            `;
        }

        const baseUrl = process.env.BASE_URL || 'https://tecfag-mrp.onrender.com/';

        const html = `
            <div style="font-family: 'Segoe UI', Arial, Helvetica, sans-serif; background-color: #f1f5f9; padding: 24px 12px; color: #1e293b;">
                <div style="max-width: 660px; margin: 0 auto; background-color: #ffffff; border-radius: 10px; border: 1px solid #cbd5e1; overflow: hidden; box-shadow: 0 4px 12px rgba(15, 23, 42, 0.06);">
                    <div style="background: linear-gradient(135deg, #0f172a 0%, #1e1b4b 100%); padding: 20px 24px; color: #ffffff; border-bottom: 4px solid ${accentColor};">
                        <table width="100%" cellpadding="0" cellspacing="0">
                            <tr>
                                <td>
                                    <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #c4b5fd; font-weight: bold;">
                                        Tecfag MRP II • Boletim Semanal Individual de Projeto
                                    </div>
                                    <div style="font-size: 19px; font-weight: 800; margin-top: 4px; color: #ffffff;">
                                        ${escapeHtml(project.client)}
                                    </div>
                                    <div style="font-size: 12.5px; color: #cbd5e1; margin-top: 3px;">
                                        Código: <strong style="color: #38bdf8; font-family: monospace;">${escapeHtml(project.code)}</strong>
                                        ${project.project_name ? ` &nbsp;•&nbsp; ${escapeHtml(project.project_name)}` : ''}
                                    </div>
                                </td>
                                <td align="right" valign="top">
                                    <span style="display: inline-block; background-color: ${accentColor}; color: #ffffff; font-size: 11.5px; font-weight: bold; padding: 6px 11px; border-radius: 6px; white-space: nowrap;">
                                        ${escapeHtml(shortStage)}
                                    </span>
                                    <div style="font-size: 11px; color: #94a3b8; margin-top: 6px;">
                                        Ref: ${brNow.brDateFormatted}
                                    </div>
                                </td>
                            </tr>
                        </table>
                    </div>

                    <div style="padding: 22px 24px;">
                        ${testModeBannerHtml}
                        ${noSellerAlertHtml}

                        <!-- Barra de Progresso Fases 1 a 8 -->
                        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 18px; border-collapse: collapse;">
                            <tr>${stepperCells}</tr>
                        </table>

                        <!-- Ficha Resumo do Projeto -->
                        <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 14px;">
                            <div style="font-size: 12px; font-weight: bold; text-transform: uppercase; color: #334155; margin-bottom: 8px; letter-spacing: 0.4px;">
                                📋 Dados Gerais & Responsáveis
                            </div>
                            <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 13px; color: #1e293b; border-collapse: collapse;">
                                <tr>
                                    <td style="padding: 4px 0; color: #64748b; width: 165px; font-weight: 600;">Etapa no MRP:</td>
                                    <td style="padding: 4px 0; font-weight: bold; color: ${accentColor};">${escapeHtml(PHASE_LABELS[fase] || ('Fase ' + fase))}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Quadro Atual:</td>
                                    <td style="padding: 4px 0;">${escapeHtml(project.board_location)}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Equipamento(s) / SKU:</td>
                                    <td style="padding: 4px 0; font-family: monospace; font-weight: bold;">${machinesListStr}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Vendedor(es):</td>
                                    <td style="padding: 4px 0; font-weight: 600;">${sellersStr}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Gerente (PM) / Origem:</td>
                                    <td style="padding: 4px 0;">${escapeHtml(project.pm || 'Fernando')} &nbsp;•&nbsp; Origem: <strong>${escapeHtml(project.equipment_origin || 'Importação')}</strong></td>
                                </tr>
                                <tr>
                                    <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Última Atualização:</td>
                                    <td style="padding: 4px 0;">${escapeHtml(formatBrDate(project.lastUpdate))}</td>
                                </tr>
                            </table>
                            ${!hasImport ? importItemsListHtml : ''}
                        </div>

                        ${logisticsBlockHtml}
                        ${deliveryBlockHtml}
                        ${pendenciesHtml}
                        ${recentLogsHtml}

                        <div style="margin-top: 24px; text-align: center;">
                            <a href="${baseUrl}" target="_blank" style="background-color: #0284c7; color: #ffffff; padding: 11px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 13.5px; display: inline-block;">
                                Abrir Projeto ${escapeHtml(project.code)} no MRP Tecfag
                            </a>
                        </div>
                    </div>

                    <div style="background-color: #f8fafc; padding: 14px 24px; border-top: 1px solid #e2e8f0; font-size: 11.5px; color: #64748b; text-align: center; line-height: 1.5;">
                        Relatório automático semanal de acompanhamento de projetos • <strong>Grupo Tecfag</strong><br>
                        Cópia fixa de governança: Diretoria, Engenharia de Projetos e Gerência Comercial.
                    </div>
                </div>
            </div>
        `;

        const toList = testRecipientEmail ? [testRecipientEmail.trim().toLowerCase()] : realToList;
        const ccList = testRecipientEmail ? [] : realCcList;

        return {
            subject,
            html,
            shortStage,
            toList,
            ccList,
            toStr: toList.join(', '),
            ccStr: ccList.join(', '),
            realToStr: realToList.join(', '),
            realCcStr: realCcList.join(', ')
        };
    }

    function createSmtpTransporter() {
        if (!process.env.SMTP_HOST || process.env.SMTP_HOST === 'smtp.exemplo.com' || !process.env.SMTP_USER) {
            return null;
        }
        return nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT, 10) || 587,
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            },
            tls: {
                rejectUnauthorized: false
            }
        });
    }

    async function getWeeklySettings() {
        let row = await dbGet('SELECT * FROM weekly_update_settings WHERE id = 1');
        if (!row) {
            await dbRun(`
                INSERT OR IGNORE INTO weekly_update_settings (id, enabled, day_of_week, send_time, fixed_cc_emails, include_phases_up_to)
                VALUES (1, 1, 1, '07:30', ?, 8)
            `, [DEFAULT_FIXED_CC]);
            row = await dbGet('SELECT * FROM weekly_update_settings WHERE id = 1');
        }
        return row;
    }

    /**
     * Envia o e-mail de atualização de um único projeto e grava no histórico
     */
    async function dispatchSingleProjectWeeklyEmail(project, settings, { batchId, triggerType = 'MANUAL_SINGLE', transporter = null, testRecipientEmail = null } = {}) {
        const payload = buildProjectWeeklyEmailPayload(project, settings, { testRecipientEmail });
        const nowIso = new Date().toISOString();
        const bId = batchId || `SINGLE-${Date.now()}`;

        if (payload.toList.length === 0) {
            await dbRun(`
                INSERT INTO weekly_update_logs (batch_id, trigger_type, project_code, client_name, fase, stage_label, to_emails, cc_emails, status, error_message, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SKIPPED_NO_RECIPIENT', 'Nenhum destinatário válido configurado', ?)
            `, [bId, triggerType, project.code, project.client, project.fase, payload.shortStage, '', '', nowIso]);
            return { ok: false, skipped: true, reason: 'Nenhum destinatário válido configurado para este projeto.', payload };
        }

        const activeTransporter = transporter || createSmtpTransporter();
        if (!activeTransporter) {
            await dbRun(`
                INSERT INTO weekly_update_logs (batch_id, trigger_type, project_code, client_name, fase, stage_label, to_emails, cc_emails, status, error_message, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SKIPPED_NO_SMTP', 'Servidor SMTP não configurado nas variáveis de ambiente (.env)', ?)
            `, [bId, triggerType, project.code, project.client, project.fase, payload.shortStage, payload.toStr, payload.ccStr, nowIso]);
            return { ok: false, skipped: true, reason: 'Servidor SMTP não configurado neste ambiente (.env).', payload };
        }

        try {
            await activeTransporter.sendMail({
                from: process.env.EMAIL_FROM || `"Tecfag MRP II" <${process.env.SMTP_USER}>`,
                to: payload.toStr,
                cc: payload.ccStr || undefined,
                subject: payload.subject,
                html: payload.html
            });

            await dbRun(`
                INSERT INTO weekly_update_logs (batch_id, trigger_type, project_code, client_name, fase, stage_label, to_emails, cc_emails, status, error_message, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SENT', NULL, ?)
            `, [bId, triggerType, project.code, project.client, project.fase, payload.shortStage, payload.toStr, payload.ccStr, nowIso]);

            return { ok: true, sent: true, payload };
        } catch (err) {
            await dbRun(`
                INSERT INTO weekly_update_logs (batch_id, trigger_type, project_code, client_name, fase, stage_label, to_emails, cc_emails, status, error_message, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ERROR', ?, ?)
            `, [bId, triggerType, project.code, project.client, project.fase, payload.shortStage, payload.toStr, payload.ccStr, err.message, nowIso]);
            return { ok: false, error: err.message, payload };
        }
    }

    /**
     * Dispara o lote completo (1 e-mail individual por projeto elegível, com cadência segura de 2s)
     */
    async function dispatchAllEligibleWeeklyEmails({ triggerType = 'AUTO_MONDAY' } = {}) {
        if (isBatchRunning) {
            return { ok: false, alreadyRunning: true, message: 'Já existe um lote de envio semanal em andamento.' };
        }
        isBatchRunning = true;
        const batchId = `BATCH-${Date.now()}`;

        try {
            const settings = await getWeeklySettings();
            const maxPhase = parseInt(settings.include_phases_up_to, 10) || 8;
            const { projects } = await loadEnrichedProjectsForWeeklyUpdates();
            const eligible = projects.filter(p => isProjectEligibleForWeeklyUpdate(p, maxPhase));

            const transporter = createSmtpTransporter();
            let sentCount = 0;
            let skippedCount = 0;
            let errorCount = 0;
            const results = [];

            for (let i = 0; i < eligible.length; i++) {
                const prj = eligible[i];
                const resItem = await dispatchSingleProjectWeeklyEmail(prj, settings, {
                    batchId,
                    triggerType,
                    transporter
                });
                if (resItem.sent) sentCount++;
                else if (resItem.skipped) skippedCount++;
                else errorCount++;

                results.push({
                    code: prj.code,
                    client: prj.client,
                    to: resItem.payload.toStr,
                    cc: resItem.payload.ccStr,
                    ok: resItem.ok,
                    skipped: !!resItem.skipped,
                    reason: resItem.reason || resItem.error || null
                });

                // Cadência de 1.8s entre envios reais via SMTP para evitar rate-limit do provedor
                if (transporter && i < eligible.length - 1) {
                    await new Promise(r => setTimeout(r, 1800));
                }
            }

            console.log(`[WEEKLY PROJECT UPDATES] Lote ${batchId} (${triggerType}) finalizado: ${sentCount} enviados, ${skippedCount} pulados, ${errorCount} erros (Total elegíveis: ${eligible.length}).`);
            return {
                ok: true,
                batchId,
                totalEligible: eligible.length,
                sentCount,
                skippedCount,
                errorCount,
                smtpConfigured: !!transporter,
                results
            };
        } finally {
            isBatchRunning = false;
        }
    }

    /**
     * Inicialização das tabelas, seed dos 17 vendedores e backfill automático de cards existentes
     */
    async function initWeeklyUpdatesSchema() {
        await dbRun(`
            CREATE TABLE IF NOT EXISTS commercial_sellers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                email TEXT NOT NULL,
                legacy_key TEXT,
                role_label TEXT DEFAULT 'Vendedor(a)',
                is_fixed_cc INTEGER DEFAULT 0,
                active INTEGER DEFAULT 1,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS weekly_update_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER DEFAULT 1,
                day_of_week INTEGER DEFAULT 1,
                send_time TEXT DEFAULT '07:30',
                fixed_cc_emails TEXT,
                include_phases_up_to INTEGER DEFAULT 8,
                last_auto_week_key TEXT,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS weekly_update_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                batch_id TEXT,
                trigger_type TEXT,
                project_code TEXT,
                client_name TEXT,
                fase INTEGER,
                stage_label TEXT,
                to_emails TEXT,
                cc_emails TEXT,
                status TEXT,
                error_message TEXT,
                sent_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun('ALTER TABLE projects ADD COLUMN sellers_json TEXT').catch(() => {});

        // Seed idempotente dos 17 vendedores oficiais
        const existingSellers = await dbAll('SELECT * FROM commercial_sellers');
        if (existingSellers.length === 0) {
            for (const s of DEFAULT_SELLERS) {
                await dbRun(`
                    INSERT INTO commercial_sellers (name, email, legacy_key, role_label, is_fixed_cc, active)
                    VALUES (?, ?, ?, ?, ?, 1)
                `, [s.name, s.email.toLowerCase(), s.legacy_key, s.role_label, s.is_fixed_cc]);
            }
            console.log(`[WEEKLY PROJECT UPDATES] ${DEFAULT_SELLERS.length} vendedores comerciais pré-cadastrados com sucesso.`);
        }

        // Garantir registro singleton de configuração (Segunda-feira às 07:30, CC Gilson + Fernando + Vinicius Vidotti, até Fase 8)
        await getWeeklySettings();

        // Backfill não-destrutivo de sellers_json nos cards existentes que ainda não possuem sellers_json preenchido
        const allSellers = await dbAll('SELECT * FROM commercial_sellers');
        const allPrjs = await dbAll('SELECT code, contact, checklist, sellers_json FROM projects');
        let backfilledCount = 0;
        for (const p of allPrjs) {
            const parsedSellers = safeJson(p.sellers_json, null);
            if (Array.isArray(parsedSellers) && parsedSellers.length > 0) continue;
            const resolved = resolveProjectSellers(p, allSellers);
            if (resolved.length > 0) {
                await dbRun('UPDATE projects SET sellers_json = ? WHERE code = ?', [JSON.stringify(resolved), p.code]);
                backfilledCount++;
            }
        }
        if (backfilledCount > 0) {
            console.log(`[WEEKLY PROJECT UPDATES] Vínculo inicial de vendedores sincronizado automaticamente em ${backfilledCount} projetos existentes.`);
        }
    }

    /**
     * Verificador de agendamento a cada 60 segundos (Fuso America/Sao_Paulo)
     */
    async function checkWeeklyScheduleTick() {
        try {
            if (isBatchRunning) return;
            const settings = await getWeeklySettings();
            if (!settings || Number(settings.enabled) !== 1) return;

            const br = getBrazilNowParts();
            const targetDay = parseInt(settings.day_of_week, 10);
            if (br.dayOfWeek !== (isNaN(targetDay) ? 1 : targetDay)) return;

            const [targetHStr, targetMStr] = String(settings.send_time || '07:30').split(':');
            const targetMinutes = (parseInt(targetHStr, 10) || 7) * 60 + (parseInt(targetMStr, 10) || 30);

            // Dispara a partir do horário configurado (ex.: 07:30) até janela máxima de 4h caso o servidor estivesse em hibernação às 07:30
            if (br.minutesOfDay < targetMinutes || br.minutesOfDay > targetMinutes + 240) return;

            // Trava atômica por data local (YYYY-MM-DD) para nunca disparar duas vezes na mesma segunda-feira
            if (settings.last_auto_week_key === br.dateKey) return;

            const lockRes = await dbRun(
                'UPDATE weekly_update_settings SET last_auto_week_key = ?, updated_at = ? WHERE id = 1 AND (last_auto_week_key IS NULL OR last_auto_week_key != ?)',
                [br.dateKey, new Date().toISOString(), br.dateKey]
            );
            if (!lockRes || lockRes.changes === 0) return;

            console.log(`[WEEKLY PROJECT UPDATES] Disparando rotina automática agendada (${br.dateKey} ${br.hhmm} BRT)...`);
            await dispatchAllEligibleWeeklyEmails({ triggerType: 'AUTO_MONDAY' });
        } catch (err) {
            console.error('[WEEKLY PROJECT UPDATES SCHEDULER ERROR]:', err.message);
        }
    }

    // Inicia schema e cron
    setTimeout(() => {
        initWeeklyUpdatesSchema()
            .then(() => {
                setInterval(checkWeeklyScheduleTick, 60 * 1000);
                setTimeout(checkWeeklyScheduleTick, 10 * 1000);
            })
            .catch(err => console.error('[WEEKLY UPDATES INIT DB ERROR]:', err));
    }, 1500);

    // =========================================================================
    // ENDPOINTS REST: VENDEDORES, VÍNCULOS POR PROJETO, PREVIEW E DISPARO
    // =========================================================================

    function requireManagePermission(req, res, next) {
        const role = req.user ? req.user.role : '';
        const allowed = ['ALL', 'GERENTE', 'DIRETOR', 'GERENTE_COMERCIAL', 'ENGENHARIA', 'COMPRAS'];
        if (!req.user || !allowed.includes(role)) {
            return res.status(403).json({ error: 'Permissão restrita à Diretoria, Engenharia ou Gerência.' });
        }
        next();
    }

    // 1. Listar todos os vendedores comerciais (usado nos dropdowns de Novo Projeto, Cards e Configurações)
    app.get('/api/weekly-updates/sellers', authenticateToken, async (req, res) => {
        try {
            const sellers = await dbAll('SELECT * FROM commercial_sellers ORDER BY active DESC, name ASC');
            res.json(sellers);
        } catch (err) {
            res.status(500).json({ error: 'Erro ao listar vendedores: ' + err.message });
        }
    });

    // 2. Cadastrar novo vendedor
    app.post('/api/weekly-updates/sellers', authenticateToken, requireManagePermission, async (req, res) => {
        const { name, email, role_label, is_fixed_cc } = req.body || {};
        const cleanName = String(name || '').trim();
        const cleanEmail = String(email || '').trim().toLowerCase();

        if (!cleanName || !cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            return res.status(400).json({ error: 'Informe o nome e um e-mail válido para o vendedor.' });
        }

        try {
            const result = await dbRun(`
                INSERT INTO commercial_sellers (name, email, role_label, is_fixed_cc, active)
                VALUES (?, ?, ?, ?, 1)
            `, [cleanName, cleanEmail, String(role_label || 'Vendedor(a)').trim(), is_fixed_cc ? 1 : 0]);
            const created = await dbGet('SELECT * FROM commercial_sellers WHERE id = ?', [result.lastID]);
            res.status(201).json(created);
        } catch (err) {
            res.status(500).json({ error: 'Erro ao cadastrar vendedor: ' + err.message });
        }
    });

    // 3. Editar vendedor existente (nome, e-mail, cargo, ativo/inativo)
    app.put('/api/weekly-updates/sellers/:id', authenticateToken, requireManagePermission, async (req, res) => {
        const sellerId = parseInt(req.params.id, 10);
        const { name, email, role_label, is_fixed_cc, active } = req.body || {};
        if (!sellerId) return res.status(400).json({ error: 'ID inválido.' });

        try {
            const existing = await dbGet('SELECT * FROM commercial_sellers WHERE id = ?', [sellerId]);
            if (!existing) return res.status(404).json({ error: 'Vendedor não encontrado.' });

            const nextName = name !== undefined ? String(name).trim() : existing.name;
            const nextEmail = email !== undefined ? String(email).trim().toLowerCase() : existing.email;
            if (!nextName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
                return res.status(400).json({ error: 'Nome e e-mail válido são obrigatórios.' });
            }
            const nextRole = role_label !== undefined ? String(role_label).trim() : existing.role_label;
            const nextCc = is_fixed_cc !== undefined ? (is_fixed_cc ? 1 : 0) : existing.is_fixed_cc;
            const nextActive = active !== undefined ? (active ? 1 : 0) : existing.active;

            await dbRun(`
                UPDATE commercial_sellers
                SET name = ?, email = ?, role_label = ?, is_fixed_cc = ?, active = ?
                WHERE id = ?
            `, [nextName, nextEmail, nextRole, nextCc, nextActive, sellerId]);

            // Atualizar nome/e-mail nos snapshots sellers_json dos projetos que referenciam este ID
            const allPrjs = await dbAll('SELECT code, sellers_json, checklist FROM projects WHERE sellers_json IS NOT NULL');
            for (const p of allPrjs) {
                const list = safeJson(p.sellers_json, []);
                if (!Array.isArray(list)) continue;
                let changed = false;
                const updatedList = list.map(item => {
                    if (item && Number(item.id) === sellerId) {
                        changed = true;
                        return { ...item, name: nextName, email: nextEmail, role_label: nextRole };
                    }
                    return item;
                });
                if (changed) {
                    const chk = safeJson(p.checklist, {});
                    chk.sellers = updatedList;
                    await dbRun('UPDATE projects SET sellers_json = ?, checklist = ? WHERE code = ?', [
                        JSON.stringify(updatedList),
                        JSON.stringify(chk),
                        p.code
                    ]);
                }
            }

            const updated = await dbGet('SELECT * FROM commercial_sellers WHERE id = ?', [sellerId]);
            res.json(updated);
        } catch (err) {
            res.status(500).json({ error: 'Erro ao atualizar vendedor: ' + err.message });
        }
    });

    // 4. Excluir vendedor
    app.delete('/api/weekly-updates/sellers/:id', authenticateToken, requireManagePermission, async (req, res) => {
        const sellerId = parseInt(req.params.id, 10);
        if (!sellerId) return res.status(400).json({ error: 'ID inválido.' });
        try {
            await dbRun('DELETE FROM commercial_sellers WHERE id = ?', [sellerId]);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao remover vendedor: ' + err.message });
        }
    });

    // 5. Vincular 1 ou mais vendedores a um Card de Projeto
    app.put('/api/weekly-updates/projects/:code/sellers', authenticateToken, async (req, res) => {
        const { code } = req.params;
        const { seller_ids, custom_sellers } = req.body || {};

        try {
            const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
            if (!project) return res.status(404).json({ error: 'Projeto não encontrado.' });

            const allSellers = await dbAll('SELECT * FROM commercial_sellers');
            const selected = [];
            const seen = new Set();

            if (Array.isArray(seller_ids)) {
                seller_ids.forEach(rawId => {
                    const s = allSellers.find(x => x.id === Number(rawId));
                    if (s) {
                        const k = `id:${s.id}`;
                        if (!seen.has(k)) {
                            seen.add(k);
                            selected.push({
                                id: s.id,
                                name: s.name,
                                email: s.email,
                                legacy_key: s.legacy_key || null,
                                role_label: s.role_label || 'Vendedor(a)'
                            });
                        }
                    }
                });
            }

            if (Array.isArray(custom_sellers)) {
                custom_sellers.forEach(cs => {
                    if (!cs || !cs.email) return;
                    const cleanEm = String(cs.email).trim().toLowerCase();
                    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEm)) return;
                    const k = `em:${cleanEm}`;
                    if (!seen.has(k)) {
                        seen.add(k);
                        selected.push({
                            id: cs.id || null,
                            name: String(cs.name || cleanEm.split('@')[0]).trim(),
                            email: cleanEm,
                            legacy_key: cs.legacy_key || null,
                            role_label: 'Vendedor(a)'
                        });
                    }
                });
            }

            const chk = safeJson(project.checklist, {});
            chk.sellers = selected;
            if (selected.length > 0) {
                // Preserva compatibilidade total com filtros e rotinas legadas usando legacy_key ou email do 1º vendedor
                chk.diagnostico_user = selected[0].legacy_key || selected[0].email;
            } else {
                chk.diagnostico_user = '';
            }

            await dbRun(
                'UPDATE projects SET sellers_json = ?, checklist = ?, lastUpdate = ? WHERE code = ?',
                [JSON.stringify(selected), JSON.stringify(chk), new Date().toISOString(), code]
            );

            const auditUser = req.user ? req.user.username : 'Sistema';
            const namesLog = selected.length > 0 ? selected.map(s => `${s.name} <${s.email}>`).join(', ') : 'Nenhum';
            await dbRun(
                'INSERT INTO project_audit_trail (projectCode, user, action, timestamp) VALUES (?, ?, ?, ?)',
                [code, auditUser, `Atualizou vendedor(es) responsável(is) do projeto: ${namesLog}`, new Date().toISOString()]
            ).catch(() => {});

            res.json({
                success: true,
                code,
                sellers: selected,
                checklist: chk
            });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao salvar vendedores do projeto: ' + err.message });
        }
    });

    // 6. Obter configurações do agendamento semanal + resumo dos projetos elegíveis + histórico recente
    app.get('/api/weekly-updates/overview', authenticateToken, async (req, res) => {
        try {
            const settings = await getWeeklySettings();
            const maxPhase = parseInt(settings.include_phases_up_to, 10) || 8;
            const { projects, sellers } = await loadEnrichedProjectsForWeeklyUpdates();
            const eligibleProjects = projects
                .filter(p => isProjectEligibleForWeeklyUpdate(p, maxPhase))
                .map(p => ({
                    code: p.code,
                    client: p.client,
                    project_name: p.project_name || '',
                    sku: p.sku,
                    fase: p.fase,
                    phase_label: PHASE_SHORT_LABELS[p.fase] || `Fase ${p.fase}`,
                    board_location: p.board_location,
                    import_stage: p.effective_import_stage,
                    import_stage_label: p.effective_import_stage ? (IMPORT_STAGE_LABELS[p.effective_import_stage] || p.effective_import_stage) : null,
                    sellers: p.resolved_sellers,
                    pendencies_count: (p.active_pendencies || []).length,
                    lastUpdate: p.lastUpdate
                }));

            const logs = await dbAll('SELECT * FROM weekly_update_logs ORDER BY id DESC LIMIT 60');
            const smtpConfigured = !!(process.env.SMTP_HOST && process.env.SMTP_HOST !== 'smtp.exemplo.com' && process.env.SMTP_USER);

            res.json({
                settings,
                smtpConfigured,
                serverBrazilTime: getBrazilNowParts(),
                sellers,
                eligibleProjects,
                logs
            });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao carregar visão geral de atualizações semanais: ' + err.message });
        }
    });

    // 7. Atualizar configurações do disparo automático semanal
    app.put('/api/weekly-updates/settings', authenticateToken, requireManagePermission, async (req, res) => {
        const { enabled, day_of_week, send_time, fixed_cc_emails, include_phases_up_to } = req.body || {};
        try {
            const current = await getWeeklySettings();
            const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : current.enabled;
            const nextDay = day_of_week !== undefined ? Math.max(0, Math.min(6, parseInt(day_of_week, 10) || 0)) : current.day_of_week;
            const nextTime = (send_time && /^\d{2}:\d{2}$/.test(String(send_time).trim())) ? String(send_time).trim() : current.send_time;
            const nextCc = fixed_cc_emails !== undefined ? String(fixed_cc_emails).trim() : current.fixed_cc_emails;
            const nextMaxPhase = include_phases_up_to !== undefined ? Math.max(1, Math.min(8, parseInt(include_phases_up_to, 10) || 8)) : current.include_phases_up_to;

            await dbRun(`
                UPDATE weekly_update_settings
                SET enabled = ?, day_of_week = ?, send_time = ?, fixed_cc_emails = ?, include_phases_up_to = ?, updated_at = ?
                WHERE id = 1
            `, [nextEnabled, nextDay, nextTime, nextCc, nextMaxPhase, new Date().toISOString()]);

            const updated = await getWeeklySettings();
            res.json({ success: true, settings: updated });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao salvar configurações: ' + err.message });
        }
    });

    // 8. Pré-visualizar HTML exato do e-mail semanal de um projeto específico
    app.get('/api/weekly-updates/preview/:code', authenticateToken, async (req, res) => {
        try {
            const settings = await getWeeklySettings();
            const { projects } = await loadEnrichedProjectsForWeeklyUpdates();
            const target = projects.find(p => p.code === req.params.code);
            if (!target) return res.status(404).json({ error: 'Projeto não encontrado.' });

            const payload = buildProjectWeeklyEmailPayload(target, settings);
            res.json({
                code: target.code,
                client: target.client,
                fase: target.fase,
                eligible: isProjectEligibleForWeeklyUpdate(target, settings.include_phases_up_to || 8),
                ...payload
            });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao gerar pré-visualização: ' + err.message });
        }
    });

    // 9. Disparar manualmente o e-mail de atualização de UM único projeto agora (com suporte a test_to isolado)
    app.post('/api/weekly-updates/send-project/:code', authenticateToken, requireManagePermission, async (req, res) => {
        try {
            const settings = await getWeeklySettings();
            const { projects } = await loadEnrichedProjectsForWeeklyUpdates();
            const target = projects.find(p => p.code === req.params.code);
            if (!target) return res.status(404).json({ error: 'Projeto não encontrado.' });

            const rawTestTo = (req.body && req.body.test_to) ? String(req.body.test_to).trim().toLowerCase() : null;
            if (rawTestTo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawTestTo)) {
                return res.status(400).json({ error: 'E-mail de teste inválido.' });
            }

            const result = await dispatchSingleProjectWeeklyEmail(target, settings, {
                triggerType: rawTestTo ? 'TEST_EMAIL' : 'MANUAL_SINGLE',
                testRecipientEmail: rawTestTo || null
            });
            res.json(result);
        } catch (err) {
            res.status(500).json({ error: 'Erro ao disparar atualização do projeto: ' + err.message });
        }
    });

    // 10. Disparar manualmente o lote completo de todos os projetos elegíveis agora
    app.post('/api/weekly-updates/send-all-now', authenticateToken, requireManagePermission, async (req, res) => {
        try {
            const summary = await dispatchAllEligibleWeeklyEmails({ triggerType: 'MANUAL_BATCH' });
            res.json(summary);
        } catch (err) {
            res.status(500).json({ error: 'Erro ao disparar lote semanal: ' + err.message });
        }
    });
};
