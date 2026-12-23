const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const nodemailer = require('nodemailer');

const HEADER_LOGO_PATH = path.join(__dirname, '..', 'media', 'tecfag_logo_white.png');

/**
 * Módulo Isolado de Agenda Pessoal & Gestão Operacional MRP (/agenda, /api/agenda/*)
 * - Banco SQLite próprio: tecfag_agenda.db (Modo WAL, zero risco de lock no banco principal do MRP)
 * - Privacidade estrita: cada usuário autenticado enxerga EXCLUSIVAMENTE seus próprios lembretes, tarefas, notas e configurações
 * - Camadas automáticas somente-leitura do MRP (Câmbio, Embarques/Comex, Projetos, Frota, Segregados) filtradas conforme permissão de cargo do usuário
 * - Suporte a recorrência, checklist interno, adiamento rápido (snooze), exportação .ics (Outlook/Google/Celular) e lembretes/resumo diário por e-mail
 */
module.exports = function registerAgendaModule({
    app,
    mrpDb,
    authenticateToken,
    DB_DIR
}) {
    const AGENDA_DB_PATH = path.join(DB_DIR, 'tecfag_agenda.db');
    const FLEET_DB_PATH = process.env.FLEET_DATABASE_PATH || path.join(DB_DIR, 'tecfag_frota.db');
    const SEG_DB_PATH = path.join(DB_DIR, 'tecfag_segregados.db');

    if (!fs.existsSync(DB_DIR)) {
        try { fs.mkdirSync(DB_DIR, { recursive: true }); } catch (e) {}
    }

    const agendaDb = new sqlite3.Database(AGENDA_DB_PATH, (err) => {
        if (err) {
            console.error('[AGENDA DB] Erro ao abrir tecfag_agenda.db:', err.message);
        } else {
            try { agendaDb.configure('busyTimeout', 8000); } catch (e) {}
            console.log(`[AGENDA DB] Conectado com sucesso ao banco isolado da Agenda: ${AGENDA_DB_PATH}`);
            initAgendaDatabase();
        }
    });

    const aRun = (sql, params = []) => new Promise((resolve, reject) => {
        agendaDb.run(sql, params, function (err) {
            err ? reject(err) : resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
    const aGet = (sql, params = []) => new Promise((resolve, reject) => {
        agendaDb.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
    const aAll = (sql, params = []) => new Promise((resolve, reject) => {
        agendaDb.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });

    const mrpAll = (sql, params = []) => new Promise((resolve) => {
        if (!mrpDb) return resolve([]);
        mrpDb.all(sql, params, (err, rows) => resolve(err ? [] : (rows || [])));
    });
    const mrpGet = (sql, params = []) => new Promise((resolve) => {
        if (!mrpDb) return resolve(null);
        mrpDb.get(sql, params, (err, row) => resolve(err ? null : row));
    });

    function queryExternalSqlite(dbFilePath, sql, params = []) {
        return new Promise((resolve) => {
            if (!fs.existsSync(dbFilePath)) return resolve([]);
            const extDb = new sqlite3.Database(dbFilePath, sqlite3.OPEN_READONLY, (openErr) => {
                if (openErr) return resolve([]);
                try { extDb.configure('busyTimeout', 5000); } catch (e) {}
                extDb.all(sql, params, (qErr, rows) => {
                    extDb.close(() => resolve(qErr ? [] : (rows || [])));
                });
            });
        });
    }

    function initAgendaDatabase() {
        agendaDb.serialize(() => {
            agendaDb.run('PRAGMA journal_mode = WAL');
            agendaDb.run('PRAGMA foreign_keys = ON');

            agendaDb.run(`CREATE TABLE IF NOT EXISTS agenda_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                owner_username TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT DEFAULT '',
                event_type TEXT NOT NULL DEFAULT 'LEMBRETE',
                priority TEXT NOT NULL DEFAULT 'NORMAL',
                color TEXT DEFAULT '#38bdf8',
                start_date TEXT NOT NULL,
                start_time TEXT,
                end_date TEXT,
                end_time TEXT,
                all_day INTEGER NOT NULL DEFAULT 0,
                recurrence TEXT NOT NULL DEFAULT 'NONE',
                recurrence_until TEXT,
                completed_dates_json TEXT DEFAULT '[]',
                checklist_json TEXT DEFAULT '[]',
                status TEXT NOT NULL DEFAULT 'PENDING',
                completed_at TEXT,
                reminder_minutes INTEGER DEFAULT 15,
                email_reminder INTEGER NOT NULL DEFAULT 0,
                last_email_reminded_key TEXT,
                linked_entity_type TEXT,
                linked_entity_code TEXT,
                linked_entity_label TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )`);

            agendaDb.run(`CREATE INDEX IF NOT EXISTS idx_agenda_owner_date ON agenda_events(owner_username, start_date)`);
            agendaDb.run(`CREATE INDEX IF NOT EXISTS idx_agenda_owner_status ON agenda_events(owner_username, status)`);
            agendaDb.run(`ALTER TABLE agenda_events ADD COLUMN recurrence_day INTEGER`, () => {});
            agendaDb.run(`ALTER TABLE agenda_events ADD COLUMN weekend_shift TEXT DEFAULT 'NONE'`, () => {});

            agendaDb.run(`CREATE TABLE IF NOT EXISTS agenda_user_settings (
                owner_username TEXT PRIMARY KEY,
                layers_json TEXT DEFAULT '{}',
                default_view TEXT DEFAULT 'month',
                daily_digest_enabled INTEGER NOT NULL DEFAULT 0,
                daily_digest_time TEXT DEFAULT '07:30',
                digest_email_override TEXT,
                last_digest_sent_date TEXT,
                scratchpad_text TEXT DEFAULT '',
                updated_at TEXT NOT NULL
            )`);
        });
    }

    // ==========================================
    // IDENTIDADE & PERMISSÕES ESTRITAS POR USUÁRIO
    // ==========================================
    function getCanonicalOwner(user) {
        if (!user || !user.username) return '';
        return String(user.username).trim().toLowerCase();
    }

    function getUserCapabilities(user) {
        const uname = getCanonicalOwner(user);
        const role = String((user && user.role) || '').toUpperCase().trim();

        const isGilson = uname === 'gilson' || uname === 'gilson@tecfag.com.br';
        const isJhenifer = uname === 'jhenifer' || uname === 'adm@tecfag.com.br';
        const isWillian = uname === 'willian' || uname === 'operacional@valempack.com.br' || uname === 'operaciona@valempack.com.br';
        const isMarcio = uname === 'marcio' || uname === 'márcio' || uname === 'marcio.floriano' || uname === 'almoxarifado2' || uname === 'almoxarifado2@tecfag.com.br';
        const isPatricia = uname === 'patricia' || uname === 'patrícia' || uname === 'vendas6' || uname === 'vendas6@tecfag.com.br' || uname === 'contato@tecfag.com.br';
        const isFernandaFin = uname === 'fernanda' || uname === 'financeiro3' || uname === 'financeiro3@tecfag.com.br' || role === 'FINANCEIRO';
        const isAdmin = uname === 'admin' || role === 'ALL' || role === 'DIRETOR';

        const canSeeFx = Boolean(isAdmin || isGilson || isJhenifer || isFernandaFin || role === 'GERENTE' || role === 'COMPRAS');
        const canSeeComex = Boolean(canSeeFx || isWillian || isMarcio || role === 'ENGENHARIA');
        const canSeeProjects = Boolean(isAdmin || isGilson || role === 'GERENTE' || role === 'GERENTE_COMERCIAL' || role === 'ENGENHARIA' || role === 'VENDAS' || role === 'TECNICO' || isJhenifer || isWillian);
        const canSeeAllFleet = Boolean(isAdmin || isGilson || isJhenifer || isPatricia || isFernandaFin || role === 'GERENTE' || role === 'RH');
        const canSeeSegregated = Boolean(role !== 'RH' || isAdmin || isGilson);

        return {
            uname,
            role,
            canSeeFx,
            canSeeComex,
            canSeeProjects,
            canSeeAllFleet,
            canSeeSegregated
        };
    }

    function getBrazilNow() {
        const now = new Date();
        const fmt = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Sao_Paulo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        });
        const parts = {};
        fmt.formatToParts(now).forEach((p) => { parts[p.type] = p.value; });
        const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
        const hh = parts.hour === '24' ? '00' : parts.hour;
        const timeStr = `${hh}:${parts.minute}`;
        return { dateStr, timeStr };
    }

    function safeJsonParse(raw, fallback) {
        if (!raw) return fallback;
        if (typeof raw === 'object') return raw;
        try {
            return JSON.parse(raw);
        } catch (e) {
            return fallback;
        }
    }

    function addDaysIso(dateStr, days) {
        const d = new Date(`${dateStr}T12:00:00Z`);
        if (isNaN(d.getTime())) return dateStr;
        d.setUTCDate(d.getUTCDate() + days);
        return d.toISOString().split('T')[0];
    }

    function isValidDateStr(s) {
        return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.trim());
    }

    function normalizeTimeStr(s) {
        if (!s || typeof s !== 'string') return null;
        const m = s.trim().match(/^(\d{1,2}):(\d{2})/);
        if (!m) return null;
        const hh = Math.min(23, Math.max(0, parseInt(m[1], 10)));
        const mm = Math.min(59, Math.max(0, parseInt(m[2], 10)));
        return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    }

    /**
     * Expande ocorrências de eventos pessoais (únicos ou recorrentes) dentro da janela [rangeStart, rangeEnd]
     */
    function expandPersonalEventOccurrences(ev, rangeStart, rangeEnd) {
        const completedDates = new Set(safeJsonParse(ev.completed_dates_json, []));
        const checklist = safeJsonParse(ev.checklist_json, []);
        const rec = String(ev.recurrence || 'NONE').toUpperCase();
        const start = ev.start_date;
        if (!isValidDateStr(start)) return [];

        const makeItem = (occDate, isRecurringInstance = false) => {
            const isOccDone = rec === 'NONE'
                ? ev.status === 'DONE'
                : (ev.status === 'DONE' || completedDates.has(occDate));
            return {
                id: ev.id,
                uid: isRecurringInstance ? `pers-${ev.id}-${occDate}` : `pers-${ev.id}`,
                layer: 'PERSONAL',
                is_personal: true,
                is_recurring_instance: isRecurringInstance,
                occurrence_date: occDate,
                title: ev.title,
                description: ev.description || '',
                event_type: ev.event_type || 'LEMBRETE',
                priority: ev.priority || 'NORMAL',
                color: ev.color || '#38bdf8',
                date: occDate,
                start_date: ev.start_date,
                start_time: ev.start_time || null,
                end_date: isRecurringInstance ? occDate : (ev.end_date || occDate),
                end_time: ev.end_time || null,
                all_day: Boolean(ev.all_day || !ev.start_time),
                recurrence: rec,
                recurrence_until: ev.recurrence_until || null,
                recurrence_day: ev.recurrence_day ? parseInt(ev.recurrence_day, 10) : null,
                weekend_shift: ev.weekend_shift || 'NONE',
                status: isOccDone ? 'DONE' : ev.status,
                checklist,
                reminder_minutes: ev.reminder_minutes !== null && ev.reminder_minutes !== undefined ? ev.reminder_minutes : 15,
                email_reminder: Boolean(ev.email_reminder),
                linked_entity_type: ev.linked_entity_type || null,
                linked_entity_code: ev.linked_entity_code || null,
                linked_entity_label: ev.linked_entity_label || null,
                created_at: ev.created_at,
                updated_at: ev.updated_at
            };
        };

        if (rec === 'NONE') {
            const endD = isValidDateStr(ev.end_date) && ev.end_date >= start ? ev.end_date : start;
            if (endD < rangeStart || start > rangeEnd) return [];
            return [makeItem(start, false)];
        }

        const until = isValidDateStr(ev.recurrence_until) && ev.recurrence_until < rangeEnd
            ? ev.recurrence_until
            : rangeEnd;
        if (start > until) return [];

        const results = [];
        const startObj = new Date(`${start}T12:00:00Z`);
        const startDow = startObj.getUTCDay();
        const startDom = startObj.getUTCDate();
        const startMonth = startObj.getUTCMonth();

        if (rec === 'MONTHLY') {
            const desiredDom = Math.min(31, Math.max(1, parseInt(ev.recurrence_day, 10) || startDom));
            const wShift = String(ev.weekend_shift || 'NONE').toUpperCase();
            const rStartObj = new Date(`${start < rangeStart ? rangeStart : start}T12:00:00Z`);
            const rEndObj = new Date(`${until}T12:00:00Z`);

            let y = rStartObj.getUTCFullYear();
            let m = rStartObj.getUTCMonth() - 1;
            if (m < 0) { m = 11; y--; }

            let safetyM = 0;
            while (safetyM < 60) {
                safetyM++;
                const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
                const dayInMonth = Math.min(desiredDom, lastDay);
                const occObj = new Date(Date.UTC(y, m, dayInMonth, 12, 0, 0));
                const dow = occObj.getUTCDay();

                if (wShift === 'NEXT_BUSINESS_DAY') {
                    if (dow === 6) occObj.setUTCDate(occObj.getUTCDate() + 2);
                    else if (dow === 0) occObj.setUTCDate(occObj.getUTCDate() + 1);
                } else if (wShift === 'PREV_BUSINESS_DAY') {
                    if (dow === 6) occObj.setUTCDate(occObj.getUTCDate() - 1);
                    else if (dow === 0) occObj.setUTCDate(occObj.getUTCDate() - 2);
                }

                const occIso = occObj.toISOString().split('T')[0];
                if (occIso >= start && occIso <= until && occIso >= rangeStart && occIso <= rangeEnd) {
                    if (!results.some(x => x.date === occIso)) {
                        results.push(makeItem(occIso, true));
                    }
                }
                if (y > rEndObj.getUTCFullYear() || (y === rEndObj.getUTCFullYear() && m > rEndObj.getUTCMonth())) {
                    break;
                }
                m++;
                if (m > 11) { m = 0; y++; }
            }
            return results;
        }

        let cursor = start < rangeStart ? rangeStart : start;
        let safety = 0;
        while (cursor <= until && safety < 420) {
            safety++;
            const curObj = new Date(`${cursor}T12:00:00Z`);
            const dow = curObj.getUTCDay();
            let matches = false;

            if (rec === 'DAILY') {
                matches = true;
            } else if (rec === 'WEEKDAYS') {
                matches = dow >= 1 && dow <= 5;
            } else if (rec === 'WEEKLY') {
                matches = dow === startDow;
            } else if (rec === 'BIWEEKLY') {
                const diffDays = Math.round((curObj - startObj) / 86400000);
                matches = diffDays >= 0 && diffDays % 14 === 0;
            } else if (rec === 'YEARLY') {
                if (curObj.getUTCMonth() === startMonth) {
                    const lastDayOfMonth = new Date(Date.UTC(curObj.getUTCFullYear(), startMonth + 1, 0)).getUTCDate();
                    matches = curObj.getUTCDate() === Math.min(startDom, lastDayOfMonth);
                }
            }

            if (matches) {
                results.push(makeItem(cursor, true));
            }
            cursor = addDaysIso(cursor, 1);
        }
        return results;
    }

    // ==========================================
    // CAMADAS AUTOMÁTICAS DO MRP (SOMENTE-LEITURA & FILTRADAS POR PERFIL)
    // ==========================================
    async function loadMrpOverlayEvents(user, rangeStart, rangeEnd) {
        const caps = getUserCapabilities(user);
        const overlays = [];

        // 1. Camada: Câmbio & Pagamentos Internacionais (FX_PAYMENTS)
        if (caps.canSeeFx) {
            const fxRows = await mrpAll(`
                SELECT p.*, o.po_number, o.invoice_number, o.supplier_name, o.client_name, o.project_code, o.stage
                FROM stock_order_payments p
                JOIN stock_orders o ON p.order_id = o.id
                WHERE o.stage != 'CANCELADO'
                  AND p.due_date >= ? AND p.due_date <= ?
                ORDER BY p.due_date ASC
            `, [rangeStart, rangeEnd]);

            for (const r of fxRows) {
                const isPaid = r.status === 'PAID';
                const amtFmt = Number(r.amount_currency || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                overlays.push({
                    uid: `fx-${r.id}`,
                    layer: 'FX_PAYMENTS',
                    is_personal: false,
                    date: r.due_date,
                    start_date: r.due_date,
                    start_time: null,
                    all_day: true,
                    status: isPaid ? 'DONE' : 'PENDING',
                    color: isPaid ? '#10b981' : '#f59e0b',
                    priority: isPaid ? 'NORMAL' : 'ALTA',
                    event_type: 'CAMBIO',
                    title: `💵 ${isPaid ? '[PAGO] ' : ''}${r.currency || 'USD'} ${amtFmt} • ${r.po_number}`,
                    description: `${r.description || `Parcela #${r.installment_number}`} (${r.percentage}%)\nFornecedor: ${r.supplier_name || '-'}\nInvoice: ${r.invoice_number || '-'}${r.client_name ? `\nCliente: ${r.client_name}` : ''}`,
                    linked_entity_type: 'IMPORT_ORDER',
                    linked_entity_code: r.po_number,
                    linked_entity_label: `${r.po_number} (${r.invoice_number || 'Sem Inv.'})`
                });
            }
        }

        // 2. Camada: Embarques & Chegadas Comex (COMEX_LOGISTICS)
        if (caps.canSeeComex) {
            const ordRows = await mrpAll(`
                SELECT id, po_number, invoice_number, supplier_name, client_name, stage, etd_date, eta_port_date, eta_warehouse_date
                FROM stock_orders
                WHERE stage NOT IN ('DOCA_GALPAO', 'CANCELADO')
                  AND (
                    (etd_date >= ? AND etd_date <= ?)
                    OR (eta_port_date >= ? AND eta_port_date <= ?)
                    OR (eta_warehouse_date >= ? AND eta_warehouse_date <= ?)
                  )
            `, [rangeStart, rangeEnd, rangeStart, rangeEnd, rangeStart, rangeEnd]);

            for (const o of ordRows) {
                if (o.etd_date && o.etd_date >= rangeStart && o.etd_date <= rangeEnd && (o.stage === 'PO_EMITIDA' || o.stage === 'EM_FABRICACAO' || o.stage === 'PACKING_LIST_EMBARQUE')) {
                    overlays.push({
                        uid: `comex-etd-${o.id}`,
                        layer: 'COMEX_LOGISTICS',
                        is_personal: false,
                        date: o.etd_date,
                        start_date: o.etd_date,
                        all_day: true,
                        status: 'PENDING',
                        color: '#0ea5e9',
                        priority: 'NORMAL',
                        event_type: 'COMEX',
                        title: `🚢 ETD Embarque: ${o.po_number}`,
                        description: `Previsão de saída (ETD) da carga ${o.po_number} (${o.invoice_number || 'S/N'}).\nFornecedor: ${o.supplier_name || '-'}${o.client_name ? `\nCliente: ${o.client_name}` : ''}`,
                        linked_entity_type: 'IMPORT_ORDER',
                        linked_entity_code: o.po_number,
                        linked_entity_label: `${o.po_number} • ${o.supplier_name || ''}`
                    });
                }
                if (o.eta_port_date && o.eta_port_date >= rangeStart && o.eta_port_date <= rangeEnd) {
                    overlays.push({
                        uid: `comex-port-${o.id}`,
                        layer: 'COMEX_LOGISTICS',
                        is_personal: false,
                        date: o.eta_port_date,
                        start_date: o.eta_port_date,
                        all_day: true,
                        status: 'PENDING',
                        color: '#38bdf8',
                        priority: 'NORMAL',
                        event_type: 'COMEX',
                        title: `⚓ ETA Porto: ${o.po_number}`,
                        description: `Previsão de atracação no Porto — ${o.po_number} (${o.invoice_number || 'S/N'}).\nFornecedor: ${o.supplier_name || '-'}`,
                        linked_entity_type: 'IMPORT_ORDER',
                        linked_entity_code: o.po_number,
                        linked_entity_label: `${o.po_number} • Porto`
                    });
                }
                if (o.eta_warehouse_date && o.eta_warehouse_date >= rangeStart && o.eta_warehouse_date <= rangeEnd) {
                    overlays.push({
                        uid: `comex-wh-${o.id}`,
                        layer: 'COMEX_LOGISTICS',
                        is_personal: false,
                        date: o.eta_warehouse_date,
                        start_date: o.eta_warehouse_date,
                        all_day: true,
                        status: 'PENDING',
                        color: '#22d3ee',
                        priority: 'ALTA',
                        event_type: 'COMEX',
                        title: `🏢 Previsão Doca Tecfag: ${o.po_number}`,
                        description: `Previsão de chegada física na Doca Tecfag — ${o.po_number} (${o.invoice_number || 'S/N'}).${o.client_name ? `\nProjeto/Cliente: ${o.client_name}` : ''}`,
                        linked_entity_type: 'IMPORT_ORDER',
                        linked_entity_code: o.po_number,
                        linked_entity_label: `${o.po_number} • Doca Tecfag`
                    });
                }
            }
        }

        // 3. Camada: Projetos, Tarefas CRM & Prazos de Fase/Entrega (PROJECTS)
        if (caps.canSeeProjects) {
            const prjRows = await mrpAll(`
                SELECT code, client, project_name, sku, fase, faseEntryDate, prazos, delivery_date, crm_task_title, crm_task_date, sellers_json
                FROM projects
                WHERE (is_archived IS NULL OR is_archived = 0)
                  AND (motivoPerda IS NULL OR motivoPerda = '')
                  AND COALESCE(fase, 1) < 8
            `);

            const phaseNames = {
                1: 'Fase 1 (Diagnóstico/Eng.)',
                2: 'Fase 2 (Proposta/Contrato)',
                3: 'Fase 3 (Proforma/Câmbio)',
                4: 'Fase 4 (Fabricação)',
                5: 'Fase 5 (Embarque/Desembaraço)',
                6: 'Fase 6 (Oficina/Testes FAT)',
                7: 'Fase 7 (Entrega/Startup SAT)'
            };

            for (const p of prjRows) {
                const shortCode = String(p.code || '').replace(/^PRJTEC0+/, 'PRJ');
                const labelBase = `${shortCode} • ${p.client || 'Cliente'}`;

                if (p.delivery_date && isValidDateStr(p.delivery_date.slice(0, 10))) {
                    const dDate = p.delivery_date.slice(0, 10);
                    if (dDate >= rangeStart && dDate <= rangeEnd) {
                        overlays.push({
                            uid: `prj-deliv-${p.code}`,
                            layer: 'PROJECTS',
                            is_personal: false,
                            date: dDate,
                            start_date: dDate,
                            all_day: true,
                            status: 'PENDING',
                            color: '#a855f7',
                            priority: 'ALTA',
                            event_type: 'PROJETO',
                            title: `🎯 Entrega Projeto: ${labelBase}`,
                            description: `Data prevista de entrega do projeto ${p.code}\nCliente: ${p.client || '-'}\nEscopo: ${p.project_name || p.sku || '-'}`,
                            linked_entity_type: 'PROJECT',
                            linked_entity_code: p.code,
                            linked_entity_label: `${p.code} • ${p.client || ''}`
                        });
                    }
                }

                if (p.crm_task_date && isValidDateStr(p.crm_task_date.slice(0, 10))) {
                    const tDate = p.crm_task_date.slice(0, 10);
                    if (tDate >= rangeStart && tDate <= rangeEnd) {
                        overlays.push({
                            uid: `prj-crm-${p.code}`,
                            layer: 'PROJECTS',
                            is_personal: false,
                            date: tDate,
                            start_date: tDate,
                            all_day: true,
                            status: 'PENDING',
                            color: '#c084fc',
                            priority: 'NORMAL',
                            event_type: 'PROJETO',
                            title: `📋 ${p.crm_task_title || 'Atividade Projeto'}: ${shortCode}`,
                            description: `Tarefa vinculada ao projeto ${p.code} (${p.client || '-'}).`,
                            linked_entity_type: 'PROJECT',
                            linked_entity_code: p.code,
                            linked_entity_label: `${p.code} • ${p.client || ''}`
                        });
                    }
                }

                // Meta de SLA da fase atual (apenas fases operacionais 1, 2, 3, 6 e 7 para não poluir com 55d de navio já cobertos no Comex)
                const faseNum = parseInt(p.fase, 10) || 1;
                if ([1, 2, 3, 6, 7].includes(faseNum) && p.faseEntryDate) {
                    const entryIso = String(p.faseEntryDate).slice(0, 10);
                    if (isValidDateStr(entryIso)) {
                        const prazosObj = safeJsonParse(p.prazos, {});
                        const slaDays = parseInt(prazosObj[`fase${faseNum}`], 10) || 5;
                        const slaDue = addDaysIso(entryIso, slaDays);
                        if (slaDue >= rangeStart && slaDue <= rangeEnd) {
                            overlays.push({
                                uid: `prj-sla-${p.code}-f${faseNum}`,
                                layer: 'PROJECTS',
                                is_personal: false,
                                date: slaDue,
                                start_date: slaDue,
                                all_day: true,
                                status: 'PENDING',
                                color: '#8b5cf6',
                                priority: 'NORMAL',
                                event_type: 'PROJETO',
                                title: `⏱️ SLA ${phaseNames[faseNum] || `Fase ${faseNum}`}: ${labelBase}`,
                                description: `Vencimento do SLA (${slaDays}d) na ${phaseNames[faseNum] || `Fase ${faseNum}`}\nProjeto: ${p.code} — ${p.project_name || p.sku || ''}`,
                                linked_entity_type: 'PROJECT',
                                linked_entity_code: p.code,
                                linked_entity_label: `${p.code} • ${p.client || ''}`
                            });
                        }
                    }
                }
            }
        }

        // 4. Camada: Frota & Reservas de Veículos (FLEET)
        try {
            const fleetParams = [rangeEnd, rangeStart];
            let fleetSql = `
                SELECT id, plate, vehicle_name, driver_username, driver_name, purpose_type, destination, dest_city, project_code, start_at, end_at, status
                FROM fleet_reservations
                WHERE status IN ('APPROVED', 'PENDING', 'ACTIVE')
                  AND SUBSTR(start_at, 1, 10) <= ?
                  AND SUBSTR(end_at, 1, 10) >= ?
            `;
            if (!caps.canSeeAllFleet) {
                fleetSql += ` AND LOWER(driver_username) = ?`;
                fleetParams.push(caps.uname);
            }
            const fleetRows = await queryExternalSqlite(FLEET_DB_PATH, fleetSql, fleetParams);
            for (const fr of fleetRows) {
                const sDate = String(fr.start_at || '').slice(0, 10);
                const sTime = normalizeTimeStr(String(fr.start_at || '').slice(11, 16));
                const eTime = normalizeTimeStr(String(fr.end_at || '').slice(11, 16));
                if (!isValidDateStr(sDate)) continue;
                const destLabel = fr.dest_city || fr.destination || 'Viagem';
                overlays.push({
                    uid: `fleet-res-${fr.id}`,
                    layer: 'FLEET',
                    is_personal: false,
                    date: sDate < rangeStart ? rangeStart : sDate,
                    start_date: sDate,
                    start_time: sTime,
                    end_time: eTime,
                    all_day: !sTime,
                    status: 'PENDING',
                    color: '#10b981',
                    priority: 'NORMAL',
                    event_type: 'FROTA',
                    title: `🚗 ${fr.plate} • ${fr.driver_name} → ${destLabel}`,
                    description: `Reserva de Veículo (${fr.status === 'PENDING' ? 'Aguardando Aprovação' : 'Confirmada'})\nVeículo: ${fr.vehicle_name} (${fr.plate})\nCondutor: ${fr.driver_name}\nDestino: ${fr.destination || destLabel}\nPeríodo: ${fr.start_at} até ${fr.end_at}`,
                    linked_entity_type: fr.project_code ? 'PROJECT' : null,
                    linked_entity_code: fr.project_code || null,
                    linked_entity_label: fr.project_code || null
                });
            }
        } catch (e) {}

        // 5. Camada: Máquinas Segregadas com Previsão de Peça (SEGREGATED)
        if (caps.canSeeSegregated) {
            try {
                const segRows = await queryExternalSqlite(
                    SEG_DB_PATH,
                    `SELECT id, seg_code, erp_sku, machine_name, stage, eta_date, linked_parts_req_code
                     FROM segregated_machines
                     WHERE qty_segregated > 0
                       AND eta_date IS NOT NULL
                       AND SUBSTR(eta_date, 1, 10) >= ?
                       AND SUBSTR(eta_date, 1, 10) <= ?`,
                    [rangeStart, rangeEnd]
                );
                for (const sm of segRows) {
                    const etaD = String(sm.eta_date).slice(0, 10);
                    if (!isValidDateStr(etaD)) continue;
                    overlays.push({
                        uid: `seg-${sm.id}`,
                        layer: 'SEGREGATED',
                        is_personal: false,
                        date: etaD,
                        start_date: etaD,
                        all_day: true,
                        status: 'PENDING',
                        color: '#fb923c',
                        priority: 'NORMAL',
                        event_type: 'SEGREGADO',
                        title: `🛠️ ETA Peça ${sm.seg_code}: ${sm.erp_sku}`,
                        description: `Previsão de chegada de peça para máquina segregada ${sm.seg_code}\nMáquina: ${sm.machine_name} (${sm.erp_sku})${sm.linked_parts_req_code ? `\nSolicitação Peças: ${sm.linked_parts_req_code}` : ''}`,
                        linked_entity_type: 'SEGREGATED',
                        linked_entity_code: sm.seg_code,
                        linked_entity_label: `${sm.seg_code} • ${sm.erp_sku}`
                    });
                }
            } catch (e) {}
        }

        return overlays;
    }

    // ==========================================
    // E-MAILS DE LEMBRETE & RESUMO MATINAL DIÁRIO
    // ==========================================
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
            tls: { rejectUnauthorized: false }
        });
    }

    async function resolveUserEmail(ownerUsername) {
        const settings = await aGet('SELECT digest_email_override FROM agenda_user_settings WHERE owner_username = ?', [ownerUsername]);
        if (settings && settings.digest_email_override && settings.digest_email_override.includes('@')) {
            return settings.digest_email_override.trim();
        }
        if (ownerUsername && ownerUsername.includes('@')) {
            return ownerUsername;
        }
        const userRow = await mrpGet('SELECT email, username FROM users WHERE LOWER(username) = LOWER(?)', [ownerUsername]);
        if (userRow && userRow.email && userRow.email.includes('@')) {
            return userRow.email.trim();
        }
        if (ownerUsername === 'gilson' || ownerUsername === 'admin') return 'gilson@tecfag.com.br';
        return null;
    }

    function escapeHtml(str) {
        return String(str === null || str === undefined ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    async function sendUserDailyDigestEmail(ownerUsername, isTest = false) {
        const transporter = createSmtpTransporter();
        if (!transporter) {
            throw new Error('Servidor SMTP não configurado nas variáveis de ambiente.');
        }
        const recipient = await resolveUserEmail(ownerUsername);
        if (!recipient) {
            throw new Error('Nenhum e-mail cadastrado para o seu usuário. Informe seu e-mail nas preferências da Agenda.');
        }

        const { dateStr: todayStr } = getBrazilNow();
        const rawEvents = await aAll(
            `SELECT * FROM agenda_events WHERE owner_username = ? AND status != 'CANCELLED' ORDER BY start_date ASC, COALESCE(start_time, '00:00') ASC`,
            [ownerUsername]
        );

        const todayOccurrences = [];
        const overdueOccurrences = [];
        const lookbackStart = addDaysIso(todayStr, -90);
        const yesterdayStr = addDaysIso(todayStr, -1);
        for (const ev of rawEvents) {
            if (ev.recurrence && ev.recurrence !== 'NONE') {
                const occsToday = expandPersonalEventOccurrences(ev, todayStr, todayStr).filter(o => o.status !== 'DONE');
                todayOccurrences.push(...occsToday);
                if (ev.status !== 'DONE' && ev.start_date <= yesterdayStr) {
                    const pastWinStart = ev.start_date > lookbackStart ? ev.start_date : lookbackStart;
                    const pastOccs = expandPersonalEventOccurrences(ev, pastWinStart, yesterdayStr).filter(o => o.status !== 'DONE');
                    overdueOccurrences.push(...pastOccs);
                }
            } else if (ev.status !== 'DONE') {
                if (ev.start_date === todayStr) {
                    todayOccurrences.push(...expandPersonalEventOccurrences(ev, todayStr, todayStr));
                } else if (ev.start_date < todayStr) {
                    overdueOccurrences.push(...expandPersonalEventOccurrences(ev, ev.start_date, ev.start_date));
                }
            }
        }

        if (!isTest && todayOccurrences.length === 0 && overdueOccurrences.length === 0) {
            return { sent: false, reason: 'EMPTY' };
        }

        const hasLogo = fs.existsSync(HEADER_LOGO_PATH);
        const dateBr = todayStr.split('-').reverse().join('/');

        const renderRows = (items, emptyMsg) => {
            if (!items.length) return `<p style="color:#64748b;font-size:13px;margin:6px 0;">${emptyMsg}</p>`;
            return `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:8px;">
                ${items.map(it => `
                    <tr>
                        <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-size:13px;color:#0f172a;">
                            <strong>${escapeHtml(it.start_time ? it.start_time : 'Dia inteiro')}</strong> — ${escapeHtml(it.title)}
                            ${it.linked_entity_label ? `<span style="display:inline-block;margin-left:6px;background:#f1f5f9;color:#475569;padding:2px 6px;border-radius:4px;font-size:11px;">${escapeHtml(it.linked_entity_label)}</span>` : ''}
                            ${it.description ? `<div style="color:#64748b;font-size:12px;margin-top:3px;">${escapeHtml(it.description).slice(0, 160)}</div>` : ''}
                        </td>
                    </tr>
                `).join('')}
            </table>`;
        };

        const html = `
            <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:640px;margin:0 auto;background:#f8fafc;padding:20px;">
                <div style="background:#0f172a;border-radius:10px 10px 0 0;padding:18px 24px;display:flex;align-items:center;justify-content:space-between;">
                    ${hasLogo ? `<img src="cid:tecfag_agenda_logo" alt="Tecfag" style="height:28px;">` : `<strong style="color:#fff;font-size:18px;">TECFAG MRP</strong>`}
                    <span style="color:#38bdf8;font-size:12px;font-weight:700;float:right;">📅 RESUMO DA SUA AGENDA • ${dateBr}</span>
                </div>
                <div style="background:#ffffff;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 10px 10px;padding:22px 24px;">
                    <h3 style="margin:0 0 6px;color:#0f172a;font-size:16px;">Bom dia! Aqui está sua agenda de hoje (${dateBr})</h3>
                    <p style="margin:0 0 16px;color:#64748b;font-size:13px;">Resumo exclusivo e privado dos seus lembretes no MRP Tecfag.</p>

                    <div style="margin-bottom:18px;">
                        <div style="font-size:12px;font-weight:800;color:#0284c7;text-transform:uppercase;letter-spacing:0.5px;">☀️ Compromissos & Lembretes de Hoje (${todayOccurrences.length})</div>
                        ${renderRows(todayOccurrences, 'Nenhum compromisso agendado para hoje.')}
                    </div>

                    ${overdueOccurrences.length > 0 ? `
                        <div style="margin-bottom:18px;">
                            <div style="font-size:12px;font-weight:800;color:#dc2626;text-transform:uppercase;letter-spacing:0.5px;">🚨 Pendências Anteriores Não Concluídas (${overdueOccurrences.length})</div>
                            ${renderRows(overdueOccurrences, '')}
                        </div>
                    ` : ''}

                    <div style="margin-top:20px;padding-top:14px;border-top:1px solid #e2e8f0;text-align:center;">
                        <a href="https://tecfag-mrp.onrender.com/agenda" style="display:inline-block;background:#0284c7;color:#ffffff;text-decoration:none;font-weight:700;font-size:13px;padding:10px 20px;border-radius:6px;">Abrir Minha Agenda no MRP ↗</a>
                    </div>
                </div>
            </div>
        `;

        await transporter.sendMail({
            from: `"Agenda MRP Tecfag" <${process.env.SMTP_USER}>`,
            to: recipient,
            subject: `${isTest ? '[TESTE] ' : ''}📅 Sua Agenda do Dia (${dateBr}) — ${todayOccurrences.length} hoje${overdueOccurrences.length ? ` • ${overdueOccurrences.length} pendente(s)` : ''}`,
            html,
            attachments: hasLogo ? [{
                filename: 'tecfag_logo_white.png',
                path: HEADER_LOGO_PATH,
                cid: 'tecfag_agenda_logo'
            }] : []
        });

        return { sent: true, recipient, todayCount: todayOccurrences.length, overdueCount: overdueOccurrences.length };
    }

    // Verificador em background a cada 60s para lembretes individuais por e-mail e Resumo Matinal
    let isReminderTickRunning = false;
    setInterval(async () => {
        if (isReminderTickRunning) return;
        isReminderTickRunning = true;
        try {
            const transporter = createSmtpTransporter();
            if (!transporter) return;

            const { dateStr, timeStr } = getBrazilNow();

            // 1. Resumos matinais habilitados
            const digestUsers = await aAll(
                `SELECT * FROM agenda_user_settings WHERE daily_digest_enabled = 1 AND (last_digest_sent_date IS NULL OR last_digest_sent_date != ?)`,
                [dateStr]
            );
            for (const uSet of digestUsers) {
                const targetTime = normalizeTimeStr(uSet.daily_digest_time) || '07:30';
                if (timeStr >= targetTime && timeStr <= '10:30') {
                    try {
                        await sendUserDailyDigestEmail(uSet.owner_username, false);
                        await aRun('UPDATE agenda_user_settings SET last_digest_sent_date = ? WHERE owner_username = ?', [dateStr, uSet.owner_username]);
                    } catch (e) {}
                }
            }

            // 2. Lembretes individuais por e-mail antes do horário do compromisso
            const timedCandidates = await aAll(
                `SELECT * FROM agenda_events WHERE email_reminder = 1 AND status = 'PENDING' AND start_time IS NOT NULL AND TRIM(start_time) != ''`
            );
            const [curH, curM] = timeStr.split(':').map(Number);
            const curTotalMin = curH * 60 + curM;

            for (const ev of timedCandidates) {
                const occs = expandPersonalEventOccurrences(ev, dateStr, dateStr);
                if (!occs.length || occs[0].status === 'DONE') continue;
                const st = normalizeTimeStr(ev.start_time);
                if (!st) continue;
                const [evH, evM] = st.split(':').map(Number);
                const evTotalMin = evH * 60 + evM;
                const leadMin = parseInt(ev.reminder_minutes, 10) || 15;
                const diff = evTotalMin - curTotalMin;
                const remindKey = `${dateStr}@${st}`;

                if (diff >= 0 && diff <= leadMin && ev.last_email_reminded_key !== remindKey) {
                    const recipient = await resolveUserEmail(ev.owner_username);
                    if (recipient) {
                        try {
                            await transporter.sendMail({
                                from: `"Agenda MRP Tecfag" <${process.env.SMTP_USER}>`,
                                to: recipient,
                                subject: `🔔 Lembrete às ${st}: ${ev.title}`,
                                html: `
                                    <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:560px;margin:0 auto;padding:18px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;">
                                        <div style="font-size:12px;font-weight:800;color:#0284c7;text-transform:uppercase;">🔔 Lembrete da Sua Agenda MRP</div>
                                        <h3 style="margin:8px 0;color:#0f172a;">${escapeHtml(ev.title)}</h3>
                                        <p style="margin:4px 0;color:#334155;font-size:14px;"><strong>Data/Hora:</strong> ${dateStr.split('-').reverse().join('/')} às ${st}</p>
                                        ${ev.linked_entity_label ? `<p style="margin:4px 0;color:#334155;font-size:13px;"><strong>Vínculo MRP:</strong> ${escapeHtml(ev.linked_entity_label)}</p>` : ''}
                                        ${ev.description ? `<p style="margin:10px 0 0;color:#475569;font-size:13px;white-space:pre-line;">${escapeHtml(ev.description)}</p>` : ''}
                                    </div>
                                `
                            });
                            await aRun('UPDATE agenda_events SET last_email_reminded_key = ? WHERE id = ?', [remindKey, ev.id]);
                        } catch (e) {}
                    }
                }
            }
        } catch (err) {
            console.error('[AGENDA REMINDER TICK ERROR]', err.message);
        } finally {
            isReminderTickRunning = false;
        }
    }, 60 * 1000);

    // ==========================================
    // ROTAS DE PÁGINA & API (/agenda, /api/agenda/*)
    // ==========================================
    app.get('/agenda', (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(path.join(__dirname, 'agenda.html'));
    });

    // GET /api/agenda/badge-summary - Contador exclusivo do usuário logado (compromissos de hoje + atrasados pendentes)
    app.get('/api/agenda/badge-summary', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            if (!owner) return res.json({ my_badge: 0, overdue_count: 0, today_count: 0 });

            const { dateStr: todayStr } = getBrazilNow();
            const rows = await aAll(
                `SELECT * FROM agenda_events WHERE owner_username = ? AND status = 'PENDING'`,
                [owner]
            );

            let todayCount = 0;
            let overdueCount = 0;
            const lookbackStart = addDaysIso(todayStr, -90);
            const yesterdayStr = addDaysIso(todayStr, -1);

            for (const ev of rows) {
                const rec = String(ev.recurrence || 'NONE').toUpperCase();
                if (rec === 'NONE') {
                    if (ev.start_date === todayStr) todayCount++;
                    else if (ev.start_date < todayStr) overdueCount++;
                } else {
                    const todayOcc = expandPersonalEventOccurrences(ev, todayStr, todayStr);
                    if (todayOcc.some(o => o.status !== 'DONE')) todayCount++;
                    if (ev.start_date <= yesterdayStr) {
                        const pastWinStart = ev.start_date > lookbackStart ? ev.start_date : lookbackStart;
                        const pastOccs = expandPersonalEventOccurrences(ev, pastWinStart, yesterdayStr).filter(o => o.status !== 'DONE');
                        overdueCount += pastOccs.length;
                    }
                }
            }

            res.json({
                my_badge: todayCount + overdueCount,
                today_count: todayCount,
                overdue_count: overdueCount,
                has_overdue: overdueCount > 0
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // GET /api/agenda/bootstrap - Carrega perfil, permissões de camadas, configurações privadas, bloco de notas e vínculos rápidos do MRP
    app.get('/api/agenda/bootstrap', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            const caps = getUserCapabilities(req.user);
            const resolvedEmail = await resolveUserEmail(owner);

            let settings = await aGet('SELECT * FROM agenda_user_settings WHERE owner_username = ?', [owner]);
            if (!settings) {
                const defaultLayers = {
                    PERSONAL: true,
                    FX_PAYMENTS: caps.canSeeFx,
                    COMEX_LOGISTICS: false,
                    PROJECTS: caps.canSeeProjects,
                    FLEET: false,
                    SEGREGATED: false
                };
                const nowIso = new Date().toISOString();
                await aRun(
                    `INSERT INTO agenda_user_settings (owner_username, layers_json, default_view, daily_digest_enabled, daily_digest_time, scratchpad_text, updated_at)
                     VALUES (?, ?, 'month', 0, '07:30', '', ?)`,
                    [owner, JSON.stringify(defaultLayers), nowIso]
                );
                settings = await aGet('SELECT * FROM agenda_user_settings WHERE owner_username = ?', [owner]);
            }

            // Opções leves para vínculo rápido de 1 clique em lembretes
            const linkOptions = { projects: [], orders: [], segregated: [] };
            if (caps.canSeeProjects) {
                const prjs = await mrpAll(`
                    SELECT code, client, project_name, sku
                    FROM projects
                    WHERE (is_archived IS NULL OR is_archived = 0) AND COALESCE(fase, 1) <= 8
                    ORDER BY code DESC LIMIT 200
                `);
                linkOptions.projects = prjs.map(p => ({
                    code: p.code,
                    label: `${p.code} • ${p.client || 'Cliente'}${p.project_name ? ` (${p.project_name})` : ''}`
                }));
            }
            if (caps.canSeeComex) {
                const ords = await mrpAll(`
                    SELECT po_number, invoice_number, supplier_name
                    FROM stock_orders
                    WHERE stage != 'CANCELADO'
                    ORDER BY id DESC LIMIT 150
                `);
                linkOptions.orders = ords.map(o => ({
                    code: o.po_number,
                    label: `${o.po_number}${o.invoice_number ? ` (${o.invoice_number})` : ''} • ${o.supplier_name || ''}`
                }));
            }
            if (caps.canSeeSegregated) {
                const segs = await queryExternalSqlite(
                    SEG_DB_PATH,
                    `SELECT seg_code, erp_sku, machine_name FROM segregated_machines WHERE qty_segregated > 0 ORDER BY id DESC LIMIT 120`
                );
                linkOptions.segregated = segs.map(s => ({
                    code: s.seg_code,
                    label: `${s.seg_code} • ${s.erp_sku} (${s.machine_name})`
                }));
            }

            res.json({
                user: {
                    username: owner,
                    role: caps.role,
                    email: resolvedEmail
                },
                capabilities: {
                    PERSONAL: true,
                    FX_PAYMENTS: caps.canSeeFx,
                    COMEX_LOGISTICS: caps.canSeeComex,
                    PROJECTS: caps.canSeeProjects,
                    FLEET: true,
                    SEGREGATED: caps.canSeeSegregated
                },
                settings: {
                    layers: safeJsonParse(settings.layers_json, { PERSONAL: true }),
                    default_view: settings.default_view || 'month',
                    daily_digest_enabled: Boolean(settings.daily_digest_enabled),
                    daily_digest_time: settings.daily_digest_time || '07:30',
                    digest_email_override: settings.digest_email_override || '',
                    scratchpad_text: settings.scratchpad_text || ''
                },
                link_options: linkOptions
            });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao inicializar Agenda: ' + err.message });
        }
    });

    // GET /api/agenda/events?start=YYYY-MM-DD&end=YYYY-MM-DD - Lista eventos privados do usuário + camadas MRP autorizadas
    app.get('/api/agenda/events', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            const { dateStr: todayStr } = getBrazilNow();
            const rangeStart = isValidDateStr(req.query.start) ? req.query.start.trim() : addDaysIso(todayStr, -45);
            const rangeEnd = isValidDateStr(req.query.end) ? req.query.end.trim() : addDaysIso(todayStr, 90);

            // 1. Eventos pessoais: ESTRITAMENTE do owner_username autenticado
            const personalRows = await aAll(
                `SELECT * FROM agenda_events WHERE owner_username = ? AND status != 'CANCELLED' ORDER BY start_date ASC, COALESCE(start_time, '99:99') ASC`,
                [owner]
            );

            const personalExpanded = [];
            const overduePersonal = [];
            const lookbackStart = addDaysIso(todayStr, -90);
            const yesterdayStr = addDaysIso(todayStr, -1);

            for (const ev of personalRows) {
                const occs = expandPersonalEventOccurrences(ev, rangeStart, rangeEnd);
                personalExpanded.push(...occs);

                // Incluir sempre pendências atrasadas não concluídas anteriores à janela (inclusive contas recorrentes mensais não pagas!)
                if ((ev.recurrence || 'NONE') === 'NONE') {
                    if (ev.status === 'PENDING' && ev.start_date < todayStr) {
                        const ov = expandPersonalEventOccurrences(ev, ev.start_date, ev.start_date);
                        if (ov.length) overduePersonal.push(ov[0]);
                    }
                } else if (ev.status === 'PENDING' && ev.start_date <= yesterdayStr) {
                    const pastWinStart = ev.start_date > lookbackStart ? ev.start_date : lookbackStart;
                    const pastOccs = expandPersonalEventOccurrences(ev, pastWinStart, yesterdayStr).filter(o => o.status !== 'DONE');
                    overduePersonal.push(...pastOccs);
                }
            }

            // 2. Camadas automáticas do MRP (se include_mrp !== '0')
            let mrpOverlays = [];
            if (req.query.include_mrp !== '0') {
                mrpOverlays = await loadMrpOverlayEvents(req.user, rangeStart, rangeEnd);
            }

            res.json({
                today: todayStr,
                range: { start: rangeStart, end: rangeEnd },
                personal_events: personalExpanded,
                overdue_personal: overduePersonal,
                mrp_events: mrpOverlays
            });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao carregar compromissos: ' + err.message });
        }
    });

    // POST /api/agenda/events - Cria novo compromisso / lembrete privado do usuário logado
    app.post('/api/agenda/events', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            if (!owner) return res.status(401).json({ error: 'Sessão inválida.' });

            const b = req.body || {};
            const title = String(b.title || '').trim();
            if (!title) return res.status(400).json({ error: 'Informe o título do lembrete ou compromisso.' });

            const { dateStr: todayStr } = getBrazilNow();
            const startDate = isValidDateStr(b.start_date) ? b.start_date.trim() : todayStr;
            const startTime = b.all_day ? null : normalizeTimeStr(b.start_time);
            const endDate = isValidDateStr(b.end_date) && b.end_date >= startDate ? b.end_date.trim() : startDate;
            const endTime = b.all_day ? null : normalizeTimeStr(b.end_time);
            const allDay = (!startTime || b.all_day) ? 1 : 0;

            const validTypes = ['LEMBRETE', 'REUNIAO', 'TAREFA', 'FOLLOWUP', 'PESSOAL'];
            const eventType = validTypes.includes(b.event_type) ? b.event_type : 'LEMBRETE';

            const validPriorities = ['NORMAL', 'ALTA', 'URGENTE'];
            const priority = validPriorities.includes(b.priority) ? b.priority : 'NORMAL';

            const validRec = ['NONE', 'DAILY', 'WEEKDAYS', 'WEEKLY', 'BIWEEKLY', 'MONTHLY', 'YEARLY'];
            const recurrence = validRec.includes(b.recurrence) ? b.recurrence : 'NONE';
            const recurrenceUntil = isValidDateStr(b.recurrence_until) ? b.recurrence_until.trim() : null;
            const recDayParsed = parseInt(b.recurrence_day, 10);
            const recurrenceDay = (recurrence === 'MONTHLY' && recDayParsed >= 1 && recDayParsed <= 31) ? recDayParsed : null;
            const validShifts = ['NONE', 'NEXT_BUSINESS_DAY', 'PREV_BUSINESS_DAY'];
            const weekendShift = validShifts.includes(b.weekend_shift) ? b.weekend_shift : 'NONE';

            const checklist = Array.isArray(b.checklist) ? b.checklist.map(it => ({
                text: String(it.text || '').trim(),
                done: Boolean(it.done)
            })).filter(it => it.text) : [];

            const nowIso = new Date().toISOString();
            const result = await aRun(`
                INSERT INTO agenda_events (
                    owner_username, title, description, event_type, priority, color,
                    start_date, start_time, end_date, end_time, all_day,
                    recurrence, recurrence_until, recurrence_day, weekend_shift,
                    completed_dates_json, checklist_json,
                    status, reminder_minutes, email_reminder,
                    linked_entity_type, linked_entity_code, linked_entity_label,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?)
            `, [
                owner,
                title,
                String(b.description || '').trim(),
                eventType,
                priority,
                String(b.color || '#38bdf8').trim(),
                startDate,
                startTime,
                endDate,
                endTime,
                allDay,
                recurrence,
                recurrenceUntil,
                recurrenceDay,
                weekendShift,
                JSON.stringify(checklist),
                b.reminder_minutes !== undefined ? parseInt(b.reminder_minutes, 10) || 0 : 15,
                b.email_reminder ? 1 : 0,
                b.linked_entity_type || null,
                b.linked_entity_code || null,
                b.linked_entity_label || null,
                nowIso,
                nowIso
            ]);

            const created = await aGet('SELECT * FROM agenda_events WHERE id = ? AND owner_username = ?', [result.lastID, owner]);
            res.status(201).json({ success: true, event: created });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao salvar lembrete: ' + err.message });
        }
    });

    // PUT /api/agenda/events/:id - Atualiza compromisso privado (estritamente do próprio usuário)
    app.put('/api/agenda/events/:id', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            const id = parseInt(req.params.id, 10);
            const existing = await aGet('SELECT * FROM agenda_events WHERE id = ? AND owner_username = ?', [id, owner]);
            if (!existing) return res.status(404).json({ error: 'Compromisso não encontrado.' });

            const b = req.body || {};
            const title = b.title !== undefined ? String(b.title).trim() : existing.title;
            if (!title) return res.status(400).json({ error: 'O título não pode ficar vazio.' });

            const startDate = isValidDateStr(b.start_date) ? b.start_date.trim() : existing.start_date;
            const allDayBool = b.all_day !== undefined ? Boolean(b.all_day) : Boolean(existing.all_day);
            const startTime = allDayBool ? null : (b.start_time !== undefined ? normalizeTimeStr(b.start_time) : existing.start_time);
            const endDate = isValidDateStr(b.end_date) && b.end_date >= startDate ? b.end_date.trim() : startDate;
            const endTime = allDayBool ? null : (b.end_time !== undefined ? normalizeTimeStr(b.end_time) : existing.end_time);
            const finalAllDay = (!startTime || allDayBool) ? 1 : 0;

            const nextRec = b.recurrence || existing.recurrence || 'NONE';
            const recDayParsed = b.recurrence_day !== undefined ? parseInt(b.recurrence_day, 10) : existing.recurrence_day;
            const nextRecDay = (nextRec === 'MONTHLY' && recDayParsed >= 1 && recDayParsed <= 31) ? recDayParsed : null;
            const validShifts = ['NONE', 'NEXT_BUSINESS_DAY', 'PREV_BUSINESS_DAY'];
            const nextShift = b.weekend_shift !== undefined
                ? (validShifts.includes(b.weekend_shift) ? b.weekend_shift : 'NONE')
                : (existing.weekend_shift || 'NONE');

            const checklist = Array.isArray(b.checklist)
                ? JSON.stringify(b.checklist.map(it => ({ text: String(it.text || '').trim(), done: Boolean(it.done) })).filter(it => it.text))
                : existing.checklist_json;

            const nowIso = new Date().toISOString();
            await aRun(`
                UPDATE agenda_events
                SET title = ?,
                    description = ?,
                    event_type = ?,
                    priority = ?,
                    color = ?,
                    start_date = ?,
                    start_time = ?,
                    end_date = ?,
                    end_time = ?,
                    all_day = ?,
                    recurrence = ?,
                    recurrence_until = ?,
                    recurrence_day = ?,
                    weekend_shift = ?,
                    checklist_json = ?,
                    status = ?,
                    reminder_minutes = ?,
                    email_reminder = ?,
                    linked_entity_type = ?,
                    linked_entity_code = ?,
                    linked_entity_label = ?,
                    updated_at = ?
                WHERE id = ? AND owner_username = ?
            `, [
                title,
                b.description !== undefined ? String(b.description).trim() : existing.description,
                b.event_type || existing.event_type,
                b.priority || existing.priority,
                b.color || existing.color,
                startDate,
                startTime,
                endDate,
                endTime,
                finalAllDay,
                nextRec,
                b.recurrence_until !== undefined ? (isValidDateStr(b.recurrence_until) ? b.recurrence_until : null) : existing.recurrence_until,
                nextRecDay,
                nextShift,
                checklist,
                b.status || existing.status,
                b.reminder_minutes !== undefined ? (parseInt(b.reminder_minutes, 10) || 0) : existing.reminder_minutes,
                b.email_reminder !== undefined ? (b.email_reminder ? 1 : 0) : existing.email_reminder,
                b.linked_entity_type !== undefined ? (b.linked_entity_type || null) : existing.linked_entity_type,
                b.linked_entity_code !== undefined ? (b.linked_entity_code || null) : existing.linked_entity_code,
                b.linked_entity_label !== undefined ? (b.linked_entity_label || null) : existing.linked_entity_label,
                nowIso,
                id,
                owner
            ]);

            const updated = await aGet('SELECT * FROM agenda_events WHERE id = ? AND owner_username = ?', [id, owner]);
            res.json({ success: true, event: updated });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao atualizar compromisso: ' + err.message });
        }
    });

    // PATCH /api/agenda/events/:id/toggle-done - Marca/desmarca como concluído (suporta ocorrência individual em eventos recorrentes!)
    app.patch('/api/agenda/events/:id/toggle-done', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            const id = parseInt(req.params.id, 10);
            const existing = await aGet('SELECT * FROM agenda_events WHERE id = ? AND owner_username = ?', [id, owner]);
            if (!existing) return res.status(404).json({ error: 'Compromisso não encontrado.' });

            const nowIso = new Date().toISOString();
            const occDate = isValidDateStr(req.body && req.body.occurrence_date) ? req.body.occurrence_date.trim() : null;
            const rec = String(existing.recurrence || 'NONE').toUpperCase();

            if (rec !== 'NONE' && occDate) {
                const list = safeJsonParse(existing.completed_dates_json, []);
                const idx = list.indexOf(occDate);
                let isDoneNow = false;
                if (idx >= 0) {
                    list.splice(idx, 1);
                    isDoneNow = false;
                } else {
                    list.push(occDate);
                    isDoneNow = true;
                }
                await aRun(
                    'UPDATE agenda_events SET completed_dates_json = ?, updated_at = ? WHERE id = ? AND owner_username = ?',
                    [JSON.stringify(list), nowIso, id, owner]
                );
                return res.json({ success: true, status: isDoneNow ? 'DONE' : 'PENDING', occurrence_date: occDate });
            }

            const nextStatus = existing.status === 'DONE' ? 'PENDING' : 'DONE';
            await aRun(
                'UPDATE agenda_events SET status = ?, completed_at = ?, updated_at = ? WHERE id = ? AND owner_username = ?',
                [nextStatus, nextStatus === 'DONE' ? nowIso : null, nowIso, id, owner]
            );
            res.json({ success: true, status: nextStatus });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao atualizar status: ' + err.message });
        }
    });

    // PATCH /api/agenda/events/:id/reschedule - Arrastar e soltar no calendário ou botão "Adiar +1 Dia / Próx. Segunda"
    app.patch('/api/agenda/events/:id/reschedule', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            const id = parseInt(req.params.id, 10);
            const existing = await aGet('SELECT * FROM agenda_events WHERE id = ? AND owner_username = ?', [id, owner]);
            if (!existing) return res.status(404).json({ error: 'Compromisso não encontrado.' });

            const newDate = req.body && req.body.start_date;
            if (!isValidDateStr(newDate)) return res.status(400).json({ error: 'Nova data inválida.' });

            const newTime = req.body.start_time !== undefined ? normalizeTimeStr(req.body.start_time) : existing.start_time;
            const nowIso = new Date().toISOString();

            await aRun(
                'UPDATE agenda_events SET start_date = ?, end_date = ?, start_time = ?, all_day = ?, updated_at = ? WHERE id = ? AND owner_username = ?',
                [newDate, newDate, newTime, newTime ? 0 : 1, nowIso, id, owner]
            );
            res.json({ success: true, start_date: newDate, start_time: newTime });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao reagendar compromisso: ' + err.message });
        }
    });

    // DELETE /api/agenda/events/:id - Exclui compromisso privado do usuário logado
    app.delete('/api/agenda/events/:id', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            const id = parseInt(req.params.id, 10);
            const result = await aRun('DELETE FROM agenda_events WHERE id = ? AND owner_username = ?', [id, owner]);
            if (!result.changes) return res.status(404).json({ error: 'Compromisso não encontrado.' });
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao excluir compromisso: ' + err.message });
        }
    });

    // PUT /api/agenda/settings - Salva preferências privadas de camadas, visão padrão, resumo matinal e bloco de notas pessoal
    app.put('/api/agenda/settings', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            const existing = await aGet('SELECT * FROM agenda_user_settings WHERE owner_username = ?', [owner]);
            const b = req.body || {};
            const nowIso = new Date().toISOString();

            const nextLayers = b.layers !== undefined
                ? JSON.stringify(b.layers)
                : (existing ? existing.layers_json : '{"PERSONAL":true}');
            const nextView = b.default_view || (existing ? existing.default_view : 'month');
            const nextDigestEnabled = b.daily_digest_enabled !== undefined
                ? (b.daily_digest_enabled ? 1 : 0)
                : (existing ? existing.daily_digest_enabled : 0);
            const nextDigestTime = normalizeTimeStr(b.daily_digest_time) || (existing ? existing.daily_digest_time : '07:30');
            const nextEmailOverride = b.digest_email_override !== undefined
                ? String(b.digest_email_override || '').trim()
                : (existing ? existing.digest_email_override : '');
            const nextScratchpad = b.scratchpad_text !== undefined
                ? String(b.scratchpad_text)
                : (existing ? existing.scratchpad_text : '');

            await aRun(`
                INSERT INTO agenda_user_settings (
                    owner_username, layers_json, default_view, daily_digest_enabled, daily_digest_time, digest_email_override, scratchpad_text, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(owner_username) DO UPDATE SET
                    layers_json = excluded.layers_json,
                    default_view = excluded.default_view,
                    daily_digest_enabled = excluded.daily_digest_enabled,
                    daily_digest_time = excluded.daily_digest_time,
                    digest_email_override = excluded.digest_email_override,
                    scratchpad_text = excluded.scratchpad_text,
                    updated_at = excluded.updated_at
            `, [owner, nextLayers, nextView, nextDigestEnabled, nextDigestTime, nextEmailOverride, nextScratchpad, nowIso]);

            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao salvar preferências: ' + err.message });
        }
    });

    // POST /api/agenda/send-test-digest - Dispara imediatamente um e-mail de teste do Resumo da Agenda para o próprio usuário
    app.post('/api/agenda/send-test-digest', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            const info = await sendUserDailyDigestEmail(owner, true);
            res.json({ success: true, ...info });
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    // GET /api/agenda/events/:id/ics - Gera arquivo .ics universal (Outlook / Google Agenda / iPhone / Android)
    app.get('/api/agenda/events/:id/ics', authenticateToken, async (req, res) => {
        try {
            const owner = getCanonicalOwner(req.user);
            const id = parseInt(req.params.id, 10);
            const ev = await aGet('SELECT * FROM agenda_events WHERE id = ? AND owner_username = ?', [id, owner]);
            if (!ev) return res.status(404).send('Compromisso não encontrado.');

            const cleanIcs = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
            const dCompact = ev.start_date.replace(/-/g, '');
            let dtStartLine = `DTSTART;VALUE=DATE:${dCompact}`;
            let dtEndLine = `DTEND;VALUE=DATE:${addDaysIso(ev.end_date || ev.start_date, 1).replace(/-/g, '')}`;

            if (!ev.all_day && ev.start_time) {
                const st = ev.start_time.replace(':', '') + '00';
                const [h, m] = ev.start_time.split(':').map(Number);
                const endMinTotal = h * 60 + m + 60;
                const defEndH = String(Math.min(23, Math.floor(endMinTotal / 60))).padStart(2, '0');
                const defEndM = String(endMinTotal % 60).padStart(2, '0');
                const et = (ev.end_time ? ev.end_time.replace(':', '') : `${defEndH}${defEndM}`) + '00';
                dtStartLine = `DTSTART;TZID=America/Sao_Paulo:${dCompact}T${st}`;
                dtEndLine = `DTEND;TZID=America/Sao_Paulo:${(ev.end_date || ev.start_date).replace(/-/g, '')}T${et}`;
            }

            const stamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
            const descParts = [];
            if (ev.description) descParts.push(ev.description);
            if (ev.linked_entity_label) descParts.push(`Vínculo MRP: ${ev.linked_entity_label}`);

            const ics = [
                'BEGIN:VCALENDAR',
                'VERSION:2.0',
                'PRODID:-//Tecfag MRP//Agenda Pessoal//PT-BR',
                'CALSCALE:GREGORIAN',
                'METHOD:PUBLISH',
                'BEGIN:VEVENT',
                `UID:tecfag-mrp-agenda-${ev.id}@tecfag.com.br`,
                `DTSTAMP:${stamp}`,
                dtStartLine,
                dtEndLine,
                `SUMMARY:${cleanIcs(ev.title)}`,
                `DESCRIPTION:${cleanIcs(descParts.join('\n'))}`,
                'BEGIN:VALARM',
                `TRIGGER:-PT${Math.max(5, parseInt(ev.reminder_minutes, 10) || 15)}M`,
                'ACTION:DISPLAY',
                `DESCRIPTION:${cleanIcs(ev.title)}`,
                'END:VALARM',
                'END:VEVENT',
                'END:VCALENDAR'
            ].join('\r\n');

            res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="compromisso-tecfag-${ev.id}.ics"`);
            res.send(ics);
        } catch (err) {
            res.status(500).send('Erro ao exportar .ics');
        }
    });
};
